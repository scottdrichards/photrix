import { getLogger } from "../observability/logger.ts";
import { createPythonWorkerClient, type ReadyMessage } from "../python/pythonWorkerClient.ts";
import {
  noteWhisperWorkerExit,
  noteWhisperWorkerFallback,
  noteWhisperWorkerReady,
  noteWhisperWorkerStarting,
  noteWhisperWorkerTimeout,
} from "./whisperRuntimeState.ts";
import {
  COMPUTE_WORKER_IDS,
  isComputeWorkerSuspended,
  markDeliberateKill,
  markWorkerEvictedError,
  onComputeWorkerSuspensionChange,
} from "../taskOrchestrator/computeWorkers.ts";
import { config } from "../config/config.ts";

const log = getLogger("whisperWorker");

export type TranscriptSegment = { start: number; end: number; text: string };

// Long timeout: transcription on CPU can be slow for long videos.
// A flat cap is wrong for a library that mixes 30-second clips with multi-hour
// interview footage: on CPU (this box falls back to CPU whenever the GPU is
// full) transcription runs at best around realtime, so anything longer than the
// cap could never finish and failed on the clock every single time. The budget
// is scaled off the media's own duration instead, with the old flat value kept
// as the floor and a hard ceiling so one pathological file cannot hold the
// single worker forever.
const REQUEST_TIMEOUT_MS = 30 * 60 * 1_000;
const REQUEST_TIMEOUT_MAX_MS = 6 * 60 * 60 * 1_000;
// Slower than realtime, because CPU int8 transcription is, plus the time spent
// reading the source off the network share before decoding even starts.
const REQUEST_TIMEOUT_REALTIME_FACTOR = 3;

export const transcriptionTimeoutMs = (durationSeconds?: number): number => {
  if (typeof durationSeconds !== "number" || !Number.isFinite(durationSeconds)) {
    return REQUEST_TIMEOUT_MS;
  }
  const budget = durationSeconds * 1_000 * REQUEST_TIMEOUT_REALTIME_FACTOR;
  return Math.min(
    REQUEST_TIMEOUT_MAX_MS,
    Math.max(REQUEST_TIMEOUT_MS, Math.round(budget)),
  );
};

// A loaded Whisper model sits at ~3.5 GB RSS. On a 12 GB box that is the
// difference between serving thumbnails out of page cache and swapping, so the
// worker is unloaded rather than left resident between jobs. SIGSTOP (the
// orchestrator's compute throttle) only stops it burning CPU — a frozen process
// keeps every byte of its resident set, so freezing alone does nothing for the
// memory pressure that makes image requests slow.
//
// When the orchestrator freezes us for a user request the worker is killed
// outright and immediately — see the suspension hook below. This timer covers
// only the other case: genuinely idle with no work in flight. Generous enough
// that a run of queued transcriptions doesn't pay a model reload per file
// (PHOTRIX_WHISPER_IDLE_UNLOAD_MS).
//
// How long the box must be quiet before paying for a model load
// (PHOTRIX_WHISPER_START_QUIET_MS).
//
// The orchestrator's ACTIVITY_COOLDOWN_MS is 2s, so background work resumes two
// seconds after each request. Loading Whisper takes ~30s and ~2.2 GB, so during
// ordinary browsing it would start in every two-second gap and be killed by the
// next request, over and over: 16 spawns and 17 unloads in four minutes were
// measured at one request per two seconds, none of which ever transcribed
// anything. Requiring a longer quiet period makes the start decision match the
// cost of the thing being started.

// When the current quiet stretch began, or null while a user-request window is
// open. Anchored to the *resume* edge (activity ending), not the suspend edge
// (activity starting): under continuous browsing suspend edges are rare, so a
// suspend-anchored timestamp goes stale and eventually satisfies any quiet
// test — which is exactly how 7 spawns still slipped through 90s of steady
// requests. Seeded to startup so a booted-and-then-idle server can proceed.
let quietSince: number | null = Date.now();
let idleUnloadTimer: NodeJS.Timeout | null = null;

