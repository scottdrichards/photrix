import type { ChildProcess } from "node:child_process";
import { rm } from "node:fs/promises";
import { getLogger } from "../observability/logger.ts";
import { pathToken } from "../observability/privacy.ts";
import { recordServerDiagnosticEvent } from "../observability/diagnosticsStore.ts";
import { HLS_SEGMENT_SECONDS } from "./buildHlsPlaylist.ts";
import { closeHlsWatcher } from "./hlsSegmentWatcher.ts";
import { config } from "../config/config.ts";

const log = getLogger("HlsSession");

// HLS output is ephemeral: once a player stops requesting anything from this tree
// for this long, every encode is killed and the directory is deleted so nothing
// accumulates. Replays after this idle window re-encode from scratch
// (PHOTRIX_HLS_IDLE_MS).

// Per-encode idle window. An encode is killed once no request has touched the
// part of the video it is producing for this long — which happens as soon as
// ABR switches to a different quality or the player seeks elsewhere. Requests
// still waiting on it count as touching it (see keepVariantAlive).
// PHOTRIX_HLS_VARIANT_IDLE_MS.

// How far past an encode's head a request may be before waiting for it costs more
// than starting a new encode at the request (feedback #167). The encode runs
// ~2-3x realtime and a new one costs a spawn plus a seek, so ~10 one-second
// segments is a few seconds either way. Normal playback asks for the segment
// right after the head; only a seek, or an ABR switch onto a variant whose
// encode is elsewhere, lands further out. PHOTRIX_HLS_SEEK_RESTART_GAP.

// How many encodes one variant of one video may run at once: one per place it
// is being watched from (two viewers far apart, or one viewer's seek while the
// encode it left behind idles out). Past this, the least recently used goes.
// PHOTRIX_HLS_MAX_RUNS_PER_VARIANT.

// How many encodes may run at once across every video and viewer
// (PHOTRIX_HLS_MAX_ENCODES). One encode on a laptop iGPU runs ~2-2.5x realtime
// at 1080p; each one added slows all of them, and past a few every viewer's
// encode falls below realtime and everyone stalls together. A frozen (paced)
// encode costs no CPU or GPU time, so only running ones count. A new encode
// past the cap first takes the slot of one that nobody is waiting on and that
// has gone untouched for a while (a viewer who seeked or switched quality away);
// otherwise it waits, and the request asking for it re-checks every few
// seconds (see serveSegment) until a slot frees.

// Pacing. An encode runs well above realtime, so left alone it races to the end
// of the file whether or not anyone will watch that far — and on a shared iGPU
// that throughput is exactly what a second viewer, or this viewer's next seek,
// needs. Once an encode is this many segments past the furthest one requested
// from it, it is frozen (SIGSTOP) until the player catches up to within
// ten segments less. hls.js buffers ~30 s ahead, so the encode stays a full
// buffer ahead of what is asked for and the player never waits on a frozen one.
// PHOTRIX_HLS_PACE_AHEAD_SEGMENTS.
const PACE_CHECK_MS = 500;

/** One ffmpeg encode of one variant, writing segments forward from `startSegment`. */
type EncodeRun = {
  id: number;
  // The encoder process. Null while the encode is still queued (claimed but not
  // yet spawned).
  child: ChildProcess | null;
  // True once the encode has ended or been killed. A dead run covers nothing.
  dead: boolean;
  // True once *we* killed it (idle, replaced, session reaped). A run whose
  // process merely exited can be revived by a retry spawn (see registerHlsProcess).
  killed: boolean;
  startSegment: number;
  // Highest segment this encode is known to have written (startSegment - 1
  // before the first). Advanced lazily from the variant's isProduced.
  head: number;
  // Furthest segment any request has asked this run for.
  maxRequested: number;
  // Requests currently long-polling a segment this run will produce. While any
  // are waiting, the idle reaper must not kill it.
  waiters: number;
  lastTouched: number;
  // True while frozen by pacing.
  frozen: boolean;
  // For the encode-speed report: when the current process started, when it was
  // last frozen, and how long it has spent frozen in total. Frozen time is
  // pacing, not encoding, so it is left out of the speed.
  spawnedAt?: number;
  frozenAt?: number;
  frozenMs: number;
  pacer?: ReturnType<typeof setInterval>;
  idleTimer?: ReturnType<typeof setTimeout>;
};

