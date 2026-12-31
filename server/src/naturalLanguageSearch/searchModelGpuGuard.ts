import { config } from "../config/config.ts";
import { getLogger } from "../observability/logger.ts";
import { getOllamaUrl } from "../shareDescription/ollamaGenerate.ts";

const log = getLogger("searchModelGpuGuard");

/**
 * Keeps the search-filter model off the CPU.
 *
 * Ollama has no "GPU or nothing" setting: when the model doesn't fit in free
 * VRAM it quietly loads part or all of it on the CPU, where the 3 s search
 * deadline can never be met (over 40 s measured). Forcing layers onto the GPU
 * with `num_gpu` skips Ollama's own fit check and can run the card out of
 * memory, so the check happens here instead: load the model, ask `/api/ps`
 * where it went, and refuse (and unload it) unless all of it is in VRAM.
 */

export type GpuCheck =
  | { ok: true; expiresAt: number }
  | { ok: false; reason: "not-on-gpu" | "loading" | "unavailable"; retryAt?: number };

type PsModel = {
  name?: string;
  model?: string;
  size?: number;
  size_vram?: number;
  expires_at?: string;
};

/** Reading `/api/ps` is a local lookup; anything slower means Ollama is in trouble. */
const PS_TIMEOUT_MS = 750;
/** A cold load from disk has been measured at ~44 s; past this, give up on it. */
const WARM_TIMEOUT_MS = 120_000;
/** Unloading answers at once; it only has to be sent. */
const UNLOAD_TIMEOUT_MS = 5_000;
/**
 * After the model landed on the CPU, how long to stop trying. Loading it again
 * straight away would land it in the same place (VRAM is still short) and
 * churn a 2 GB load on every keystroke.
 */
const NOT_ON_GPU_BACKOFF_MS = 5 * 60_000;
/** When `/api/ps` gives no usable expiry, trust a good check for this long. */
const FALLBACK_TRUST_MS = 60_000;

type State = {
  /** Found off the GPU; do not load it again before this time. */
  offGpuUntil?: number;
  warming?: Promise<GpuCheck>;
};

const states = new Map<string, State>();
const stateFor = (model: string): State => {
  let state = states.get(model);
  if (!state) {
    state = {};
    states.set(model, state);
  }
  return state;
};

/** Test seam: forget every back-off and in-flight warm-up. */
export const resetGpuGuard = (): void => states.clear();

/** `llama3.2` is listed by `/api/ps` as `llama3.2:latest`. */
const withTag = (name: string) => (name.includes(":") ? name : `${name}:latest`);

type Deps = { fetch?: typeof fetch; now?: () => number };