const clearIdleUnload = () => {
  if (!idleUnloadTimer) return;
  clearTimeout(idleUnloadTimer);
  idleUnloadTimer = null;
};

/**
 * Kill the worker so its resident model is returned to the OS. SIGKILL (not
 * SIGTERM) for the same reason the GPU reclaim uses it: it lands even on a
 * process that is currently SIGSTOP'd, whereas SIGTERM would queue behind the
 * freeze and never run. Tagged as a deliberate kill so the exit handler reports
 * an eviction rather than a crash, and any in-flight file is left pending for
 * retry instead of being marked errored.
 *
 * The worker respawns lazily on the next transcription.
 */
const unloadWorker = (reason: string, { force = false } = {}) => {
  const pid = whisper.pid();
  if (pid == null) return;
  // Re-check under the timer callback: work can arrive between arming and
  // firing. `force` overrides this for the user-request case, where discarding
  // the in-flight transcription is the whole point.
  if (!force && whisper.pendingCount() > 0) return;
  log.info(
    { pid, reason, discardedRequests: whisper.pendingCount() },
    "Unloading Whisper worker to release memory",
  );
  markDeliberateKill(pid);
  try {
    whisper.kill("SIGKILL");
  } catch (err) {
    log.debug({ err, pid }, "Whisper unload kill failed");
  }
};

const armIdleUnload = (delayMs: number, reason: string) => {
  clearIdleUnload();
  // Nothing loaded, or still working — the completion path re-arms.
  if (!whisper.isRunning() || whisper.pendingCount() > 0) return;
  idleUnloadTimer = setTimeout(() => {
    idleUnloadTimer = null;
    unloadWorker(reason);
  }, delayMs);
  // Never hold the event loop open just to unload something.
  idleUnloadTimer.unref?.();
};

/** Which device the worker is on, and what it tried first. */
type WhisperDevice = {
  device?: string;
  fallbackFrom?: string;
  fallbackReason?: string;
};
type WhisperReady = ReadyMessage & WhisperDevice & { computeType?: string };

// Whisper is background-only (transcription), so it can be frozen wholesale
// while a user request is in flight.
const whisper = createPythonWorkerClient({
  workerId: COMPUTE_WORKER_IDS.whisper,
  name: "Whisper worker",
  log,
  script: "whisper_worker.py",
  readyTimeoutMs: () => config().python.whisperReadyTimeoutMs,
  warnOnFailure: true,
  beforeStart: () => {
    // Emergency kill switch: see main.ts.
    if (config().python.audioDisabled) {
      throw new Error("Whisper worker disabled via PHOTRIX_DISABLE_AUDIO=1");
    }
    // Refuse to *start* inside a user-request window, rather than starting and
    // being killed moments later. Loading this model costs ~30s and ~2.2 GB, and
    // a request only enters the queue once the worker is ready, so a kill during
    // the load discards nothing while paying the full cost. Under steady
    // browsing that became a respawn loop that never transcribed anything:
    // three spawn/kill cycles in 11s were observed before this gate existed.
    //
    // Evicted-tagged so the task runner requeues the file instead of erroring it.
    if (isComputeWorkerSuspended(COMPUTE_WORKER_IDS.whisper)) {
      throw markWorkerEvictedError(
        new Error("Whisper worker not started: a user request is in flight"),
      );
    }
    // Not merely "no request right now": the box must have been quiet long
    // enough that the load has a chance to finish and do real work.
    const quietMs = quietSince === null ? 0 : Date.now() - quietSince;
    const startQuietMs = config().python.whisperStartQuietMs;
    if (quietMs < startQuietMs) {
      throw markWorkerEvictedError(
        new Error(
          `Whisper worker not started: only ${quietMs}ms of quiet ` +
            `(need ${startQuietMs}ms)`,
        ),
      );
    }
  },
  onSpawn: (child) => {
    noteWhisperWorkerStarting(child.pid);
    // The suspension hook is edge-triggered, but this child may have spawned
    // inside a user-request window that was already open, where no transition
    // fires. Check the level and evict at once: the request rejects as an
    // eviction and the task runner requeues the file once the user goes idle.
    if (isComputeWorkerSuspended(COMPUTE_WORKER_IDS.whisper)) {
      unloadWorker("spawned during a user-request window", { force: true });
    }
  },
  onReady: (message) => {
    const ready = message as WhisperReady;
    noteWhisperWorkerReady({
      pid: whisper.pid() ?? undefined,
      device: ready.device,
      fallbackFrom: ready.fallbackFrom,
      fallbackReason: ready.fallbackReason,
    });
    return {
      device: ready.device ?? "unknown",
      computeType: ready.computeType ?? "unknown",
      fallbackFrom: ready.fallbackFrom,
      fallbackReason: ready.fallbackReason,
    };
  },
  onExit: ({ code, signal, evicted, pendingCount }) => {
    clearIdleUnload(); // nothing left to unload; don't kill the next worker
    noteWhisperWorkerExit({ code, signal, evicted, pendingCount });
  },
  // The queue went empty: start counting down to unload. If the caller feeds
  // another file straight back in, transcribe cancels this.
  onRequestDone: () => armIdleUnload(config().python.whisperIdleUnloadMs, "idle"),
  onTimeout: ({ id, elapsedMs, context }) => {
    noteWhisperWorkerTimeout({
      requestId: id,
      operation: String(context.operation),
      videoPath: context.videoPath as string | undefined,
      elapsedMs,
    });
  },
});