type VariantState = {
  hlsDir: string;
  height: number;
  runs: EncodeRun[];
  // Reports whether a segment of this variant is on disk (from the latest claim).
  isProduced: (segment: number) => boolean;
};

type Session = {
  // Whole-tree reaper.
  treeTimer: ReturnType<typeof setTimeout>;
  // User-activity lease held for the session's lifetime (see playbackHooks).
  activity?: PlaybackActivity;
  // Per variant height: its encodes.
  variants: Map<number, VariantState>;
};

// Keyed by the HLS base directory (the whole tree is reaped together).
const sessions = new Map<string, Session>();
let nextRunId = 1;
// Runs whose process exited on its own, by id, so a retry spawn can find them
// after they have left their variant's list. Weak: nothing else holds them.
const exitedRuns = new Map<number, WeakRef<EncodeRun>>();

// Lifecycle hook bracketing each session from creation to reap. Wired (in
// main.ts) to the task orchestrator's beginUserRequest lease so an
// active playback counts as user activity for its whole lifetime, not just the
// instants of individual segment fetches. An HLS player buffers ahead and goes
// HTTP-quiet for many seconds mid-playback; without this bracket the
// orchestrator declares the user idle in those gaps, resumes background ML
// work, and releases the GPU VRAM reclaim — so the workers respawn, refill
// VRAM, and the next ABR variant switch can't get NVENC and falls back to
// realtime-starved libx264. The session owns the lease it gets back: it refreshes
// it on every touch (so a long playback never hits the lease's max age) and
// releases it on reap.
type PlaybackActivity = { release: () => void; refresh: () => void };
type PlaybackLifecycleHooks = {
  onSessionStart: () => PlaybackActivity;
};
let playbackHooks: PlaybackLifecycleHooks | undefined;

export const setPlaybackLifecycleHooks = (hooks: PlaybackLifecycleHooks): void => {
  playbackHooks = hooks;
};

const thawAccounting = (run: EncodeRun): void => {
  if (run.frozenAt !== undefined) run.frozenMs += Date.now() - run.frozenAt;
  run.frozenAt = undefined;
};

const stopPacing = (run: EncodeRun): void => {
  if (run.pacer) clearInterval(run.pacer);
  run.pacer = undefined;
  run.frozen = false;
  thawAccounting(run);
};

/**
 * Reports how fast an encode ran once it ends: segments written per second of
 * unfrozen wall time, in multiples of realtime (feedback #178). Below 1x a
 * viewer at that quality catches up with the encoder and waits on it.
 */
const reportRunSpeed = (
  run: EncodeRun,
  hlsDir: string,
  height: number,
  reason: string,
): void => {
  if (run.spawnedAt === undefined) return;
  thawAccounting(run);
  const segments = run.head - run.startSegment + 1;
  const activeMs = Date.now() - run.spawnedAt - run.frozenMs;
  run.spawnedAt = undefined;
  if (segments <= 0 || activeMs <= 0) return;
  const speed =
    Math.round(((segments * HLS_SEGMENT_SECONDS * 1000) / activeMs) * 100) / 100;
  log.info(
    { hlsDir: pathToken(hlsDir), height, segments, activeMs, speed, reason },
    "HLS encode run ended",
  );
  recordServerDiagnosticEvent({
    level: speed < 1 ? "warn" : "info",
    event: "video.hls.encode.run",
    message: `${height}p encode wrote ${segments} segments at ${speed}x realtime`,
    data: {
      hlsDir: pathToken(hlsDir),
      variantHeight: height,
      startSegment: run.startSegment,
      segments,
      activeMs,
      frozenMs: run.frozenMs,
      speed,
      reason,
    },
  });
};

const advanceHead = (variant: VariantState, run: EncodeRun): void => {
  while (variant.isProduced(run.head + 1)) run.head += 1;
};

