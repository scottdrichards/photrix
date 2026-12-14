import { spawn } from "child_process";
import { existsSync } from "fs";
import { mkdir, stat } from "fs/promises";
import { join } from "path";
import { pipeChildProcessLogs, appendWithLimit } from "./videoUtils.ts";
import { getGpuAcceleration, type GpuAcceleration } from "./gpuAcceleration.ts";
import { HLS_SEGMENT_SECONDS } from "./buildHlsPlaylist.ts";
import { hlsOutputFrameRate } from "./hlsOutputFrameRate.ts";
import { getLogger } from "../observability/logger.ts";
import { pathToken } from "../observability/privacy.ts";
import { getCachedVideoSourceProfile, type VideoSourceProfile } from "./getVideoMetadata.ts";
import { queryGpuFreeMB } from "../systemStatus/systemMetrics.ts";
import { reclaimGpuForUser } from "../taskOrchestrator/computeWorkers.ts";
import { getMultibitrateHLSDirectory, variantForHeight, type Variant } from "./hlsLayout.ts";
import { nextEncodeTier, selectEncodePipeline, type EncodeTier } from "./encodePipeline.ts";

const log = getLogger("HLS");

// Free VRAM (MB) a GPU transcode needs for NVDEC+NVENC of a 4K stream. Below
// this, a user playback request evicts the background ML workers' VRAM rather
// than letting ffmpeg OOM and fall back to realtime-starved libx264.
const GPU_HEADROOM_MB = 1500;
const RECLAIM_POLL_MS = 150;
const RECLAIM_TIMEOUT_MS = 1500;

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Ensure enough free VRAM for a GPU encode before spawning ffmpeg. Background ML
 * workers keep models resident in VRAM even while SIGSTOP-frozen for a user
 * request, so without this a transcode can't allocate CUDA memory and dies.
 * reclaimGpuForUser() kills the leaseless background workers; we then poll
 * briefly for the VRAM to actually come back before spawning. The orchestrator
 * releases the reclaim (letting them respawn) once the user goes idle.
 */
const ensureGpuHeadroom = async (): Promise<void> => {
  const free = await queryGpuFreeMB();
  if (free === undefined || free >= GPU_HEADROOM_MB) return;
  log.info(
    { freeMB: free, needMB: GPU_HEADROOM_MB },
    "GPU VRAM low; reclaiming from background workers for user transcode",
  );
  reclaimGpuForUser();
  const deadline = Date.now() + RECLAIM_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await delay(RECLAIM_POLL_MS);
    const now = await queryGpuFreeMB();
    if (now === undefined || now >= GPU_HEADROOM_MB) return;
  }
};


/** Last few ffmpeg stderr lines, for logs and error messages. */
const stderrTail = (stderr: string): string =>
  stderr.trim().split("\n").slice(-3).join(" | ");

/**
 * ffmpeg's stderr quotes its input file and output directory; swap both for
 * tokens so a failed encode's diagnostics don't record which video was played.
 */
const scrubEncodePaths = (text: string, filePath: string, hlsDir: string): string =>
  text.split(filePath).join(pathToken(filePath)).split(hlsDir).join(pathToken(hlsDir));

/**
 * ffmpeg arguments that start an encode at `startSegment` instead of 0. Input
 * `-ss` seeks; `-output_ts_offset` puts the output back on the whole file's
 * timeline and `-start_number` keeps the file names, so a segment written by a
 * seek-started encode is interchangeable with the same segment from an encode
 * from 0 (measured: same frame count and cut points, first PTS within ~20 ms).
 * Forced keyframes count from the seek point, and the seek lands on a segment
 * boundary, so segment cuts stay on whole seconds.
 *
 * Not `-copyts`: it keeps the source's own timestamp base, which differs from
 * an encode from 0 whenever the source's start time isn't 0 (phones and cameras
 * commonly aren't). An earlier seek-start used it, and the mismatch at every
 * splice between the two encodes' segments was a visible stutter.
 */
const seekStartArgs = (
  startSegment: number,
): { input: string[]; output: string[] } => {
  if (startSegment <= 0) return { input: [], output: ["-start_number", "0"] };
  const seconds = String(startSegment * HLS_SEGMENT_SECONDS);
  return {
    input: ["-ss", seconds],
    output: ["-output_ts_offset", seconds, "-start_number", String(startSegment)],
  };
};

