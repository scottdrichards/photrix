import type http from "node:http";
import type { SearchInterpretation, SearchModelWarmup } from "@photrix/filter-contract";
import type { IndexDatabase } from "../indexDatabase/indexDatabase.ts";
import { interpretSearchQuery } from "../naturalLanguageSearch/interpretSearchQuery.ts";
import { loadSearchVocabulary } from "../naturalLanguageSearch/searchVocabulary.ts";
import {
  checkSearchModelOnGpu,
  forgetGpuCheck,
  peekGpuCheck,
  warmSearchModel,
  type GpuCheck,
} from "../naturalLanguageSearch/searchModelGpuGuard.ts";
import { config } from "../config/config.ts";
import { getOllamaUrl } from "../shareDescription/ollamaGenerate.ts";
import { getLogger } from "../observability/logger.ts";
import { writeJson } from "../common/writeJson.ts";
import { readJsonRequest } from "../common/readBody.ts";

const log = getLogger("searchInterpretHandler");

const MAX_BODY_BYTES = 4 * 1024;

// Identical queries are common — a re-submit, a shared link, the same phrase
// typed again after browsing — and each miss costs an LLM round-trip. The key
// includes the UTC day because relative intents ("last summer") resolve against
// request time, so an entry must not outlive the day it was resolved on.
const CACHE_TTL_MS = 30 * 60 * 1000;
const CACHE_MAX_ENTRIES = 200;
const cache = new Map<string, { value: SearchInterpretation; at: number }>();
const TRANSIENT_REASONS: ReadonlySet<string> = new Set([
  "unavailable",
  "error",
  "not-on-gpu",
  "loading",
]);

/** The model step never gets less than this, however long the GPU check took. */
const MIN_MODEL_BUDGET_MS = 500;

/** Test seam. */
export const clearSearchInterpretationCache = () => cache.clear();

const cacheKey = (query: string, now: number) =>
  `${new Date(now).toISOString().slice(0, 10)}|${query.trim().toLowerCase()}`;

/**
 * POST /api/search/interpret — turn a natural-language query into structured
 * filters.
 *
 * Always answers 200 with a `SearchInterpretation`: `interpreted: false` covers
 * every degraded path (no Ollama configured, model down or slow, unusable
 * answer), because the client's fallback for all of them is the same — run the
 * query as the plain semantic search it already started.
 */
export const searchInterpretRequestHandler = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  { database }: { database: IndexDatabase },
): Promise<void> => {
  const body = await readJsonRequest<{ q?: unknown }>(req, res, { maxBytes: MAX_BODY_BYTES });
  if (!body) return;

  const query = typeof body.q === "string" ? body.q.trim() : "";
  if (!query) {
    writeJson(res, 200, { interpreted: false, reason: "empty-query" });
    return;
  }

  // No local model configured: answer immediately rather than making every
  // search wait out a connection attempt to nothing.
  if (!getOllamaUrl()) {
    writeJson(res, 200, { interpreted: false, reason: "disabled" });
    return;
  }

  const now = Date.now();
  const key = cacheKey(query, now);
  const hit = cache.get(key);
  if (hit && now - hit.at < CACHE_TTL_MS) {
    writeJson(res, 200, hit.value);
    return;
  }

  let interpretation: SearchInterpretation;
  try {
    // The prompt is only sent to a model that sits wholly in VRAM: on the CPU
    // it cannot answer inside the deadline and only slows everything else.
    const [vocabulary, gpu] = await Promise.all([
      loadSearchVocabulary(database, now),
      checkSearchModelOnGpu(),
    ]);
    if (!gpu.ok) {
      writeJson(res, 200, { interpreted: false, reason: gpu.reason });
      return;
    }
    const budget = config().search.naturalLanguageTimeoutMs - (Date.now() - now);
    interpretation = await interpretSearchQuery({
      query,
      vocabulary,
      now,
      timeoutMs: Math.max(budget, MIN_MODEL_BUDGET_MS),
    });
  } catch (error) {
    // Never surface an error status: the client would treat it as a broken
    // search rather than as "no interpretation available".
    log.warn({ err: error }, "interpretation failed");
    writeJson(res, 200, { interpreted: false, reason: "error" });
    return;
  }

  // A model that was down or too slow may answer the next time: caching that
  // would pin the query to "searched as typed" for half an hour.
  if (interpretation.interpreted || !TRANSIENT_REASONS.has(interpretation.reason)) {
    cache.set(key, { value: interpretation, at: now });
  } else {
    // It may have been evicted and reloaded elsewhere: check before the next one.
    forgetGpuCheck();
  }
  if (cache.size > CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next();
    if (!oldest.done) cache.delete(oldest.value);
  }

  writeJson(res, 200, interpretation);
};

const toWarmup = (check: GpuCheck): SearchModelWarmup => {
  if (check.ok) return { state: "ready", expiresAt: check.expiresAt };
  if (check.reason === "not-on-gpu") return { state: "not-on-gpu", retryAt: check.retryAt };
  return { state: check.reason };
};

/**
 * POST /api/search/warm — load the search-filter model before the user
 * searches. Answers at once with where the model stands; the load itself (tens
 * of seconds when cold) runs in the background, so a search never waits on it.
 * The warm-up goes through the same GPU check as a search and unloads a model
 * that landed on the CPU.
 */
export const searchWarmRequestHandler = (res: http.ServerResponse): void => {
  if (!getOllamaUrl()) {
    writeJson(res, 200, { state: "disabled" } satisfies SearchModelWarmup);
    return;
  }
  const known = peekGpuCheck();
  if (!known) void warmSearchModel();
  writeJson(res, 200, toWarmup(known ?? { ok: false, reason: "loading" }));
};