/** Freezes or thaws an encode according to how far ahead of its player it is. */
const pace = (variant: VariantState, run: EncodeRun): void => {
  const child = run.child;
  if (!child || run.dead) return;
  advanceHead(variant, run);
  const lead = run.head - run.maxRequested;
  const { paceAheadSegments } = config().hls;
  if (!run.frozen && lead >= paceAheadSegments) {
    run.frozen = child.kill("SIGSTOP");
    if (run.frozen) run.frozenAt = Date.now();
  } else if (run.frozen && lead < Math.max(1, paceAheadSegments - 10)) {
    child.kill("SIGCONT");
    run.frozen = false;
    thawAccounting(run);
  }
};

const killRun = (variant: VariantState, run: EncodeRun): void => {
  clearTimeout(run.idleTimer);
  if (run.child) {
    advanceHead(variant, run);
    reportRunSpeed(run, variant.hlsDir, variant.height, "stopped");
  }
  stopPacing(run);
  run.child?.kill("SIGKILL");
  run.child = null;
  run.dead = true;
  run.killed = true;
  variant.runs = variant.runs.filter((r) => r !== run);
};

const reap = async (hlsDir: string): Promise<void> => {
  const session = sessions.get(hlsDir);
  if (!session) return;
  sessions.delete(hlsDir);
  clearTimeout(session.treeTimer);
  session.activity?.release();

  // Stop every encoder first so nothing is writing into a directory we're removing.
  for (const variant of session.variants.values()) {
    for (const run of [...variant.runs]) killRun(variant, run);
  }
  closeHlsWatcher(hlsDir);

  try {
    await rm(hlsDir, { recursive: true, force: true });
    log.info({ hlsDir: pathToken(hlsDir) }, "Reaped ephemeral HLS after idle");
  } catch (err) {
    // Error code only: fs error messages quote the (path-mirroring) directory.
    log.warn(
      { code: (err as NodeJS.ErrnoException)?.code, hlsDir: pathToken(hlsDir) },
      "Failed to reap HLS directory",
    );
  }
};

const armTreeTimer = (hlsDir: string): ReturnType<typeof setTimeout> => {
  const timer = setTimeout(() => void reap(hlsDir), config().hls.idleMs);
  timer.unref?.();
  return timer;
};

const ensureSession = (hlsDir: string): Session => {
  let session = sessions.get(hlsDir);
  if (!session) {
    session = {
      treeTimer: armTreeTimer(hlsDir),
      variants: new Map(),
      activity: playbackHooks?.onSessionStart(),
    };
    sessions.set(hlsDir, session);
  }
  return session;
};

const ensureVariant = (
  session: Session,
  hlsDir: string,
  height: number,
): VariantState => {
  let variant = session.variants.get(height);
  if (!variant) {
    variant = { hlsDir, height, runs: [], isProduced: () => false };
    session.variants.set(height, variant);
  }
  return variant;
};

/**
 * Marks an HLS tree as actively in use. Call on every HLS request (master playlist,
 * variant playlist, segment). Resets the whole-tree idle countdown so the output
 * survives as long as a player keeps fetching anything, then is reaped once quiet.
 */
export const touchHlsSession = (hlsDir: string): void => {
  const session = sessions.get(hlsDir);
  if (session) {
    clearTimeout(session.treeTimer);
    session.treeTimer = armTreeTimer(hlsDir);
    session.activity?.refresh();
    return;
  }
  ensureSession(hlsDir);
};

const armRunIdle = (
  hlsDir: string,
  height: number,
  variant: VariantState,
  run: EncodeRun,
) => {
  clearTimeout(run.idleTimer);
  run.idleTimer = setTimeout(() => {
    if (run.dead) return;
    // A request is still waiting on this encode: the player hasn't moved on, it
    // is waiting for the segment past the encode head. Killing the encode now
    // would strand that request until it times out.
    if (run.waiters > 0) {
      armRunIdle(hlsDir, height, variant, run);
      return;
    }
    // Idle: the player switched quality or seeked away. Already-written segments
    // stay served; a later request for unwritten ones starts a new encode.
    killRun(variant, run);
    log.debug(
      { hlsDir: pathToken(hlsDir), height, startSegment: run.startSegment },
      "Reaped idle HLS encode",
    );
  }, config().hls.variantIdleMs);
  run.idleTimer.unref?.();
};