// Registered after `whisper` exists: the hook calls its listener at once
// with the current state, and that call reads the client.
// A user request has arrived and the orchestrator froze us for it. Kill now,
// synchronously, without waiting for the in-flight transcription to finish: a
// frozen worker makes no progress anyway, so every byte it holds is taken
// straight from the request the freeze was meant to protect. The abandoned file
// is not lost — the kill is tagged deliberate, so its rejection is an eviction
// and the task runner leaves it pending for a later retry rather than marking
// it errored. Transcription is idempotent, so the discarded work is just time.
onComputeWorkerSuspensionChange(COMPUTE_WORKER_IDS.whisper, (isSuspended) => {
  if (isSuspended) {
    quietSince = null; // a user is active; the quiet stretch is over
    clearIdleUnload();
    unloadWorker("suspended for user request", { force: true });
    return;
  }
  quietSince = Date.now(); // activity window lapsed — quiet starts now
  armIdleUnload(config().python.whisperIdleUnloadMs, "idle");
});

const transcribe = async (videoPath: string, timeoutMs: number): Promise<TranscriptSegment[]> => {
  // Hold off the unload across the (possibly slow) spawn and model load too,
  // so a worker can't be reaped between becoming ready and being fed.
  clearIdleUnload();
  try {
    await whisper.ensureReady();
  } catch (error) {
    // Re-arm: a failed start may still have left a child behind.
    armIdleUnload(config().python.whisperIdleUnloadMs, "idle");
    throw error;
  }
  const { segments, device, fallbackFrom, fallbackReason } = await whisper.request<
    { segments: TranscriptSegment[] } & WhisperDevice
  >(
    { operation: "transcribe", videoPath },
    { timeoutMs, context: { operation: "transcribe", videoPath } },
  );
  if (fallbackFrom) {
    log.warn(
      { videoPath, device, fallbackFrom, fallbackReason },
      "Whisper worker moved off the GPU; transcribing on the CPU until it is unloaded",
    );
    noteWhisperWorkerFallback({ device, fallbackFrom, fallbackReason });
  }
  return segments;
};

export const transcribeWithWhisper = (
  videoPath: string,
  durationSeconds?: number,
): Promise<TranscriptSegment[]> =>
  transcribe(videoPath, transcriptionTimeoutMs(durationSeconds));
