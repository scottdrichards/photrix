import { getLogger } from "../observability/logger.ts";
import { createModelLoadTimer, type ModelLoadProgress } from "../common/modelLoadTimer.ts";
import { createPythonWorkerClient } from "../python/pythonWorkerClient.ts";
import {
  COMPUTE_WORKER_IDS,
  withForegroundWorker,
  awaitForegroundIdle,
} from "../taskOrchestrator/computeWorkers.ts";
import type { DetectedFace, FaceAttributes } from "../faceDetection/faceDetector.type.ts";
import { parseFaceAttributes } from "../faceDetection/faceAttributes.ts";
import { config } from "../config/config.ts";
import { childProcessEnv } from "../config/childEnv.ts";

/**
 * Process manager for the combined image-analysis worker. A single Python
 * process holds both the InsightFace and CLIP models and decodes each image
 * once, so face detection and semantic embedding no longer load every photo
 * twice. The Node side keeps the same request/response framing as the other
 * workers and dispatches by numeric id.
 *
 * A single Python process handles both background image analysis and search
 * text-embedding. Inside the worker, embedText requests are routed to a
 * dedicated thread so a search query waits at most one CLIP forward pass
 * (~200 ms) rather than an entire analyzeImage pipeline (5–15 s).
 */

type RawFace = {
  box: { x: number; y: number; width: number; height: number };
  confidence: number;
  embedding: number[];
  attributes?: Record<string, unknown>;
};

type WorkerSuccess = {
  faces?: RawFace[];
  embedding?: number[];
  attributes?: Array<{ id?: unknown } & Record<string, unknown>>;
  facesError?: string;
  embeddingError?: string;
  /** Set when the face model is configured for the GPU but this call ran on CPU. */
  facesOnCpuFallback?: boolean;
};

/** Thrown when the image itself is unreadable (truncated, corrupt, missing).
 *  Unlike transient worker errors (timeout, crash), this will never succeed on
 *  retry, so callers should record a permanent skip rather than scheduling a
 *  re-run.
 */
export class PermanentImageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermanentImageError";
  }
}

export type AnalyzeImageOptions = {
  faces: boolean;
  embed: boolean;
  /**
   * Run as *foreground* work: take a lease that pins the worker awake for the
   * duration of the call, the same way a search query's text embedding does.
   *
   * Background callers must leave this off — they queue politely behind
   * foreground work. A live caller must turn it on, because the orchestrator
   * suspends (SIGSTOP) and GPU-reclaims (SIGKILL) any worker with no lease on
   * it, and a request that is itself bracketed as user activity would otherwise
   * freeze or kill the very worker it is waiting on. Both suspension and
   * reclaim skip leased workers.
   */
  foreground?: boolean;
};

export type ImageAnalysisResult = {
  faces?: DetectedFace[];
  embedding?: Float32Array;
  facesError?: string;
  embeddingError?: string;
};

export const resolveImageAnalysisWorkerRuntime = (
  env: NodeJS.ProcessEnv = childProcessEnv(),
): { faceProvider: string; clipDevice: string } => {
  const faceProvider =
    env.PHOTRIX_INSIGHTFACE_PROVIDER?.trim() ??
    env.PHOTRIX_CLIP_PROVIDER?.trim() ??
    "CPUExecutionProvider";
  const clipDevice = env.PHOTRIX_CLIP_DEVICE?.trim() ?? "cpu";
  return { faceProvider, clipDevice };
};

const REQUEST_TIMEOUT_MS = 120_000;

const asDetectedFace = (face: RawFace): DetectedFace => ({
  box: {
    x: face.box.x,
    y: face.box.y,
    width: face.box.width,
    height: face.box.height,
  },
  confidence: face.confidence,
  embedding: Float64Array.from(face.embedding),
  // Present (possibly empty) whenever the worker ran the attribute pass;
  // absent only for a worker predating it. The distinction matters: absent
  // leaves the face on the backfill queue, empty records "scored, unjudgeable".
  ...(face.attributes ? { attributes: parseFaceAttributes(face.attributes) } : {}),
});

/**
 * How ready a search model is, from the searcher's point of view:
 * - "ready": loaded in memory; a query embeds in milliseconds.
 * - "loading": being loaded right now (process starting, waiting for the GPU,
 *   or a first embed pulling the weights in).
 * - "cold": not loaded; the next query pays the full load.
 * - "unavailable": deliberately disabled on this server.
 */
export type SearchModelState = "ready" | "loading" | "cold" | "unavailable";

// The Python side loads CLIP lazily on the first embed, *after* reporting
// "ready", so process readiness says nothing about whether a search will be
// fast. Track it here: warm once an embed has come back from the current
// process, cold again when that process exits.
let clipWarm = false;
let clipRequestsInFlight = 0;
// Times a load from the searcher's side: process start plus CLIP's lazy load.
const clipLoad = createModelLoadTimer();

// The orchestrator may freeze this process while a user request is in flight.
// embedText (search) goes through withForegroundWorker, so a query is never
// blocked by a background suspension of the shared worker.
const analysisWorker = createPythonWorkerClient({
  workerId: COMPUTE_WORKER_IDS.image,
  name: "Image analysis worker",
  log: getLogger("imageAnalysisWorker"),
  script: "image_analysis_worker.py",
  args: () => {
    const { faceProvider, clipDevice } = resolveImageAnalysisWorkerRuntime();
    return [faceProvider, clipDevice];
  },
  // The GPU init slot keeps a CLAP worker that also wants CUDA from racing us
  // for memory; a CPU-only setup doesn't need it.
  usesGpu: () => resolveImageAnalysisWorkerRuntime().clipDevice !== "cpu",
  readyTimeoutMs: () => config().python.imageWorkerReadyTimeoutMs,
  beforeStart: () => clipLoad.start(),
  onReady: () => {
    // A process started for other work hasn't begun loading CLIP, so stop
    // timing until something asks for it.
    if (clipRequestsInFlight === 0) clipLoad.abandon();
    return resolveImageAnalysisWorkerRuntime();
  },
  onExit: () => {
    clipWarm = false;
    clipLoad.abandon();
  },
  requestError: (message) =>
    message.permanent ? new PermanentImageError(message.error) : new Error(message.error),
});