const touchRun = (
  hlsDir: string,
  height: number,
  variant: VariantState,
  run: EncodeRun,
  segmentIndex?: number,
): void => {
  run.lastTouched = Date.now();
  armRunIdle(hlsDir, height, variant, run);
  if (segmentIndex !== undefined && segmentIndex > run.maxRequested) {
    run.maxRequested = segmentIndex;
    // Thaw at once rather than on the next pacing tick: the player is catching up.
    pace(variant, run);
  }
};

/**
 * The live encode that produces (or soon will produce) `segmentIndex`: started
 * at or before it, and with its head no more than `gap` segments short of it.
 * The latest-starting one wins, being the closest.
 */
const coveringRun = (
  variant: VariantState,
  segmentIndex: number,
  gap: number,
): EncodeRun | undefined => {
  let best: EncodeRun | undefined;
  for (const run of variant.runs) {
    if (run.dead || run.startSegment > segmentIndex) continue;
    advanceHead(variant, run);
    if (segmentIndex > run.head + gap) continue;
    if (!best || run.startSegment > best.startSegment) best = run;
  }
  return best;
};

/**
 * Marks a variant as actively in use. Call on every request that touches a
 * specific variant: a playlist request (no index) keeps all of its encodes
 * alive; a segment request keeps alive, and paces, the encode producing it.
 */
export const touchVariant = (
  hlsDir: string,
  height: number,
  segmentIndex?: number,
): void => {
  const variant = ensureVariant(ensureSession(hlsDir), hlsDir, height);
  if (segmentIndex === undefined) {
    for (const run of variant.runs) touchRun(hlsDir, height, variant, run);
    return;
  }
  const run = coveringRun(variant, segmentIndex, config().hls.seekRestartGapSegments);
  if (run) touchRun(hlsDir, height, variant, run, segmentIndex);
};

/**
 * Marks a request as waiting for segment `segmentIndex` of variant `height`.
 * Returns the function to call once it stops waiting. While any request waits
 * on an encode, the idle reaper leaves that encode running.
 */
export const keepVariantAlive = (
  hlsDir: string,
  height: number,
  segmentIndex?: number,
): (() => void) => {
  const variant = ensureVariant(ensureSession(hlsDir), hlsDir, height);
  const run =
    segmentIndex === undefined
      ? variant.runs.at(-1)
      : coveringRun(variant, segmentIndex, config().hls.seekRestartGapSegments);
  if (!run) return () => {};
  touchRun(hlsDir, height, variant, run, segmentIndex);
  run.waiters += 1;
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    run.waiters = Math.max(0, run.waiters - 1);
    // The wait itself was activity: give the player a full idle window from here.
    if (!run.dead) touchRun(hlsDir, height, variant, run);
  };
};

const liveRuns = (): { variant: VariantState; run: EncodeRun }[] =>
  [...sessions.values()].flatMap((session) =>
    [...session.variants.values()].flatMap((variant) =>
      variant.runs.filter((run) => !run.dead).map((run) => ({ variant, run })),
    ),
  );

/**
 * Makes room for one more encode under PHOTRIX_HLS_MAX_ENCODES, taking the
 * slot of an abandoned one if it has to. `leaving` are encodes the caller is
 * about to stop anyway; they don't count. False when every slot is in use by
 * an encode someone still needs.
 *
 * Abandoned means no request is waiting on it and none has touched it for
 * half the per-encode idle window: the idle reaper would kill it shortly
 * anyway. A player with a full buffer still asks for a segment every few
 * seconds, so its encode is never taken for abandoned.
 */
const admitEncode = (leaving: readonly EncodeRun[]): boolean => {
  const running = liveRuns().filter(({ run }) => !run.frozen && !leaving.includes(run));
  if (running.length < config().hls.maxEncodes) return true;
  const now = Date.now();
  const abandonedAfterMs = config().hls.variantIdleMs / 2;
  const abandoned = running
    .filter(({ run }) => run.waiters === 0 && now - run.lastTouched >= abandonedAfterMs)
    .sort((a, b) => a.run.lastTouched - b.run.lastTouched)[0];
  if (!abandoned) return false;
  killRun(abandoned.variant, abandoned.run);
  log.debug(
    { hlsDir: pathToken(abandoned.variant.hlsDir), height: abandoned.variant.height },
    "HLS encode dropped for a viewer waiting on a slot",
  );
  return true;
};

