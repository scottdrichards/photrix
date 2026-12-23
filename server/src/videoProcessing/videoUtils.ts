import { spawn } from "child_process";
import { access, mkdir, stat } from "fs/promises";
import { dirname } from "path";
import { StandardHeight } from "../common/standardHeights.ts";
import { bindChildProcessAbort } from "../common/abortableChildProcess.ts";
import { getMirroredCachedFilePath } from "../common/cacheUtils.ts";
import { type ConversionPriority } from "../common/conversionPriority.ts";
import { scheduleMediaConversion } from "../common/mediaConversionScheduler.ts";
import {
  createAbortError,
  runWithoutRequestAbortSignal,
} from "../common/requestAbort.ts";
import { getGpuAcceleration } from "./gpuAcceleration.ts";
import { getVideoSourceProfile, isHdrColorTransfer } from "./getVideoMetadata.ts";

const MAX_CAPTURED_LOG_CHARS = 64_000;

// Thumbnail and scrub frames are one-frame extracts that finish in seconds, but
// they run detached from any request (nothing ever aborts them) and share the
// two media-conversion slots with every image conversion. A run wedged on a
// damaged file or a stalled read from the media share would otherwise hold a
// slot until the server restarts; two of them stop all conversions.
const STILL_FRAME_SPAWN_OPTIONS = { timeout: 2 * 60_000, killSignal: "SIGKILL" } as const;

/**
 * Feedback #132/#133: HDR10/HDR10+ (PQ) and HLG source frames encode
 * brightness on a curve a plain SDR viewer doesn't know how to read. A bare
 * `scale` filter copies the samples through unchanged, which an SDR-assuming
 * JPEG viewer then displays flat and washed-out rather than tonemapped.
 * Deliberately NOT applied to the re-encoded preview/HLS video paths — #133
 * narrowed this to the static thumbnails specifically, since the video's own
 * contrast is a source-material property, not a bug in this app.
 *
 * Feedback #140: the first attempt at this (zscale's built-in `tonemap`,
 * applied per RGB channel in a floating-point working space) shipped a worse
 * bug than the one it fixed — real HDR10 phone footage came out with a
 * reddish, blotchy cast on skin highlights, reproduced across every
 * tonemap operator and npl value zscale offers, so it's a property of that
 * filter's naive per-channel rolloff, not a tuning problem. `libplacebo`'s
 * tonemapper is perceptual (it maps in a proper hue-preserving colour
 * space), confirmed by eye against the same source frame to fix exactly
 * this without introducing it. It needs a GPU context (Vulkan on this box's
 * Intel iGPU); on any failure — a box with no such context, a future ffmpeg
 * build without libplacebo — the caller falls back to the plain scale
 * rather than failing the thumbnail outright.
 */
const HDR_TO_SDR_LIBPLACEBO =
  "libplacebo=tonemapping=auto:colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv";

const buildThumbnailScaleFilter = (heightArg: number, isHdr: boolean): string => {
  const scale = `scale=-2:${heightArg}`;
  return isHdr ? `${HDR_TO_SDR_LIBPLACEBO},${scale}` : scale;
};

/**
 * Best-effort HDR probe for a thumbnail's `-vf`: on any failure (corrupt
 * file, ffprobe missing, unusual container) this assumes SDR rather than
 * blocking thumbnail generation on a second ffmpeg call succeeding.
 */
const probeIsHdr = async (filePath: string): Promise<boolean> => {
  try {
    const profile = await getVideoSourceProfile(filePath);
    return isHdrColorTransfer(profile.colorTransfer);
  } catch {
    return false;
  }
};

export const appendWithLimit = (current: string, chunk: string): string => {
  if (chunk.length >= MAX_CAPTURED_LOG_CHARS) {
    return chunk.slice(-MAX_CAPTURED_LOG_CHARS);
  }
  const combined = current + chunk;
  return combined.length > MAX_CAPTURED_LOG_CHARS
    ? combined.slice(combined.length - MAX_CAPTURED_LOG_CHARS)
    : combined;
};

