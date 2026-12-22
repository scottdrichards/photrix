import { stat, mkdir, access } from "fs/promises";
import { dirname } from "path";
import { StandardHeight } from "../common/standardHeights.ts";
import { getMirroredCachedFilePath } from "../common/cacheUtils.ts";
import { type ConversionPriority } from "../common/conversionPriority.ts";
import { scheduleMediaConversion } from "../common/mediaConversionScheduler.ts";
import { createAbortError, getRequestAbortSignal } from "../common/requestAbort.ts";
import { getLogger } from "../observability/logger.ts";
import { clamp01 } from "../common/clamp01.ts";
import { resolvePythonInvocation } from "./imagePythonInterpreter.ts";
import {
  acquireWorker,
  destroyWorker,
  releaseWorker,
  UndecodableImageError,
} from "./imageWorkerPool.ts";

const log = getLogger("convertImage");

// Helper function to ensure cache directory exists
const ensureCacheDir = async (filePath: string): Promise<void> => {
  await mkdir(dirname(filePath), { recursive: true });
};

/**
 * Resolve and validate the Python interpreter used for image conversion. Call at
 * startup so a missing interpreter or missing image dependency fails loudly here
 * instead of surfacing as a per-request 422 during image serving.
 */
export const ensureImageConversionReady = async (): Promise<void> => {
  const { command } = await resolvePythonInvocation();
  log.info({ pythonCommand: command }, "Image conversion Python validated");
};

// Converted images are emitted as WebP: ~30% smaller than JPEG at matching
// quality with universal modern-browser support. process_image.py picks the
// encoder from the output file extension, so the extension and content type must
// stay in sync — both are derived from here.
export const IMAGE_OUTPUT_EXTENSION = "webp";
export const IMAGE_OUTPUT_CONTENT_TYPE = "image/webp";

// WebP is the default (smaller than JPEG), but some consumers can't decode it —
// notably link-unfurl bots (Microsoft Teams, Outlook) that fetch og:image and
// silently drop the whole preview card on an unsupported format. Those callers
// ask for "jpeg" so the served bytes are universally viewable. process_image.py
// picks the encoder from the output extension, so ext and content type are paired.
export type ImageOutputFormat = "webp" | "jpeg";

const OUTPUT_EXTENSION: Record<ImageOutputFormat, string> = {
  webp: "webp",
  jpeg: "jpg",
};

const OUTPUT_CONTENT_TYPE: Record<ImageOutputFormat, string> = {
  webp: "image/webp",
  jpeg: "image/jpeg",
};

export const contentTypeForImageFormat = (format: ImageOutputFormat): string =>
  OUTPUT_CONTENT_TYPE[format];

export class ImageConversionError extends Error {
  constructor(
    message: string,
    readonly inputPath: string,
    readonly stderr: string,
    readonly exitCode?: number,
    /** The file's content is at fault, not the worker, the media share or the cache. */
    readonly undecodable = false,
  ) {
    super(message);
    this.name = "ImageConversionError";
  }
}

/**
 * Crop region expressed as normalized top-left fractions (0..1) of the
 * EXIF-oriented source image.
 */
export type CropBox = { x: number; y: number; width: number; height: number };

const buildConversionError = (
  inputPath: string,
  detail: string,
  exitCode?: number | null,
  undecodable = false,
): ImageConversionError => {
  const normalizedError = detail.trim() || "Image conversion worker failed";
  const isCorrupt =
    /unexpected end of file/i.test(normalizedError) ||
    /invalid input/i.test(normalizedError);
  const isMissingDependency =
    /modulenotfounderror/i.test(normalizedError) ||
    /no module named/i.test(normalizedError);

  const baseMessage = isCorrupt
    ? `Corrupt or unreadable image ${inputPath}: ${normalizedError}`
    : `Image conversion failed for ${inputPath}: ${normalizedError}`;

  const message = isMissingDependency
    ? `${baseMessage}\n\nPython dependencies may be missing. Try: bun run --filter server python:install (installs server/python/requirements.txt)`
    : baseMessage;

  log.error(
    { inputPath, exitCode, stderr: normalizedError },
    "Image conversion failed",
  );
  return new ImageConversionError(
    message,
    inputPath,
    normalizedError,
    exitCode ?? undefined,
    undecodable,
  );
};

// A conversion is seconds of work; anything this long means a wedged decoder.
// Killing the worker frees its scheduler lane and it respawns on next use.
const JOB_TIMEOUT_MS = 5 * 60_000;