/** Encodes running now and the cap, for diagnostics. */
export const encodeSlots = (): { running: number; max: number } => ({
  running: liveRuns().filter(({ run }) => !run.frozen).length,
  max: config().hls.maxEncodes,
});

type EncodeClaim = {
  /** Segment index the new encode must start at. */
  startSegment: number;
  /** Pass to registerHlsProcess so the spawn attaches to this encode. */
  runId: number;
};

/**
 * Decides — atomically — whether variant `height` needs a new encode so that
 * segment `segmentIndex` gets produced, and if so claims one. Returns where the
 * new encode starts, or null if a running (or still queued) encode will reach
 * the segment soon enough and the request should just wait for it, or if every
 * encode slot is busy (PHOTRIX_HLS_MAX_ENCODES) and the request should wait and
 * ask again.
 *
 * A new encode starts at the requested segment rather than at 0, so a seek or a
 * quality switch late in a long video doesn't wait for minutes of re-encoding.
 * Other encodes of the variant keep running: a second viewer elsewhere in the
 * same video has its own, rather than the two dragging one encode back and
 * forth. Each idles out on its own once nobody asks for its part of the video,
 * and past PHOTRIX_HLS_MAX_RUNS_PER_VARIANT the least recently used is dropped.
 *
 * With no `segmentIndex` (a caller that only needs *an* encode, such as the
 * EVENT-playlist path) any live encode counts, and a new one starts at 0.
 *
 * `isProduced(i)` reports whether segment i is on disk; it lets the claim track
 * each encode's head. Runs synchronously with no `await`, so two
 * near-simultaneous requests can't double-spawn.
 */
export const claimVariantEncode = (
  hlsDir: string,
  height: number,
  requestedSegment?: number,
  isProduced: (segment: number) => boolean = () => false,
): EncodeClaim | null => {
  const variant = ensureVariant(ensureSession(hlsDir), hlsDir, height);
  variant.isProduced = isProduced;
  variant.runs = variant.runs.filter((run) => !run.dead);

  if (requestedSegment === undefined) {
    if (variant.runs.length > 0) return null;
  } else {
    const covering = coveringRun(
      variant,
      requestedSegment,
      config().hls.seekRestartGapSegments,
    );
    if (covering) {
      // Make sure pacing knows the player wants this, or a frozen encode would
      // never reach it.
      touchRun(hlsDir, height, variant, covering, requestedSegment);
      return null;
    }
  }

  const startSegment = requestedSegment ?? 0;
  // Past this variant's own limit, its least recently used encodes go.
  const replaced = [...variant.runs]
    .sort((a, b) => a.lastTouched - b.lastTouched)
    .slice(0, Math.max(0, variant.runs.length - config().hls.maxRunsPerVariant + 1));
  // Every slot is busy with an encode someone needs: wait for one to free.
  if (!admitEncode(replaced)) {
    recordServerDiagnosticEvent({
      level: "warn",
      event: "video.hls.encode.waiting",
      message: `${height}p encode waiting for a free slot`,
      data: {
        hlsDir: pathToken(hlsDir),
        variantHeight: height,
        startSegment,
        ...encodeSlots(),
      },
    });
    return null;
  }
  for (const run of replaced) killRun(variant, run);
  const run: EncodeRun = {
    id: nextRunId++,
    child: null,
    dead: false,
    killed: false,
    startSegment,
    head: startSegment - 1,
    maxRequested: startSegment,
    waiters: 0,
    lastTouched: Date.now(),
    frozen: false,
    frozenMs: 0,
  };
  variant.runs.push(run);
  armRunIdle(hlsDir, height, variant, run);
  log.debug(
    { hlsDir: pathToken(hlsDir), height, startSegment, running: variant.runs.length },
    "HLS encode claimed",
  );
  return { startSegment, runId: run.id };
};