const segmentFileName = (index: number): string =>
  `segment_${String(index).padStart(3, "0")}.ts`;

/**
 * Runs a single-variant HLS encode for one height, from `startSegment` (0, or
 * where a seek landed). Writes segments + playlist into `{height}p/`. Falls back
 * down the tiers if hardware encoding fails.
 */
const encodeVariant = (
  filePath: string,
  hlsDir: string,
  variant: Variant,
  gpu: GpuAcceleration | null,
  source: VideoSourceProfile,
  onSpawn?: (child: ReturnType<typeof spawn>) => void,
  tier: EncodeTier = "gpu-frames",
  startSegment = 0,
): Promise<void> => {
  const rotation = source.rotation;
  const fps = hlsOutputFrameRate(source.frameRate);
  const [fpsNum, fpsDen] = fps.split("/").map(Number);
  const maxGopFrames = Math.ceil((fpsNum / fpsDen) * HLS_SEGMENT_SECONDS);
  const pipeline = selectEncodePipeline(variant.height, gpu, source, tier);
  return new Promise((resolve, reject) => {
    const {
      hwaccelArgs,
      vf,
      videoCodec,
      encoderArgs,
      useCudaPipeline,
      useNvidia,
      useIntel,
      encoderLabel,
    } = pipeline;

    const variantDir = join(hlsDir, `${variant.height}p`);
    const seek = seekStartArgs(startSegment);

    const args: string[] = [
      "-y",
      ...hwaccelArgs,
      ...seek.input,
      "-i",
      filePath,
      "-vf",
      vf,
      // `-r` is only needed for the full CUDA pipeline: frames stay on the GPU so the
      // CPU `fps` filter can't run. All other paths have `fps=` in the vf chain above.
      ...(useCudaPipeline ? ["-r", fps] : []),
      "-c:v",
      videoCodec,
      ...encoderArgs,
      "-b:v",
      String(variant.bitrate),
      "-maxrate",
      variant.maxrate,
      "-bufsize",
      variant.bufsize,
      // Force keyframes at exact integer-second boundaries so HLS segment cuts land
      // on clean 1s boundaries. Plain `-g N` counts GOP frames from the first output
      // PTS, which is non-zero for sources with B-frames before the first I-frame
      // (e.g. Canon cameras, iPhones), producing irregular segment durations that
      // mismatch the synthetic VOD playlist's fixed 1s EXTINFs.
      "-force_key_frames",
      `expr:gte(t,n_forced*${HLS_SEGMENT_SECONDS})`,
      // Upper bound only (one segment's worth of frames); the forced keyframes
      // above are what align segments, at any frame rate.
      "-g",
      String(maxGopFrames),
      "-c:a",
      "aac",
      "-b:a",
      variant.audioBitrate,
      "-f",
      "hls",
      "-hls_time",
      String(HLS_SEGMENT_SECONDS),
      "-hls_list_size",
      "0",
      ...seek.output,
      "-hls_segment_type",
      "mpegts",
      "-hls_flags",
      "independent_segments+temp_file",
      "-hls_segment_filename",
      join(variantDir, "segment_%03d.ts"),
      "-hls_playlist_type",
      "event",
      join(variantDir, "playlist.m3u8"),
    ];

    const launch = async () => {
      // Re-assert the output directory on every spawn, including the software
      // retry after a GPU failure: the tree is ephemeral and can be reaped or
      // cleared between attempts, and ffmpeg's HLS muxer fails outright if the
      // directory behind -hls_segment_filename is missing.
      await mkdir(variantDir, { recursive: true });

      // Evict background ML VRAM before a GPU encode so ffmpeg can allocate
      // NVDEC/NVENC memory instead of OOMing into realtime-starved libx264.
      if (useCudaPipeline || useNvidia) await ensureGpuHeadroom();

      const spawnedAt = Date.now();
      const process = spawn("ffmpeg", args);
      onSpawn?.(process);

      log.info(
        {
          hlsDir: pathToken(hlsDir),
          variant: `${variant.height}p`,
          encoder: encoderLabel,
          rotation,
          startSegment,
        },
        "HLS encode spawned",
      );

      // Time-to-first-segment: the user-perceived startup latency.
      const firstSegment = join(variantDir, segmentFileName(startSegment));
      const firstSegmentPoll = setInterval(() => {
        if (!existsSync(firstSegment)) return;
        clearInterval(firstSegmentPoll);
        log.info(
          {
            hlsDir: pathToken(hlsDir),
            variant: `${variant.height}p`,
            ms: Date.now() - spawnedAt,
          },
          "HLS first segment ready",
        );
      }, 100);
      firstSegmentPoll.unref?.();

      let stderr = "";
      pipeChildProcessLogs(process, (chunk) => {
        stderr = appendWithLimit(stderr, chunk);
      });

      process.on("close", (code, signal) => {
        clearInterval(firstSegmentPoll);
        if (code === 0) {
          log.info(
            {
              hlsDir: pathToken(hlsDir),
              variant: `${variant.height}p`,
              ms: Date.now() - spawnedAt,
            },
            "HLS encode complete",
          );
          resolve();
          return;
        }

        // Killed by a signal means *we* killed it — the idle reaper retiring a
        // variant the player switched away from, a session reap, or a
        // replacement encode. That is a cancellation, not a failure, and must
        // not be retried: every hardware encode's stderr mentions "vaapi"
        // (device init, encoder name), so isHardwareFailure says yes to any
        // non-zero exit, and an ABR switch would silently respawn the variant
        // the user just left as libx264 — burning every core at ~0.1x realtime
        // and starving the variant they switched *to*.
        if (signal) {
          log.debug(
            { hlsDir: pathToken(hlsDir), variant: `${variant.height}p`, signal },
            "HLS encode cancelled",
          );
          resolve();
          return;
        }

        if (
          (useCudaPipeline || useNvidia || useIntel) &&
          gpu &&
          gpu.isHardwareFailure(stderr)
        ) {
          // Step down one tier rather than straight to CPU: on Intel the
          // GPU-frame pipeline is the fragile one (it needs a decodable codec
          // and a mappable surface), while the system-frame pipeline still
          // encodes on the iGPU and is many times faster than libx264.
          const nextTier = nextEncodeTier(pipeline);
          log.warn(
            {
              hlsDir: pathToken(hlsDir),
              variant: `${variant.height}p`,
              nextTier,
              stderr: scrubEncodePaths(stderrTail(stderr), filePath, hlsDir),
            },
            "GPU encode failed, retrying on a lower tier",
          );
          encodeVariant(
            filePath,
            hlsDir,
            variant,
            nextTier === "software" ? null : gpu,
            source,
            onSpawn,
            nextTier,
            startSegment,
          )
            .then(resolve)
            .catch(reject);
          return;
        }
        // Surface the ffmpeg stderr tail so a failed encode is diagnosable
        // rather than an opaque "generation failed" with no cause.
        const detail = scrubEncodePaths(stderrTail(stderr), filePath, hlsDir);
        reject(
          new Error(
            `HLS ABR generation failed (exit ${code ?? "unknown"})${detail ? `: ${detail}` : ""}`,
          ),
        );
      });

      process.on("error", (err) => {
        clearInterval(firstSegmentPoll);
        reject(err);
      });
    };

    launch().catch(reject);
  });
};

/**
 * Generates a single HLS variant on the fly. `height` is one the request
 * handler has already checked against the source (clampToSupportedHeight),
 * from `startSegment` (default 0, the beginning of the file). Segments not yet written are
 * long-polled by the segment handler (see waitForHlsFile) until ffmpeg produces them.
 * The output is ephemeral and is reaped once playback goes idle.
 */
export const generateVariantHLS = async (
  filePath: string,
  height: number,
  opts?: {
    onSpawn?: (child: ReturnType<typeof spawn>) => void;
    startSegment?: number;
  },
): Promise<void> => {
  await stat(filePath);
  const variant = variantForHeight(height);
  if (!variant) throw new Error(`Unsupported HLS height: ${height}`);

  const hlsDir = getMultibitrateHLSDirectory(filePath);
  await mkdir(join(hlsDir, `${variant.height}p`), { recursive: true });

  const [gpu, source] = await Promise.all([
    getGpuAcceleration(),
    getCachedVideoSourceProfile(filePath),
  ]);
  await encodeVariant(
    filePath,
    hlsDir,
    variant,
    gpu,
    source,
    opts?.onSpawn,
    "gpu-frames",
    opts?.startSegment ?? 0,
  );
};