const generateImageUnthrottled = async (
  inputPath: string,
  outputs: Array<{ path: string; height: StandardHeight; crop?: CropBox }>,
  signal?: AbortSignal,
): Promise<void> => {
  if (signal?.aborted) throw createAbortError();

  // Resolve a real python executable (Windows Store shim `python.exe` will not work).
  const { command, baseArgs } = await resolvePythonInvocation();
  const worker = acquireWorker(command, baseArgs);

  const request = {
    id: ++worker.currentId,
    inputPath,
    outputs: outputs.map((o) => ({
      path: o.path,
      height: o.height === "original" ? null : o.height,
      ...(o.crop ? { crop: [o.crop.x, o.crop.y, o.crop.width, o.crop.height] } : {}),
    })),
  };

  // An abort mid-decode kills the worker outright — there is no way to cancel
  // an in-flight PIL decode cooperatively, and freeing the CPU now is the
  // point. The pool respawns a fresh worker on next use.
  const onAbort = () => destroyWorker(worker, createAbortError());
  signal?.addEventListener("abort", onAbort, { once: true });

  const jobTimer = setTimeout(() => {
    destroyWorker(
      worker,
      buildConversionError(
        inputPath,
        `conversion timed out after ${JOB_TIMEOUT_MS}ms`,
      ),
    );
  }, JOB_TIMEOUT_MS);
  jobTimer.unref?.();

  try {
    try {
      await worker.ready;
    } catch (error) {
      // Startup failure (missing deps, crashed interpreter): classify from the
      // worker's stderr so the caller gets the same actionable guidance the
      // spawn-per-job design produced.
      if (signal?.aborted) throw createAbortError();
      throw buildConversionError(
        inputPath,
        error instanceof Error ? error.message : String(error),
        worker.exitCode,
      );
    }
    if (signal?.aborted) throw createAbortError();

    await new Promise<void>((resolve, reject) => {
      worker.pending = { id: request.id, resolve, reject };
      try {
        worker.child.stdin?.write(JSON.stringify(request) + "\n");
      } catch (error) {
        worker.pending = null;
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    }).catch((error: unknown) => {
      if (signal?.aborted) throw createAbortError();
      if (error instanceof ImageConversionError) throw error;
      throw buildConversionError(
        inputPath,
        error instanceof Error ? error.message : String(error),
        worker.exitCode,
        error instanceof UndecodableImageError,
      );
    });

    releaseWorker(worker);
  } catch (error) {
    // Failure paths that leave the worker healthy (a per-job error response)
    // can still reuse it; crash/abort paths have already destroyed it.
    if (!worker.dead && !worker.pending) releaseWorker(worker);
    throw error;
  } finally {
    clearTimeout(jobTimer);
    signal?.removeEventListener("abort", onAbort);
  }
};

const generateImage = async (
  inputPath: string,
  outputs: Array<{ path: string; height: StandardHeight; crop?: CropBox }>,
): Promise<void> => {
  const key = outputs
    .map((output) => output.path)
    .sort()
    .join("\n");
  await scheduleMediaConversion(
    `image:${key}`,
    async (signal) => {
      const missingOutputs = await Promise.all(
        outputs.map(async (output) => ({
          ...output,
          exists: await access(output.path).then(
            () => true,
            () => false,
          ),
        })),
      );
      const uncachedOutputs = missingOutputs.filter((output) => !output.exists);
      if (uncachedOutputs.length === 0) {
        return;
      }
      await generateImageUnthrottled(inputPath, uncachedOutputs, signal);
    },
    {
      signal: getRequestAbortSignal(),
    },
  );
};

/**
 * Creates a converted image at the specified height, caching the result.
 * @returns Path of converted image
 */
export const convertImage = async (
  filePath: string,
  height: StandardHeight = 2160,
  _opts?: { priority?: ConversionPriority; format?: ImageOutputFormat },
): Promise<string> => {
  await stat(filePath);
  const extension = OUTPUT_EXTENSION[_opts?.format ?? "webp"];
  const cachedPath = getMirroredCachedFilePath(filePath, height, extension);

  const cachedExists = await access(cachedPath).then(
    () => true,
    () => false,
  );
  if (cachedExists) {
    return cachedPath;
  }

  await ensureCacheDir(cachedPath);
  await generateImage(filePath, [{ path: cachedPath, height }]);
  return cachedPath;
};

/** Rounds a fraction to 5 decimals so near-identical crops share a cache entry. */
const cropToken = (crop: CropBox): string => {
  const q = (n: number) => Math.round(clamp01(n) * 1e5).toString();
  return `crop_${q(crop.x)}_${q(crop.y)}_${q(crop.width)}_${q(crop.height)}`;
};

/** Where `convertImageCrop` keeps its result for this file, crop and height. */
export const getImageCropCachePath = (
  filePath: string,
  crop: CropBox,
  height: StandardHeight,
): string =>
  getMirroredCachedFilePath(
    filePath,
    `${height}.${cropToken(crop)}`,
    IMAGE_OUTPUT_EXTENSION,
  );

/**
 * Creates a converted image cropped to `crop` (normalized top-left fractions of
 * the EXIF-oriented image) and resized so its longest side is at most `height`,
 * caching the result. The crop is applied before the resize, so a small crop is
 * served at higher effective resolution (and smaller file size) than cropping a
 * pre-scaled image would allow.
 * @returns Path of converted image
 */
export const convertImageCrop = async (
  filePath: string,
  crop: CropBox,
  height: StandardHeight = 2160,
  _opts?: { priority?: ConversionPriority },
): Promise<string> => {
  await stat(filePath);
  const cachedPath = getImageCropCachePath(filePath, crop, height);

  const cachedExists = await access(cachedPath).then(
    () => true,
    () => false,
  );
  if (cachedExists) {
    return cachedPath;
  }

  await ensureCacheDir(cachedPath);
  await generateImage(filePath, [{ path: cachedPath, height, crop }]);
  return cachedPath;
};

export const convertImageToMultipleSizes = async (
  filePath: string,
  heights: StandardHeight[],
  _opts?: { priority?: ConversionPriority },
): Promise<void> => {
  await stat(filePath);

  const existChecks = await Promise.all(
    heights.map(async (height) => {
      const p = getMirroredCachedFilePath(filePath, height, IMAGE_OUTPUT_EXTENSION);
      const exists = await access(p).then(
        () => true,
        () => false,
      );
      return { height, path: p, exists };
    }),
  );
  const outputs = existChecks.filter((o) => !o.exists);

  if (outputs.length === 0) {
    return;
  }

  await Promise.all(outputs.map((o) => ensureCacheDir(o.path)));
  await generateImage(filePath, outputs);
};