export const pipeChildProcessLogs = (
  child: ReturnType<typeof spawn>,
  onCapturedStderr: (chunk: string) => void,
) => {
  child.stdout?.on("data", () => {});

  child.stderr?.on("data", (data: Buffer) => {
    onCapturedStderr(data.toString());
  });
};

/** Generates a static image thumbnail from the video and caches the result. Returns the cached file path. */
export const generateVideoThumbnail = async (
  filePath: string,
  height: StandardHeight = 320,
  _opts?: { priority?: ConversionPriority },
): Promise<string> => {
  await stat(filePath);
  const cachedPath = getMirroredCachedFilePath(filePath, height, "jpg");

  if (
    await access(cachedPath).then(
      () => true,
      () => false,
    )
  ) {
    return cachedPath;
  }

  // A single cheap frame-extract that populates a cache shared by every future
  // viewer of this video — let it run to completion even if the requester that
  // triggered it disconnects (e.g. a grid card scrolling out of view mid-decode
  // for a large/slow-to-decode file), otherwise the thumbnail can never win the
  // race and gets regenerated-and-aborted on every subsequent view.
  await runWithoutRequestAbortSignal(() =>
    scheduleMediaConversion(`video-thumbnail:${cachedPath}`, async (signal) => {
      if (
        await access(cachedPath).then(
          () => true,
          () => false,
        )
      ) {
        return;
      }

      const gpu = await getGpuAcceleration();
      const isHdr = await probeIsHdr(filePath);

      const generateWithMode = async (useHardware: boolean, useTonemap: boolean): Promise<void> => {
        await mkdir(dirname(cachedPath), { recursive: true });
        await new Promise<void>((resolve, reject) => {
          const args = [
            "-y",
            ...(useHardware && gpu ? gpu.hwaccelArgs : []),
            "-ss",
            "00:00:00",
            "-i",
            filePath,
            "-vframes",
            "1",
            "-vf",
            buildThumbnailScaleFilter(height === "original" ? -1 : height, useTonemap),
            cachedPath,
          ];

          const process = spawn("ffmpeg", args, STILL_FRAME_SPAWN_OPTIONS);
          const abortBinding = bindChildProcessAbort(process, signal);

          let stderr = "";

          pipeChildProcessLogs(process, (chunk) => {
            stderr = appendWithLimit(stderr, chunk);
          });

          process.on("close", (code, killedBy) => {
            abortBinding.cleanup();
            if (abortBinding.wasAborted()) {
              reject(createAbortError());
              return;
            }
            if (code === 0) {
              resolve();
              return;
            }

            if (useHardware && gpu?.isHardwareFailure(stderr)) {
              generateWithMode(false, useTonemap).then(resolve).catch(reject);
              return;
            }

            // The time limit, or the kernel short of memory: whatever ffmpeg
            // had printed by then is not a verdict on the file.
            if (killedBy) {
              reject(new Error(`Video thumbnail ffmpeg was stopped by ${killedBy}`));
              return;
            }

            reject(new Error(`Video thumbnail generation failed: ${stderr}`));
          });

          process.on("error", (error) => {
            abortBinding.cleanup();
            if (abortBinding.wasAborted()) {
              reject(createAbortError());
              return;
            }
            reject(error);
          });
        });
      };

      try {
        await generateWithMode(gpu !== null, isHdr);
      } catch (err) {
        // libplacebo needs a GPU/Vulkan context; on a box without one (or
        // any other tonemap-specific failure) a plain scale is always safe
        // and no worse than the pre-#132/#133 behavior.
        if (!isHdr) throw err;
        await generateWithMode(gpu !== null, false);
      }
    }),
  );
  return cachedPath;
};