/**
 * Sends one request. A timeout means the worker is wedged on a forward pass;
 * the Python side holds its CLIP lock during the pass, so a hung analyzeImage
 * would starve search, and the client kills the process.
 */
const send = async (payload: Record<string, unknown>): Promise<WorkerSuccess> => {
  const loadsClip =
    payload.operation === "embedText" ||
    (payload.operation === "analyzeImage" && Boolean(payload.embed));
  if (!loadsClip) {
    return analysisWorker.request<WorkerSuccess>(payload, { timeoutMs: REQUEST_TIMEOUT_MS });
  }
  clipRequestsInFlight++;
  if (!clipWarm) clipLoad.start();
  try {
    const result = await analysisWorker.request<WorkerSuccess>(payload, {
      timeoutMs: REQUEST_TIMEOUT_MS,
    });
    if (result.embedding && !clipWarm) {
      clipWarm = true;
      clipLoad.finish();
    }
    return result;
  } finally {
    clipRequestsInFlight--;
  }
};

// Where face detection last ran. The worker falls back to CPU per call when
// the GPU is full (face_runtime.py), which keeps answers coming but runs ~10x
// slower, so the status view says so instead of only looking slow.
const faceDevice = { lastFallbackAt: 0, lastOnGpuAt: 0 };
/** A fallback this old with no face call since says nothing about now. */
const FACE_DEVICE_STALE_MS = 5 * 60_000;

const noteFaceDevice = (onCpuFallback: boolean, at = Date.now()) => {
  if (onCpuFallback) faceDevice.lastFallbackAt = at;
  else faceDevice.lastOnGpuAt = at;
};

/**
 * True when the face model is configured for the GPU, its latest call ran on
 * CPU, and that was recent. CPU-only configurations never report it.
 */
export const isFaceModelOnCpuFallback = (now = Date.now()): boolean =>
  faceDevice.lastFallbackAt > faceDevice.lastOnGpuAt &&
  now - faceDevice.lastFallbackAt < FACE_DEVICE_STALE_MS;

/**
 * Decode an image once and run the requested model(s). The caller asks only for
 * the parts a file is still missing, so completed work is never recomputed.
 */
export const analyzeImage = async (
  imagePath: string,
  { faces, embed, foreground = false }: AnalyzeImageOptions,
): Promise<ImageAnalysisResult> => {
  const dispatch = () => send({ operation: "analyzeImage", imagePath, faces, embed });

  let raw;
  if (foreground) {
    // Holds the worker awake for the call and pauses background passes on it.
    raw = await withForegroundWorker(COMPUTE_WORKER_IDS.image, dispatch);
  } else {
    // Yield to any in-flight foreground work: it shares this process and its
    // model lock, so dispatching background passes first would starve it.
    await awaitForegroundIdle(COMPUTE_WORKER_IDS.image);
    raw = await dispatch();
  }

  const result: ImageAnalysisResult = {};
  if (raw.faces) {
    result.faces = raw.faces.map(asDetectedFace);
    noteFaceDevice(raw.facesOnCpuFallback === true);
  }
  if (raw.embedding) result.embedding = new Float32Array(raw.embedding);
  if (raw.facesError) result.facesError = raw.facesError;
  if (raw.embeddingError) result.embeddingError = raw.embeddingError;
  return result;
};

export type FaceAttributeRequest = {
  id: number;
  box: { x: number; y: number; width: number; height: number };
};

/**
 * Score already-stored faces for the "photo ready" attributes.
 *
 * The backfill counterpart to `analyzeImage`: it decodes the image and runs the
 * landmark models over the supplied boxes rather than re-detecting, so existing
 * face rows — and the cluster assignments hanging off them — are left alone.
 * Faces the worker did not answer for are omitted from the result; the caller
 * decides what to do with them.
 */
export const analyzeFaceAttributes = async (
  imagePath: string,
  faces: FaceAttributeRequest[],
): Promise<Map<number, FaceAttributes>> => {
  if (faces.length === 0) return new Map();
  await awaitForegroundIdle(COMPUTE_WORKER_IDS.image);
  const raw = await send({
    operation: "faceAttributes",
    imagePath,
    faces,
  });

  const byId = new Map<number, FaceAttributes>();
  for (const entry of raw.attributes ?? []) {
    if (typeof entry?.id !== "number") continue;
    byId.set(entry.id, parseFaceAttributes(entry));
  }
  return byId;
};

/** Whether a text search against CLIP will be fast right now. */
export const getImageSearchModelState = (): SearchModelState => {
  if (analysisWorker.isRunning() && clipWarm) return "ready";
  if (analysisWorker.isStarting() || clipRequestsInFlight > 0) return "loading";
  return "cold";
};

/** Feedback #162: how long the image search model's current load has run. */
export const getImageSearchModelLoad = (): ModelLoadProgress =>
  clipLoad.progress();

export const embedText = (text: string): Promise<Float32Array> =>
  // Pin the worker awake for the duration: this is the foreground search path,
  // and the same process may currently be SIGSTOP'd for background work.
  withForegroundWorker(COMPUTE_WORKER_IDS.image, async () => {
    const raw = await send({ operation: "embedText", text });
    if (!raw.embedding) throw new Error("Image analysis worker returned no embedding");
    return new Float32Array(raw.embedding);
  });
