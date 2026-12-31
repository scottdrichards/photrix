import type { SearchInterpretation, SearchModelWarmup } from "@photrix/filter-contract";
import { fetchJsonOrThrow } from "./http";
import { logFailure } from "../logFailure";

/**
 * Client-side deadline for the interpretation.
 *
 * The search bar waits for this answer before it changes the filter (feedback
 * #196), so a slow model is a slow search. A warm llama3.2:3b on a GPU answers
 * in about a second, but one that has to load first takes about 6 s. The server
 * waits up to 8 s for the load (PHOTRIX_NL_SEARCH_LOAD_WAIT_MS) and then gives
 * the model 3 s (PHOTRIX_NL_SEARCH_TIMEOUT_MS). This sits just above the two,
 * so a slow model normally comes back as the server's own answer rather than
 * being cut off here. Meanwhile the search bar offers to search as typed.
 */
export const INTERPRET_TIMEOUT_MS = 12_000;

/**
 * After the model failed to answer, how long new searches skip waiting for it.
 * Each of those searches still asks in the background, so the first answer
 * that does come back ends the skipping early.
 */
export const INTERPRET_COOLDOWN_MS = 60_000;

/**
 * Why there are no filters, as the client sees it: the server's own reasons
 * plus `timeout` (no answer before INTERPRET_TIMEOUT_MS), `network` (the
 * request failed) and `skipped` (the model failed recently, so this search did
 * not wait for it).
 */
export type InterpretFailureReason =
  | Extract<SearchInterpretation, { interpreted: false }>["reason"]
  | "timeout"
  | "network"
  | "skipped";

export type InterpretResult =
  | Extract<SearchInterpretation, { interpreted: true }>
  | { interpreted: false; reason: InterpretFailureReason };

/** Reasons that say the model is down or too slow, rather than "no filters here". */
const TRANSIENT: ReadonlySet<InterpretFailureReason> = new Set([
  "unavailable",
  "error",
  "timeout",
  "network",
  "not-on-gpu",
  "loading",
]);

export const isInterpretFailure = (reason: InterpretFailureReason): boolean =>
  TRANSIENT.has(reason) || reason === "skipped";

// Identical queries must not re-hit the model — the search bar re-submits the
// same text constantly (re-focus, Enter twice, back button). Keyed on the exact
// trimmed query; the server caches per UTC day on top of this.
const cache = new Map<string, Promise<InterpretResult>>();
const CACHE_MAX_ENTRIES = 50;

let failedAt: number | null = null;

/**
 * When the next warm-up may be sent. A cold model takes seconds to load, so the
 * search box asks the server to load it as soon as it is used.
 */
let nextWarmAt = 0;

/**
 * At most one warm-up this often. A "ready" answer is not trusted for longer
 * either: captioning one photo is enough to push the search model out of GPU
 * memory, and asking about a model that is loaded costs the server next to
 * nothing.
 */
export const WARM_RETRY_MS = 30_000;

/** Test seam: forget cached answers, any recent failure and the warm-up. */
export const resetInterpretState = (): void => {
  cache.clear();
  failedAt = null;
  nextWarmAt = 0;
};

const nextWarmAfter = (answer: SearchModelWarmup, now: number): number => {
  switch (answer.state) {
    case "disabled":
      return Number.POSITIVE_INFINITY;
    case "not-on-gpu":
      return Math.max(answer.retryAt ?? 0, now + WARM_RETRY_MS);
    case "ready":
    case "loading":
    case "unavailable":
      return now + WARM_RETRY_MS;
  }
};

/**
 * Ask the server to load the AI filter model ahead of a search. Fire and
 * forget: the server answers at once and loads in the background, and nothing
 * waits on this. At most one request per WARM_RETRY_MS.
 */
export const warmSearchModel = (): void => {
  const now = Date.now();
  if (now < nextWarmAt) return;
  nextWarmAt = now + WARM_RETRY_MS;
  fetchJsonOrThrow<SearchModelWarmup>("/api/search/warm", "warm search model", {
    method: "POST",
  })
    .then((answer) => {
      nextWarmAt = nextWarmAfter(answer, Date.now());
    })
    .catch(logFailure("search-warm-failed", "could not warm the search model"));
};

const requestInterpretation = (trimmed: string): Promise<InterpretResult> => {
  const cached = cache.get(trimmed);
  if (cached) return cached;

  const pending = (async (): Promise<InterpretResult> => {
    try {
      const result = await fetchJsonOrThrow<SearchInterpretation>(
        "/api/search/interpret",
        "interpret search query",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ q: trimmed }),
          signal: AbortSignal.timeout(INTERPRET_TIMEOUT_MS),
        },
      );
      if (result.interpreted || !TRANSIENT.has(result.reason)) failedAt = null;
      else {
        // A model that is loading has not failed and will be ready in seconds,
        // so the next search should wait for it, not skip it.
        failedAt = result.reason === "loading" ? null : Date.now();
        cache.delete(trimmed);
      }
      return result;
    } catch (error) {
      // A failed request is transient: forget it so the next submit of the
      // same query tries again, unlike a stable "no interpretation" answer.
      cache.delete(trimmed);
      failedAt = Date.now();
      const timedOut = error instanceof DOMException && error.name === "TimeoutError";
      return { interpreted: false, reason: timedOut ? "timeout" : "network" };
    }
  })();

  cache.set(trimmed, pending);
  if (cache.size > CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next();
    if (!oldest.done) cache.delete(oldest.value);
  }
  return pending;
};

/**
 * Ask the server to translate a natural-language query into structured filters.
 *
 * Never rejects: every failure (offline, 4xx/5xx, timeout, no local model) turns
 * into `interpreted: false`, because the caller's fallback is to search the
 * typed text as plain text. Answers within INTERPRET_TIMEOUT_MS at most, and at
 * once with `skipped` while the model has failed in the last
 * INTERPRET_COOLDOWN_MS (an answer already cached is still used).
 */
export const interpretSearchQuery = async (query: string): Promise<InterpretResult> => {
  const trimmed = query.trim();
  if (!trimmed) return { interpreted: false, reason: "empty-query" };

  const cached = cache.get(trimmed);
  if (cached) return cached;

  if (failedAt !== null && Date.now() - failedAt < INTERPRET_COOLDOWN_MS) {
    // Probe in the background: if the model is back, the next search uses it.
    void requestInterpretation(trimmed);
    return { interpreted: false, reason: "skipped" };
  }
  return requestInterpretation(trimmed);
};