/**
 * How many still frames make up the hover/scrub preview strip (feedback
 * #76). The original ask was true 15fps scrubbing, which would mean
 * decoding the whole video on every hover — not worth it on a weak CPU
 * with only an iGPU to spare. This ships the scoped-down version the feedback itself
 * flagged as acceptable: a handful of low-res frames extracted and cached
 * once at generation time (same pattern as generateVideoThumbnail's single
 * frame), then cycled client-side as the pointer moves across the tile —
 * "coarse scrubbing", not true per-frame decode.
 */
export const VIDEO_SCRUB_FRAME_COUNT: number = 5;

/** Resolution for scrub frames — matches the feedback's own "160p" suggestion. */
const VIDEO_SCRUB_HEIGHT = 160;

/**
 * Generates (or returns already-cached) the scrub-preview frame at `index`
 * (0-based, < VIDEO_SCRUB_FRAME_COUNT). Each frame is a fast `-ss` seek, as
 * cheap as the existing single-frame thumbnail, and cached individually so a
 * repeat request for any one frame is free. Frames are spread across the
 * middle 80% of the video's duration (10%..90%) to skip black lead-in/
 * fade-out. `durationSeconds` comes from the caller (the `files.duration`
 * column, already populated by the EXIF scan) rather than an extra ffprobe
 * call here — this file stays a pure "run ffmpeg, cache the result" layer.
 */
export const generateVideoScrubFrame = async (
  filePath: string,
  index: number,
  durationSeconds: number,
  _opts?: { priority?: ConversionPriority },
): Promise<string | null> => {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return null;
  await stat(filePath);
  const cachedPath = getMirroredCachedFilePath(
    filePath,
    `scrub.${index}.${VIDEO_SCRUB_HEIGHT}`,
    "jpg",
  );

  if (
    await access(cachedPath).then(
      () => true,
      () => false,
    )
  ) {
    return cachedPath;
  }

  const duration = durationSeconds;
  const offsetSeconds =
    VIDEO_SCRUB_FRAME_COUNT === 1
      ? duration / 2
      : duration * (0.1 + (0.8 * index) / (VIDEO_SCRUB_FRAME_COUNT - 1));

  await runWithoutRequestAbortSignal(() =>
    scheduleMediaConversion(`video-scrub:${cachedPath}`, async (signal) => {
      if (
        await access(cachedPath).then(
          () => true,
          () => false,
        )
      ) {
        return;
      }

      const gpu = await getGpuAcceleration();
      const isHdr = await probeIsHdr(filePath);

      const generateWithMode = async (useHardware: boolean, useTonemap: boolean): Promise<void> => {
        await mkdir(dirname(cachedPath), { recursive: true });
        await new Promise<void>((resolve, reject) => {
          const args = [
            "-y",
            ...(useHardware && gpu ? gpu.hwaccelArgs : []),
            "-ss",
            offsetSeconds.toFixed(2),
            "-i",
            filePath,
            "-vframes",
            "1",
            "-vf",
            buildThumbnailScaleFilter(VIDEO_SCRUB_HEIGHT, useTonemap),
            cachedPath,
          ];

          const process = spawn("ffmpeg", args, STILL_FRAME_SPAWN_OPTIONS);
          const abortBinding = bindChildProcessAbort(process, signal);

          let stderr = "";

          pipeChildProcessLogs(process, (chunk) => {
            stderr = appendWithLimit(stderr, chunk);
          });

          process.on("close", (code) => {
            abortBinding.cleanup();
            if (abortBinding.wasAborted()) {
              reject(createAbortError());
              return;
            }
            if (code === 0) {
              resolve();
              return;
            }

            if (useHardware && gpu?.isHardwareFailure(stderr)) {
              generateWithMode(false, useTonemap).then(resolve).catch(reject);
              return;
            }

            reject(new Error(`Video scrub frame generation failed: ${stderr}`));
          });

          process.on("error", (error) => {
            abortBinding.cleanup();
            if (abortBinding.wasAborted()) {
              reject(createAbortError());
              return;
            }
            reject(error);
          });
        });
      };

      try {
        await generateWithMode(gpu !== null, isHdr);
      } catch (err) {
        if (!isHdr) throw err;
        await generateWithMode(gpu !== null, false);
      }
    }),
  );
  return cachedPath;
};

