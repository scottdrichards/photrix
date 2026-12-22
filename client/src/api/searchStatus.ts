import { fetchJsonOrThrow } from "./http";
import type { SearchSubSource } from "@photrix/filter-contract";
import type { SearchSource } from "./api.type";

/**
 * How ready the model behind a search source is:
 * - "ready": loaded; that source answers in milliseconds.
 * - "loading": being loaded right now.
 * - "cold": not loaded; the next search has to load it first.
 * - "unavailable": turned off on this server.
 */
export type SearchModelState = "ready" | "loading" | "cold" | "unavailable";

/**
 * What happened to one individual search (CLIP, captions, paths, …) in a
 * completed search. `count` is how many hits it contributed.
 */
export type SearchPartOutcome =
  | { status: "ok"; ms?: number; count?: number }
  | { status: "skipped" }
  | { status: "failed"; reason: "loading" | "timeout" | "error"; ms?: number };

/**
 * What happened to one kind of matching in a completed search: `failed` when
 * any of its searches was left out, `count` the distinct files it found, and
 * `parts` each search's own outcome (absent from servers that predate them).
 */
export type SearchSourceOutcome =
  | {
      status: "ok";
      ms?: number;
      count?: number;
      parts?: Partial<Record<SearchSubSource, SearchPartOutcome>>;
    }
  | { status: "skipped" }
  | {
      status: "failed";
      reason: "loading" | "timeout" | "error";
      ms?: number;
      count?: number;
      parts?: Partial<Record<SearchSubSource, SearchPartOutcome>>;
    };

export type SearchSourceStatus = Partial<Record<SearchSource, SearchSourceOutcome>>;

/**
 * Thrown for a search that came back with nothing because every model-backed
 * source failed (HTTP 503). Carries the per-source outcome so the UI can say
 * *why* rather than just "failed".
 */
export class SearchUnavailableError extends Error {
  readonly sourceStatus: SearchSourceStatus;
  constructor(sourceStatus: SearchSourceStatus) {
    super("Search models unavailable");
    this.name = "SearchUnavailableError";
    this.sourceStatus = sourceStatus;
  }
}

/** How long a model's current load has run, and how long the last one took. */
export type SearchModelLoad = { loadingForMs?: number; lastLoadMs?: number };

export type SearchStatusDetail = {
  sources: Record<SearchSource, SearchModelState>;
  /** Each individual search's readiness; absent from older servers. */
  parts: Partial<Record<SearchSubSource, SearchModelState>>;
  /** Per model-backed search (image, audio); absent from older servers. */
  loads: Partial<Record<SearchSubSource, SearchModelLoad>>;
};

/** Readiness plus load timing, for showing a load's progress (feedback #162). */
export const fetchSearchStatusDetail = async (
  signal?: AbortSignal,
): Promise<SearchStatusDetail> => {
  const payload = await fetchJsonOrThrow<{
    sources: Record<SearchSource, SearchModelState>;
    parts?: Partial<Record<SearchSubSource, SearchModelState>>;
    loads?: Partial<Record<SearchSubSource, SearchModelLoad>>;
  }>("/api/search/status", "fetch search status", { signal });
  return {
    sources: payload.sources,
    parts: payload.parts ?? {},
    loads: payload.loads ?? {},
  };
};

/** Current readiness of each search source's model. Cheap; safe to poll. */
export const fetchSearchStatus = async (
  signal?: AbortSignal,
): Promise<Record<SearchSource, SearchModelState>> => {
  const payload = await fetchJsonOrThrow<{
    sources: Record<SearchSource, SearchModelState>;
  }>("/api/search/status", "fetch search status", { signal });
  return payload.sources;
};
