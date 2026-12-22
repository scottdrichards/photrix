import { getLogger } from "../observability/logger.ts";
import { createModelLoadTimer, type ModelLoadProgress } from "../common/modelLoadTimer.ts";
import { createPythonWorkerClient } from "../python/pythonWorkerClient.ts";
import {
  COMPUTE_WORKER_IDS,
  withForegroundWorker,
  awaitForegroundIdle,
} from "../taskOrchestrator/computeWorkers.ts";
import type { SearchModelState } from "../imageAnalysis/imageAnalysisWorker.ts";
import { config } from "../config/config.ts";

const REQUEST_TIMEOUT_MS = 10 * 60 * 1_000;

// Feedback #162: CLAP loads its weights before reporting "ready" (unlike the
// image worker), so spawn-to-ready is the load, and a ready process is a warm model.
const clapLoad = createModelLoadTimer();

// The orchestrator may freeze this worker during user requests. embedText
// (search) goes through withForegroundWorker, so a query is never blocked by a
// background suspension of this shared process.
const clap = createPythonWorkerClient({
  workerId: COMPUTE_WORKER_IDS.clap,
  name: "CLAP worker",
  log: getLogger("clapWorker"),
  script: "clap_worker.py",
  readyTimeoutMs: () => config().python.clapReadyTimeoutMs,
  beforeStart: () => {
    // Emergency kill switch (see main.ts), checked at spawn so a search's
    // foreground call is blocked too: no CLAP process ever starts.
    if (config().python.audioDisabled) {
      throw new Error("CLAP worker disabled via PHOTRIX_DISABLE_AUDIO=1");
    }
    clapLoad.start();
  },
  onReady: () => {
    clapLoad.finish();
  },
  onExit: () => clapLoad.abandon(),
});

const embed = async (payload: Record<string, unknown>): Promise<Float32Array> => {
  try {
    await clap.ensureReady();
  } catch (error) {
    clapLoad.abandon();
    throw error;
  }
  const { embedding } = await clap.request<{ embedding: number[] }>(payload, {
    timeoutMs: REQUEST_TIMEOUT_MS,
  });
  return new Float32Array(embedding);
};

export const embedAudioWithClap = async (videoPath: string): Promise<Float32Array> => {
  // Yield to any in-flight foreground search embedding: it shares this process
  // and its model lock, so dispatching background passes first would starve it.
  await awaitForegroundIdle(COMPUTE_WORKER_IDS.clap);
  return embed({ operation: "embedAudio", videoPath });
};

export const embedTextWithClap = (text: string): Promise<Float32Array> =>
  withForegroundWorker(COMPUTE_WORKER_IDS.clap, () =>
    embed({ operation: "embedText", text }),
  );

/** Whether a text search against CLAP will be fast right now. */
export const getAudioSearchModelState = (): SearchModelState => {
  if (config().python.audioDisabled) return "unavailable";
  if (clap.isReady()) return "ready";
  if (clap.isStarting()) return "loading";
  return "cold";
};

/** Feedback #162: how long the audio search model's current load has run. */
export const getAudioSearchModelLoad = (): ModelLoadProgress => clapLoad.progress();