/** Normalized top-left box (0..1) of the upright frame — same shape as the image `CropBox`. */
type VideoFrameCrop = { x: number; y: number; width: number; height: number };

const cropFilter = ({ x, y, width, height }: VideoFrameCrop): string => {
  // Keep the box inside the frame; ffmpeg rejects a crop that overruns it.
  const w = Math.min(width, 1 - x);
  const h = Math.min(height, 1 - y);
  const f = (n: number) => n.toFixed(5);
  return `crop=w=iw*${f(w)}:h=ih*${f(h)}:x=iw*${f(x)}:y=ih*${f(y)}`;
};

/** Where `generateVideoFrameCrop` keeps its result for this file, frame, crop and height. */
export const getVideoFrameCropCachePath = (
  filePath: string,
  timeMs: number,
  crop: VideoFrameCrop,
  height: StandardHeight,
): string => {
  const q = (n: number) => Math.round(Math.min(1, Math.max(0, n)) * 1e5);
  return getMirroredCachedFilePath(
    filePath,
    `frame.${Math.round(timeMs)}.${height}.crop_${q(crop.x)}_${q(crop.y)}_${q(crop.width)}_${q(crop.height)}`,
    "jpg",
  );
};

/**
 * A crop of one frame of a video: the face crop for a face found in a video
 * (`faces.frameTimeMs`). Cached per frame, box and height, so each People tile
 * pays for its seek once.
 *
 * Always a CPU decode, never `hwaccelArgs`: the face boxes were measured on
 * upright CPU frames, and ffmpeg's auto-rotate does nothing to VAAPI frames, so
 * a hardware decode of a portrait video would crop the wrong region.
 */
export const generateVideoFrameCrop = async (
  filePath: string,
  timeMs: number,
  crop: VideoFrameCrop,
  height: StandardHeight,
): Promise<string> => {
  await stat(filePath);
  const cachedPath = getVideoFrameCropCachePath(filePath, timeMs, crop, height);
  const exists = () =>
    access(cachedPath).then(
      () => true,
      () => false,
    );
  if (await exists()) return cachedPath;

  await runWithoutRequestAbortSignal(() =>
    scheduleMediaConversion(`video-frame-crop:${cachedPath}`, async (signal) => {
      if (await exists()) return;
      const isHdr = await probeIsHdr(filePath);
      await mkdir(dirname(cachedPath), { recursive: true });

      const generate = (useTonemap: boolean) =>
        new Promise<void>((resolve, reject) => {
          const filters = [
            ...(useTonemap ? [HDR_TO_SDR_LIBPLACEBO] : []),
            cropFilter(crop),
            `scale=-2:${height === "original" ? -1 : height}`,
          ];
          const args = [
            "-y",
            "-ss",
            (timeMs / 1_000).toFixed(3),
            "-i",
            filePath,
            "-frames:v",
            "1",
            "-vf",
            filters.join(","),
            cachedPath,
          ];
          const child = spawn("ffmpeg", args, STILL_FRAME_SPAWN_OPTIONS);
          const abortBinding = bindChildProcessAbort(child, signal);
          let stderr = "";
          pipeChildProcessLogs(child, (chunk) => {
            stderr = appendWithLimit(stderr, chunk);
          });
          child.on("close", (code) => {
            abortBinding.cleanup();
            if (abortBinding.wasAborted()) reject(createAbortError());
            else if (code === 0) resolve();
            else reject(new Error(`Video frame crop failed: ${stderr}`));
          });
          child.on("error", (error) => {
            abortBinding.cleanup();
            reject(abortBinding.wasAborted() ? createAbortError() : error);
          });
        });

      try {
        await generate(isHdr);
      } catch (err) {
        // Same fallback as the thumbnails: no tonemap beats no crop.
        if (!isHdr) throw err;
        await generate(false);
      }
    }),
  );
  return cachedPath;
};
