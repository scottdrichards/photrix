import {
  SEARCH_SUB_SOURCES,
  type SearchSource,
  type SearchSubSource,
  type SortOption,
} from "@photrix/filter-contract";

/** One hit from one search, best first within that search. */
export type SearchResult = {
  folder: string;
  fileName: string;
  mimeType: string | null;
  similarity: number;
  [key: string]: unknown;
};

// Rankings are fused by reciprocal rank rather than raw score. The
// sources score on incomparable scales — CLIP image cosine ~0.1-0.3, CLAP
// cosine ~0.2-0.5, transcript a flat 0.6 — so merging by magnitude let the
// highest-scaled source (transcript) crowd genuine image matches out of the
// top-N entirely. Reciprocal Rank Fusion scores each hit by its position
// within its own already-sorted source (1/(k+rank)), so a top image hit
// competes fairly with a top transcript hit and a file surfaced by several
// sources is boosted. The fused value replaces `similarity` in the response;
// the client orders by it but never displays the raw number.
// `sources` records which modalities matched each file so the client can badge
// a result with where it came from (image content, audio content, transcript).
// A file surfaced by several sources keeps all of them, in fusion order.
export type FusedResult = SearchResult & {
  sources: Set<SearchSource>;
  matchedBy: Set<SearchSubSource>;
};

const RRF_K = 60;

/**
 * Fuses each search's ranking into one, keyed by file. Each individual search
 * is its own ranking, so a file found by several of them (its caption *and* its
 * folder name) outranks one found by a single search.
 */
export const fuseRankings = (
  rankings: Array<[results: SearchResult[], part: SearchSubSource]>,
): Map<string, FusedResult> => {
  const fused = new Map<string, FusedResult>();
  for (const [results, part] of rankings) {
    const source: SearchSource = SEARCH_SUB_SOURCES.semantic.includes(part)
      ? "semantic"
      : "text";
    results.forEach((result, index) => {
      const key = `${result.folder}${result.fileName}`;
      const contribution = 1 / (RRF_K + index + 1);
      const existing = fused.get(key);
      if (existing) {
        existing.similarity += contribution;
        existing.sources.add(source);
        existing.matchedBy.add(part);
      } else {
        fused.set(key, {
          ...result,
          mimeType: result.mimeType ?? null,
          similarity: contribution,
          sources: new Set([source]),
          matchedBy: new Set([part]),
        });
      }
    });
  }
  return fused;
};

/** Distinct files each kind of matching found. */
export const countFilesPerSource = (
  fused: Map<string, FusedResult>,
): Record<SearchSource, number> => {
  const counts: Record<SearchSource, number> = { semantic: 0, text: 0 };
  for (const hit of fused.values()) {
    for (const source of hit.sources) counts[source] += 1;
  }
  return counts;
};

// Effective capture time (ms) for a search hit, mirroring the DB's
// COALESCE(dateTaken, created, modified). Records carry Date objects here
// (rowToFileRecord), so normalise to a number; missing dates sort last.
const effectiveTime = (record: Record<string, unknown>): number => {
  for (const key of ["dateTaken", "created", "modified"] as const) {
    const value = record[key];
    if (value instanceof Date) return value.getTime();
    if (typeof value === "number") return value;
    if (typeof value === "string") {
      const parsed = Date.parse(value);
      if (!Number.isNaN(parsed)) return parsed;
    }
  }
  return Number.NEGATIVE_INFINITY;
};

/**
 * Reorder the relevance-ranked search hits by the requested sort.
 *
 * Selection stays relevance-based (the caller has already taken the top-N by
 * fused rank); this only changes the display order of that set. `relevance`
 * (and the default) keeps the incoming RRF order untouched. A stable sort keeps
 * relevance as the tiebreaker within equal dates/ratings.
 */
export const sortSearchResults = <T extends Record<string, unknown>>(
  hits: T[],
  sort: SortOption | undefined,
): T[] => {
  if (!sort || sort.field === "relevance") return hits;
  const factor = sort.direction === "asc" ? 1 : -1;

  if (sort.field === "rating") {
    // Unrated hits always sink to the bottom regardless of direction.
    return [...hits].sort((a, b) => {
      const ra = typeof a.rating === "number" ? a.rating : null;
      const rb = typeof b.rating === "number" ? b.rating : null;
      if (ra === null && rb === null) return 0;
      if (ra === null) return 1;
      if (rb === null) return -1;
      return (ra - rb) * factor;
    });
  }

  return [...hits].sort((a, b) => (effectiveTime(a) - effectiveTime(b)) * factor);
};
