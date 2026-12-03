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
  /** Fully in VRAM until this time (the model's own `expires_at`). */
  onGpuUntil?: number;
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

/** Test seam: forget every cached check and in-flight warm-up. */
export const resetGpuGuard = (): void => states.clear();

/**
 * A query against the model failed (timed out, errored). It may have been
 * evicted and reloaded somewhere else since the last check, so check again.
 */
export const forgetGpuCheck = (model = config().ollama.model): void => {
  const state = states.get(model);
  if (state) state.onGpuUntil = undefined;
};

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
    state.onGpuUntil = expiresAt;
    state.offGpuUntil = undefined;
    return { ok: true, expiresAt };
  }
  state.onGpuUntil = undefined;
  state.offGpuUntil = now + NOT_ON_GPU_BACKOFF_MS;
  log.warn({ model, size, sizeVram }, "search model is not fully on the GPU; unloading it");
  await unload(url, model, fetchFn);
  return { ok: false, reason: "not-on-gpu", retryAt: state.offGpuUntil };
};

const cached = (state: State | undefined, now: number): GpuCheck | null => {
  if (state?.onGpuUntil !== undefined && now < state.onGpuUntil) {
    return { ok: true, expiresAt: state.onGpuUntil };
  }
  if (state?.offGpuUntil !== undefined && now < state.offGpuUntil) {
    return { ok: false, reason: "not-on-gpu", retryAt: state.offGpuUntil };
  }
  return null;
};

/**
 * Load the search model and keep it loaded, then check it is all in VRAM.
 *
 * Takes as long as a load does (tens of seconds cold), so nothing a user is
 * waiting on may await it. Concurrent calls share one load.
 */
export const warmSearchModel = (deps: Deps = {}): Promise<GpuCheck> => {
  const url = getOllamaUrl();
  if (!url) return Promise.resolve({ ok: false, reason: "unavailable" });
  const now = deps.now ?? Date.now;
  const fetchFn = deps.fetch ?? fetch;
  const { model, keepAlive } = config().ollama;
  const state = stateFor(model);
  const known = cached(state, now());
  if (known) return Promise.resolve(known);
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

/**
 * Whether a search may send its prompt to the model now. Fast by design: a
 * cached answer costs nothing, otherwise one `/api/ps` read. A model that is not
 * loaded is never loaded inside a search (a cold load takes ~44 s); a warm-up
 * starts in the background and this search goes ahead without the model.
 */
export const checkSearchModelOnGpu = async (deps: Deps = {}): Promise<GpuCheck> => {
  const url = getOllamaUrl();
  if (!url) return { ok: false, reason: "unavailable" };
  const now = deps.now ?? Date.now;
  const fetchFn = deps.fetch ?? fetch;
  const { model } = config().ollama;
  const state = states.get(model);
  const known = cached(state, now());
  if (known) return known;
  if (state?.warming) return { ok: false, reason: "loading" };

  let loaded: PsModel[];
  try {
    loaded = await listLoaded(url, fetchFn);
  } catch (error) {
    log.warn({ err: error, model }, "could not tell where the search model is loaded");
    return { ok: false, reason: "unavailable" };
  }
  const entry = findModel(loaded, model);
  if (!entry) {
    void warmSearchModel(deps);
    return { ok: false, reason: "loading" };
  }
  return judge(url, model, entry, { fetchFn, now: now() });
};

/** Where the model stands, without touching Ollama: for the warm-up endpoint. */
export const peekGpuCheck = (now = Date.now()): GpuCheck | null => {
  const state = states.get(config().ollama.model);
  if (state?.warming) return { ok: false, reason: "loading" };
  return cached(state, now);
};
