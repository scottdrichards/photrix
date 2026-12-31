import type http from "node:http";
import type { SearchInterpretation, SearchModelWarmup } from "@photrix/filter-contract";
import type { IndexDatabase } from "../indexDatabase/indexDatabase.ts";
import { interpretSearchQuery } from "../naturalLanguageSearch/interpretSearchQuery.ts";
import { loadSearchVocabulary } from "../naturalLanguageSearch/searchVocabulary.ts";
import {
  checkSearchModelOnGpu,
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

/** Test seam. */
export const clearSearchInterpretationCache = () => cache.clear();

/** Why a search got no filters. Never the query: search history is private. */
const logNotInterpreted = (reason: string, startedAt: number) =>
  log.info({ reason, ms: Date.now() - startedAt }, "query not interpreted");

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
    // A model that was evicted (any other Ollama model does that) is loaded
    // again and waited for: that is the usual state after looking at a photo.
    const { naturalLanguageTimeoutMs, modelLoadWaitMs } = config().search;
    const [vocabulary, gpu] = await Promise.all([
      loadSearchVocabulary(database, now),
      checkSearchModelOnGpu({ loadWaitMs: modelLoadWaitMs }),
    ]);
    if (!gpu.ok) {
      logNotInterpreted(gpu.reason, now);
      writeJson(res, 200, { interpreted: false, reason: gpu.reason });
      return;
    }
    interpretation = await interpretSearchQuery({
      query,
      vocabulary,
      now,
      timeoutMs: naturalLanguageTimeoutMs,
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
  }
  if (!interpretation.interpreted) logNotInterpreted(interpretation.reason, now);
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
 * searches. Answers after one `/api/ps` read with where the model stands; the
 * load itself runs in the background, and a search that arrives during it
 * waits for the rest of it.
 * The warm-up goes through the same GPU check as a search and unloads a model
 * that landed on the CPU.
 */
export const searchWarmRequestHandler = async (res: http.ServerResponse): Promise<void> => {
  if (!getOllamaUrl()) {
    writeJson(res, 200, { state: "disabled" } satisfies SearchModelWarmup);
    return;
  }
  writeJson(res, 200, toWarmup(await checkSearchModelOnGpu()));
};
