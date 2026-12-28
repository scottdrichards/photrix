import type http from "node:http";
import {
  normalizeSearchSources,
  parseSort,
  SEARCH_SOURCES,
  SEARCH_SUB_SOURCES,
  type SearchSource,
  type SearchSubSource,
  type ShareScope,
} from "@photrix/filter-contract";
import type { IndexDatabase } from "../indexDatabase/indexDatabase.ts";
import { filterToSQL } from "../indexDatabase/filterToSQL.ts";
import type { FilterElement } from "../indexDatabase/indexDatabase.type.ts";
import { getLogger } from "../observability/logger.ts";
import { writeJson } from "../common/writeJson.ts";
import { countFilesPerSource, sortSearchResults } from "../librarySearch/searchRanking.ts";
import { CLOSEST_RESULTS, searchLibrary } from "../librarySearch/searchLibrary.ts";
import {
  getSubSourceStates,
  partOutcome,
  sourceOutcome,
  type SearchPartOutcome,
  type SearchSourceOutcome,
} from "./searchSourceStatus.ts";

const log = getLogger("searchRequestHandler");

type Options = {
  database: IndexDatabase;
  shareFilter?: unknown;
  shareScope?: ShareScope<unknown> | null;
};

export const searchRequestHandler = async (
  req: http.IncomingMessage & Required<Pick<http.IncomingMessage, "url">>,
  res: http.ServerResponse,
  { database, shareFilter, shareScope }: Options,
): Promise<void> => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const q = url.searchParams.get("q")?.trim();

  if (!q) {
    return writeJson(res, 400, { error: "Missing required query parameter 'q'" });
  }

  const requestStart = Date.now();
  // Snapshot before the embeds start: a failure is "still loading" if the model
  // wasn't warm when this search began, whatever state it reached by the end.
  const statesAtStart = getSubSourceStates();

  const rawLimit = parseInt(url.searchParams.get("limit") ?? "50", 10);
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, rawLimit)) : 50;
  // Feedback #141: lets the client page through results past the first
  // screenful instead of being hard-capped at `limit`. The ranked candidate
  // set below is already computed once per request regardless of offset (see
  // CANDIDATE_LIMIT) — paging just slices a later window out of the same
  // sorted array, so it costs nothing extra beyond widening that candidate
  // set enough to cover the requested window.
  const rawOffset = parseInt(url.searchParams.get("offset") ?? "0", 10);
  // Capped the same way `limit` is capped above -- a page-through session is
  // never going to need more than a few thousand results deep, and an
  // unbounded offset would otherwise scale CANDIDATE_LIMIT (and thus every
  // per-source scan) with it.
  const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.min(5000, rawOffset)) : 0;
  // Feedback #113: `total` used to just be `items.length` — always equal to
  // `limit` whenever there were at least that many hits, so the UI could
  // only ever report "50 results" no matter how many photos actually
  // matched. Each per-source query (semanticSearch/audioSemanticSearch/
  // audioTranscriptSearch) is a single `ORDER BY similarity LIMIT ?` scan
  // that already evaluates every row's similarity before truncating — the
  // expensive part is the scan, not the row count kept afterward (see
  // AnalysisStore.semanticSearch's comment) — so asking each source for a
  // much larger candidate set costs relatively little and lets `total`
  // reflect real matches within that larger set rather than just `limit`.
  // Not the literal count of every photo in the library that matches (each
  // source is still its own top-N, not a full scan-and-count), but a much
  // more informative number than a number that was always exactly `limit`.
  // Result ordering. Defaults to relevance (RRF rank). date/rating reorder the
  // top-N most-relevant hits by that field rather than re-selecting the library.
  const sort = parseSort(url.searchParams.get("sort"));
  // Feedback #147: a date/rating sort reorders the whole candidate set before
  // paging, so that set must be identical on every page. Growing it with
  // `offset` (as relevance paging safely can) would shift which hits exist
  // between requests and break the ordering across page boundaries.
  const reordered = Boolean(sort && sort.field !== "relevance");
  const CANDIDATE_LIMIT = reordered ? 1000 : Math.max(offset + limit, 500);

  const path = url.searchParams.get("path") ?? "";
  const includeSubfolders = url.searchParams.get("includeSubfolders") === "true";

  let filterParam: unknown = null;
  const filterParamRaw = url.searchParams.get("filter");
  if (filterParamRaw) {
    try {
      filterParam = JSON.parse(filterParamRaw);
    } catch {
      return writeJson(res, 400, { error: "Invalid filter JSON" });
    }
  }

  const conditions = [
    ...(shareFilter ? [shareFilter] : []),
    ...(path || includeSubfolders
      ? [{ folder: { folder: path || "/", recursive: includeSubfolders } }]
      : []),
    ...(filterParam ? [filterParam] : []),
  ];

  const filter =
    conditions.length === 0
      ? {}
      : conditions.length === 1
        ? conditions[0]
        : { operation: "and" as const, conditions };

  const dbFilter = filter;
  // Each source compiles the filter itself, and a source that throws only counts
  // as failed. Compiling it here makes a bad filter a 400, not an empty result.
  filterToSQL(dbFilter);

  // Which kinds of matching to run. Absent `sources` means both (the default);
  // a comma-separated subset narrows the search and skips the slow ML workers
  // when semantic matching is off. Names from before the two kinds were merged
  // (`image`, `transcript`, `caption`, …) map onto the kind they now belong to,
  // so old links and shares keep working.
  const sourcesParam = url.searchParams.get("sources");
  const requestedSources = new Set<SearchSource>(
    sourcesParam === null ? SEARCH_SOURCES : normalizeSearchSources(sourcesParam.split(",")),
  );
  const shareSources = new Set<SearchSource>(
    shareScope?.searchSources
      ? normalizeSearchSources(shareScope.searchSources)
      : SEARCH_SOURCES,
  );
  const enabledSources = new Set(
    [...requestedSources].filter((source) => shareSources.has(source)),
  );

  const { ranked, fused, strength, parts, truncated, timings, stageTimings, diagnostics } =
    await searchLibrary(database, {
      query: q,
      filter: dbFilter,
      within: (shareFilter ?? {}) as FilterElement,
      sources: enabledSources,
      candidateLimit: CANDIDATE_LIMIT,
    });

  const outcomeFor = (part: SearchSubSource): SearchPartOutcome => {
    const { enabled, result, hits, ms } = parts[part];
    return partOutcome({
      enabled,
      result,
      count: hits.length,
      ms,
      stateAtStart: statesAtStart[part],
    });
  };
  const partStatus: Record<SearchSubSource, SearchPartOutcome> = {
    image: outcomeFor("image"),
    audio: outcomeFor("audio"),
    metadata: outcomeFor("metadata"),
    caption: outcomeFor("caption"),
    transcript: outcomeFor("transcript"),
    path: outcomeFor("path"),
  };

  const filesPerSource = countFilesPerSource(fused);
  const groupOutcome = (source: SearchSource): SearchSourceOutcome =>
    enabledSources.has(source)
      ? sourceOutcome(
          Object.fromEntries(SEARCH_SUB_SOURCES[source].map((part) => [part, partStatus[part]])),
          filesPerSource[source],
        )
      : { status: "skipped" };
  const sourceStatus: Record<SearchSource, SearchSourceOutcome> = {
    semantic: groupOutcome("semantic"),
    text: groupOutcome("text"),
  };

  // Nothing matched well? Then show only the closest few. The client can ask
  // for everything anyway with `all=1`. A shared search's own query is never
  // judged again: its scope is already the files that search showed its owner,
  // and the scope alone may lack the match that made it a good one.
  const isSharedQuery =
    shareScope?.searchResults === true && shareScope.semanticQuery?.trim() === q;
  const weak = strength.weak && !isSharedQuery;
  const closestOnly = weak && url.searchParams.get("all") !== "1";

  // Feedback #113: the count of every floor-passing candidate before the
  // display page gets sliced off it — see CANDIDATE_LIMIT above for why this
  // is a meaningfully larger, truer number than `items.length` without
  // costing much more than the scan the search was doing anyway.
  const total = closestOnly ? Math.min(fused.size, CLOSEST_RESULTS) : fused.size;
  // Feedback #202: every source returns at most CANDIDATE_LIMIT rows, so a
  // source that came back full was cut off and `total` is a floor, not a
  // count. Say so, so the UI can show "500+" instead of a number that looks
  // exact. Counting the rest would mean a full scan per source, which this
  // search deliberately avoids.
  const totalIsLowerBound = !closestOnly && truncated;
  // Sort the full set, then page it. Slicing first would only order each page
  // within itself, so infinite scroll restarted the date order every page.
  const shown = closestOnly ? ranked.slice(0, CLOSEST_RESULTS) : ranked;
  const page = sortSearchResults(shown, sort).slice(offset, offset + limit);
  const items = page.map(({ sources, matchedBy, ...rest }) => ({
    ...rest,
    sources: SEARCH_SOURCES.filter((source) => sources.has(source)),
    matchedBy: [...matchedBy],
  }));

  // Only surface a hard failure when there is nothing to show AND both embedding
  // workers failed — otherwise partial results (e.g. transcript matches alone)
  // are still useful and should be returned rather than masked by a 503.
  if (
    items.length === 0 &&
    parts.image.enabled &&
    parts.image.result.status === "rejected" &&
    parts.audio.enabled &&
    parts.audio.result.status === "rejected"
  ) {
    return writeJson(res, 503, {
      error: "Search workers unavailable",
      sourceStatus,
      hint: "Run: bun run --filter server python:install",
    });
  }

  log.info(
    // Deliberately no `q`: what people search for is private (see privacy.ts).
    { items: items.length, total, ms: Date.now() - requestStart, timings, stageTimings },
    "search complete",
  );

  const debug = url.searchParams.get("debug") === "1";
  writeJson(res, 200, {
    items,
    total,
    totalIsLowerBound,
    ...(weak ? { noGoodMatch: true, closestOnly } : {}),
    query: q,
    sourceStatus,
    ...(debug ? { _diagnostics: diagnostics } : {}),
  });
};