/**
 * Force-kills all active HLS sessions immediately, freeing any GPU VRAM held by
 * running ffmpeg/NVENC processes. Intended as a manual "clear transcodes" action;
 * the normal idle reaper handles routine cleanup. Each session's directory is
 * deleted after its encoders are killed, matching the reap() behaviour.
 */
export const killAllSessions = (): void => {
  const dirs = [...sessions.keys()];
  for (const hlsDir of dirs) {
    void reap(hlsDir);
  }
  log.info({ count: dirs.length }, "Force-killed all HLS sessions");
};

/**
 * Associates a spawned ffmpeg process with the encode it was claimed for, so the
 * reaper and pacing can act on it. Marks the encode dead when the process exits,
 * so a request for a segment it never wrote starts a new one instead of hanging.
 * A spawn for an encode that has since been dropped is killed on arrival.
 * Without a `runId`, attaches to the variant's newest encode that has no process.
 *
 * An encode whose process failed and is retried on a lower tier (see
 * encodeVariant) spawns again under the same `runId` after the first process
 * has exited; that spawn revives the run rather than being taken for an orphan.
 */
export const registerHlsProcess = (
  hlsDir: string,
  height: number,
  child: ChildProcess,
  runId?: number,
): void => {
  const variant = sessions.get(hlsDir)?.variants.get(height);
  const run =
    runId === undefined
      ? variant?.runs.findLast((r) => !r.dead && !r.child)
      : (variant?.runs.find((r) => r.id === runId) ?? exitedRuns.get(runId)?.deref());
  if (runId !== undefined) exitedRuns.delete(runId);
  if (!variant || !run || run.killed) {
    // No such encode any more (reaped, replaced, session gone): an orphan writer.
    child.kill("SIGKILL");
    return;
  }
  if (run.dead) {
    run.dead = false;
    if (!variant.runs.includes(run)) variant.runs.push(run);
    armRunIdle(hlsDir, height, variant, run);
  }
  run.child = child;
  stopPacing(run);
  run.spawnedAt = Date.now();
  run.frozenMs = 0;
  run.pacer = setInterval(() => pace(variant, run), PACE_CHECK_MS);
  run.pacer.unref?.();
  child.once("exit", () => {
    if (run.child !== child) return;
    advanceHead(variant, run);
    reportRunSpeed(run, hlsDir, height, "exited");
    stopPacing(run);
    clearTimeout(run.idleTimer);
    run.child = null;
    run.dead = true;
    variant.runs = variant.runs.filter((r) => r !== run);
    exitedRuns.set(run.id, new WeakRef(run));
    // A retry spawns within moments of the exit, or never.
    setTimeout(() => exitedRuns.delete(run.id), 30_000).unref?.();
  });
};

/** How many segments back `recentEncodeSpeed` measures over. */
const SPEED_WINDOW_SEGMENTS = 5;

/**
 * How fast the encode that wrote segment `segmentIndex` of variant `height` is
 * going right now, in multiples of realtime, from the write times of its last
 * few segments (`writtenAt(i)`, ms, null if absent). Only that encode's own
 * segments count: an older encode's segments in the same range were written at
 * other times. Null without at least two segments to measure between.
 *
 * Meant for a request that had to wait for its segment: that encode was then
 * at its head and not paced, so frozen time doesn't distort the window.
 */
export const recentEncodeSpeed = (
  hlsDir: string,
  height: number,
  segmentIndex: number,
  writtenAt: (segment: number) => number | null,
): number | null => {
  const variant = sessions.get(hlsDir)?.variants.get(height);
  if (!variant) return null;
  const run = coveringRun(variant, segmentIndex, 0);
  if (!run) return null;
  const from = Math.max(run.startSegment, segmentIndex - SPEED_WINDOW_SEGMENTS);
  if (segmentIndex - from < 2) return null;
  const end = writtenAt(segmentIndex);
  const start = writtenAt(from);
  if (end === null || start === null || end <= start) return null;
  const speed = ((segmentIndex - from) * HLS_SEGMENT_SECONDS * 1000) / (end - start);
  return Math.round(speed * 100) / 100;
};