const listLoaded = async (url: string, fetchFn: typeof fetch): Promise<PsModel[]> => {
  const res = await fetchFn(`${url}/api/ps`, { signal: AbortSignal.timeout(PS_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`/api/ps answered ${res.status}`);
  const body = (await res.json()) as { models?: unknown };
  if (!Array.isArray(body.models)) throw new Error("/api/ps answer has no models list");
  return body.models as PsModel[];
};

const findModel = (loaded: PsModel[], model: string) =>
  loaded.find((entry) => withTag(entry.name ?? entry.model ?? "") === withTag(model));

const unload = async (url: string, model: string, fetchFn: typeof fetch) => {
  try {
    const res = await fetchFn(`${url}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, keep_alive: 0 }),
      signal: AbortSignal.timeout(UNLOAD_TIMEOUT_MS),
    });
    if (!res.ok) log.warn({ status: res.status, model }, "could not unload the search model");
  } catch (error) {
    log.warn({ err: error, model }, "could not unload the search model");
  }
};

/** Decide from a `/api/ps` entry, and unload a model that is not all in VRAM. */
const judge = async (
  url: string,
  model: string,
  entry: PsModel,
  { fetchFn, now }: { fetchFn: typeof fetch; now: number },
): Promise<GpuCheck> => {
  const state = stateFor(model);
  const size = entry.size ?? 0;
  const sizeVram = entry.size_vram ?? 0;
  if (size > 0 && sizeVram === size) {
    const expires = entry.expires_at ? Date.parse(entry.expires_at) : Number.NaN;
    const expiresAt = Number.isFinite(expires) && expires > now ? expires : now + FALLBACK_TRUST_MS;
    state.offGpuUntil = undefined;
    return { ok: true, expiresAt };
  }
  state.offGpuUntil = now + NOT_ON_GPU_BACKOFF_MS;
  log.warn({ model, size, sizeVram }, "search model is not fully on the GPU; unloading it");
  await unload(url, model, fetchFn);
  return { ok: false, reason: "not-on-gpu", retryAt: state.offGpuUntil };
};

/**
 * Only a refusal is remembered. "It is on the GPU" is not: Ollama drops the
 * model whenever another one needs the room (with OLLAMA_MAX_LOADED_MODELS=1, a
 * single photo caption does it), long before the `expires_at` it reported.
 */
const backingOff = (state: State | undefined, now: number): GpuCheck | null =>
  state?.offGpuUntil !== undefined && now < state.offGpuUntil
    ? { ok: false, reason: "not-on-gpu", retryAt: state.offGpuUntil }
    : null;

/**
 * Load the search model and keep it loaded, then check it is all in VRAM.
 *
 * Takes as long as a load does (about 5 s from the page cache, tens of seconds
 * from disk), so a search must bound its wait on it. Concurrent calls share one
 * load.
 */
export const warmSearchModel = (deps: Deps = {}): Promise<GpuCheck> => {
  const url = getOllamaUrl();
  if (!url) return Promise.resolve({ ok: false, reason: "unavailable" });
  const now = deps.now ?? Date.now;
  const fetchFn = deps.fetch ?? fetch;
  const { model, keepAlive } = config().ollama;
  const state = stateFor(model);
  const refused = backingOff(state, now());
  if (refused) return Promise.resolve(refused);
  if (state.warming) return state.warming;

  const warming = (async (): Promise<GpuCheck> => {
    try {
      // An empty prompt only loads the model (and resets its keep-alive).
      const res = await fetchFn(`${url}/api/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model, prompt: "", keep_alive: keepAlive }),
        signal: AbortSignal.timeout(WARM_TIMEOUT_MS),
      });
      if (!res.ok) {
        log.warn({ status: res.status, model }, "search model warm-up failed");
        return { ok: false, reason: "unavailable" };
      }
      const entry = findModel(await listLoaded(url, fetchFn), model);
      if (!entry) {
        log.warn({ model }, "search model not listed as loaded after warm-up");
        return { ok: false, reason: "unavailable" };
      }
      return await judge(url, model, entry, { fetchFn, now: now() });
    } catch (error) {
      log.warn({ err: error, model }, "search model warm-up failed");
      return { ok: false, reason: "unavailable" };
    } finally {
      state.warming = undefined;
    }
  })();
  state.warming = warming;
  return warming;
};

/** The load's outcome, or `loading` if it takes longer than `waitMs`. */
const waitForLoad = async (load: Promise<GpuCheck>, waitMs: number): Promise<GpuCheck> => {
  const loading: GpuCheck = { ok: false, reason: "loading" };
  if (waitMs <= 0) return loading;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const giveUp = new Promise<GpuCheck>((resolve) => {
    timer = setTimeout(() => resolve(loading), waitMs);
  });
  try {
    return await Promise.race([load, giveUp]);
  } finally {
    clearTimeout(timer);
  }
};

/**
 * Whether a search may send its prompt to the model now. Costs one `/api/ps`
 * read. A model that is not loaded starts loading, and the caller waits for it
 * up to `loadWaitMs` (default: not at all). The load outlives the wait, so the
 * next search finds the model ready.
 */
export const checkSearchModelOnGpu = async ({
  loadWaitMs = 0,
  ...deps
}: Deps & { loadWaitMs?: number } = {}): Promise<GpuCheck> => {
  const url = getOllamaUrl();
  if (!url) return { ok: false, reason: "unavailable" };
  const now = deps.now ?? Date.now;
  const fetchFn = deps.fetch ?? fetch;
  const { model } = config().ollama;
  const state = states.get(model);
  const refused = backingOff(state, now());
  if (refused) return refused;
  if (state?.warming) return waitForLoad(state.warming, loadWaitMs);

  let loaded: PsModel[];
  try {
    loaded = await listLoaded(url, fetchFn);
  } catch (error) {
    log.warn({ err: error, model }, "could not tell where the search model is loaded");
    return { ok: false, reason: "unavailable" };
  }
  const entry = findModel(loaded, model);
  if (!entry) return waitForLoad(warmSearchModel(deps), loadWaitMs);
  return judge(url, model, entry, { fetchFn, now: now() });
};
