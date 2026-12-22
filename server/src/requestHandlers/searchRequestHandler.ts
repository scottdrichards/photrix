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
import { embedText } from "../imageAnalysis/imageAnalysisWorker.ts";
import { embedTextWithClap } from "../audioProcessing/clapWorker.ts";
import { getLogger } from "../observability/logger.ts";
import { writeJson } from "../common/writeJson.ts";
import { config } from "../config/config.ts";
import {
  countFilesPerSource,
  fuseRankings,
  sortSearchResults,
  type SearchResult,
} from "./searchRanking.ts";
import {
  getSubSourceStates,
  partOutcome,
  sourceOutcome,
  type SearchPartOutcome,
  type SearchSourceOutcome,
} from "./searchSourceStatus.ts";
import { judgeMatchStrength } from "./searchMatchStrength.ts";
import type { ScoredSearchHits } from "../indexDatabase/analysisSearch.ts";

const log = getLogger("searchRequestHandler");

const reasonText = (reason: unknown): string =>
  reason instanceof Error ? reason.message : String(reason);

/**
 * What a client may be told about a failed source: never the error text, which
 * can carry paths, addresses or SQL. The text goes to the log.
 */
const coarseReason = (reason: unknown): "timeout" | "error" =>
  reasonText(reason).includes("timed out") ? "timeout" : "error";

/** How many results a search with no good match shows, unless asked for all. */
const CLOSEST_RESULTS = 8;

// Each embedding source ranks the *whole* library and returns its top-N, so a
// source always contributes results even when nothing genuinely matches the
// query — e.g. "sunset" has no characteristic sound, yet CLAP still hands back
// its least-dissimilar videos as pure noise. Rank fusion then ranks that noise.
// We drop hits below an absolute cosine floor so a modality only contributes
// when it actually matched. Both floors are env-tunable; defaults come from
// measuring real queries (see the `?debug=1` diagnostics on this endpoint).
//
// The floor is a precision/recall knob, not a clean separator: neither model's
// cosine is relevance-calibrated *across* queries. CLIP image scores cluster
// ~0.27-0.29 for essentially any text query, so its floor is kept low — it is
// the primary text->image signal for a photo library and a higher floor would
// discard genuine matches (real "sunset" images score ~0.28). CLAP is biased
// toward precision: its noise can score ~0.40 (sunset) — higher than some real
// matches (dog barking ~0.34) — so a high floor lets CLAP contribute only when
// it is confident (music/waves/laughing ~0.50+) at the cost of weak audio
// recall. Transcript search now requires whole-word matches (all query terms for
// multi-word queries), so it stays precise enough without a separate floor.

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
  const useSemantic = enabledSources.has("semantic");
  const useText = enabledSources.has("text");
  const useImage = useSemantic;
  const useAudio = useSemantic;
  const useTranscript = useText;
  const useCaption = useText;
  const useMetadata = useText;
  const usePath = useText;

  // Cap how long the whole search waits on any one source. The embedding-based
  // searches depend on Python ML workers that can be slow or wedged (a stuck
  // forward pass, a model still loading, CPU starvation from background work).
  // Without a bound the handler would block on the slowest worker's internal
  // timeout (CLIP 120s, CLAP 10min), so a single slow worker makes the whole
  // request appear to hang. Time the laggards out and return whatever resolved.
  const SEARCH_TIMEOUT_MS = config().search.timeoutMs;
  const withTimeout = <T>(p: Promise<T>, label: string): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`${label} search timed out after ${SEARCH_TIMEOUT_MS}ms`)),
        SEARCH_TIMEOUT_MS,
      );
      p.then(
        (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        (e: unknown) => {
          clearTimeout(timer);
          reject(e instanceof Error ? e : new Error(String(e)));
        },
      );
    });

  // Time each source independently so the latency budget is attributable: which
  // source is the laggard that pushes the request to the timeout ceiling.
  const timings: Record<string, number> = {};
  // Sub-stage timings within a source (e.g. the ML text-embed vs the SQL vector
  // scan) so a slow source can be attributed to the worker or the database. The
  // embed depends on a CPU-contended Python worker; the scan is a brute-force
  // cosine over every image vector — they fail for different reasons and need
  // different fixes, so keep them separately attributable.
  const stageTimings: Record<string, number> = {};
  const timeStage = async <T>(label: string, p: Promise<T>): Promise<T> => {
    const start = Date.now();
    try {
      return await p;
    } finally {
      stageTimings[label] = Date.now() - start;
    }
  };
  const timed = <T>(label: string, p: Promise<T>): Promise<T> => {
    const start = Date.now();
    const record = () => {
      timings[label] = Date.now() - start;
    };
    return withTimeout(p, label).then(
      (v) => {
        record();
        return v;
      },
      (e: unknown) => {
        record();
        throw e;
      },
    );
  };

  // Run the enabled searches in parallel; failures in audio workers are
  // non-fatal. A disabled source resolves to `[]` without touching its worker,
  // so the slow embedding models are never invoked when their source is off.
  const noResults = Promise.resolve<Array<SearchResult>>([]);
  const [clipResult, clapResult, transcriptResult, metadataResult, captionResult, pathResult] =
    await Promise.allSettled([
    useImage
      ? timed(
          "clip",
          (async () => {
            const queryVector = await timeStage("clipEmbed", embedText(q));
            return timeStage(
              "clipScan",
              database.analysis.semanticSearch(queryVector, dbFilter, CANDIDATE_LIMIT),
            );
          })(),
        )
      : noResults,
    useAudio
      ? timed(
          "clap",
          (async () => {
            const queryVector = await timeStage("clapEmbed", embedTextWithClap(q));
            return timeStage(
              "clapScan",
              database.analysis.audioSemanticSearch(queryVector, dbFilter, CANDIDATE_LIMIT),
            );
          })(),
        )
      : noResults,
    useTranscript
      ? timed("transcript", database.analysis.audioTranscriptSearch(q, dbFilter, CANDIDATE_LIMIT))
      : noResults,
    useMetadata
      ? timed("metadata", database.analysis.metadataSearch(q, dbFilter, CANDIDATE_LIMIT))
      : noResults,
    useCaption
      ? timed("caption", database.analysis.captionSearch(q, dbFilter, CANDIDATE_LIMIT))
      : noResults,
    usePath
      ? timed("path", database.analysis.pathSearch(q, dbFilter, CANDIDATE_LIMIT))
      : noResults,
  ]);

  // Apply the per-source relevance floor and record the raw cosine distribution
  // so the floors can be calibrated against real queries. `applyFloor` runs
  // before fusion: results dropped here never enter the ranking at all.
  const diagnostics: Record<string, unknown> = {};
  const applyFloor = (
    label: string,
    enabled: boolean,
    result: PromiseSettledResult<Array<SearchResult>>,
    floor: number,
  ): Array<SearchResult> => {
    if (!enabled) {
      diagnostics[label] = { status: "skipped" };
      return [];
    }
    if (result.status !== "fulfilled") {
      diagnostics[label] = {
        status: "rejected",
        ms: timings[label],
        reason: coarseReason(result.reason),
      };
      log.warn(
        {
          source: label,
          reason: reasonText(result.reason),
          embedMs: stageTimings[`${label}Embed`],
          scanMs: stageTimings[`${label}Scan`],
        },
        "search source failed",
      );
      return [];
    }
    const all = result.value;
    const kept = all.filter((r) => r.similarity >= floor);
    const info = {
      status: "fulfilled",
      ms: timings[label],
      embedMs: stageTimings[`${label}Embed`],
      scanMs: stageTimings[`${label}Scan`],
      floor,
      returned: all.length,
      kept: kept.length,
      topSimilarity: all[0]?.similarity,
      keptFloorSimilarity: kept[kept.length - 1]?.similarity,
      droppedTopSimilarity: all[kept.length]?.similarity,
    };
    diagnostics[label] = info;
    log.debug({ source: label, ...info }, "search source scores");
    return kept;
  };

  const outcomeFor = (
    part: SearchSubSource,
    label: string,
    enabled: boolean,
    result: PromiseSettledResult<unknown>,
    count: number,
  ): SearchPartOutcome =>
    partOutcome({ enabled, result, count, ms: timings[label], stateAtStart: statesAtStart[part] });

  const clipHits = applyFloor("clip", useImage, clipResult, config().search.clipMinSimilarity);
  const clapHits = applyFloor("clap", useAudio, clapResult, config().search.clapMinSimilarity);
  const fulfilledOrEmpty = (enabled: boolean, result: PromiseSettledResult<Array<SearchResult>>) =>
    enabled && result.status === "fulfilled" ? result.value : [];
  const transcriptHits = fulfilledOrEmpty(useTranscript, transcriptResult);
  const metadataHits = fulfilledOrEmpty(useMetadata, metadataResult);
  const captionHits = fulfilledOrEmpty(useCaption, captionResult);
  const pathHits = fulfilledOrEmpty(usePath, pathResult);

  const partStatus: Record<SearchSubSource, SearchPartOutcome> = {
    image: outcomeFor("image", "clip", useImage, clipResult, clipHits.length),
    audio: outcomeFor("audio", "clap", useAudio, clapResult, clapHits.length),
    metadata: outcomeFor("metadata", "metadata", useMetadata, metadataResult, metadataHits.length),
    caption: outcomeFor("caption", "caption", useCaption, captionResult, captionHits.length),
    transcript: outcomeFor(
      "transcript",
      "transcript",
      useTranscript,
      transcriptResult,
      transcriptHits.length,
    ),
    path: outcomeFor("path", "path", usePath, pathResult, pathHits.length),
  };

  // The SQL text searches report a plain count; the embedding ones were
  // already recorded by applyFloor with their score distribution.
  const recordTextDiagnostics = (
    label: SearchSubSource,
    enabled: boolean,
    result: PromiseSettledResult<Array<SearchResult>>,
    hits: Array<SearchResult>,
  ) => {
    if (enabled && result.status === "rejected") {
      log.warn({ source: label, reason: reasonText(result.reason) }, "search source failed");
    }
    diagnostics[label] = !enabled
      ? { status: "skipped" }
      : result.status === "fulfilled"
        ? { status: "fulfilled", ms: timings[label], returned: hits.length }
        : {
            status: "rejected",
            ms: timings[label],
            reason: coarseReason(result.reason),
          };
  };
  recordTextDiagnostics("metadata", useMetadata, metadataResult, metadataHits);
  recordTextDiagnostics("caption", useCaption, captionResult, captionHits);
  recordTextDiagnostics("transcript", useTranscript, transcriptResult, transcriptHits);
  recordTextDiagnostics("path", usePath, pathResult, pathHits);

  const fused = fuseRankings([
    [clipHits, "image"],
    [clapHits, "audio"],
    [metadataHits, "metadata"],
    [captionHits, "caption"],
    [transcriptHits, "transcript"],
    [pathHits, "path"],
  ]);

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

  // Nothing but CLIP's least-unlike photos? Then say so and show only the
  // closest few, rather than the whole library ranked as if it matched. The
  // client can ask for everything anyway with `all=1`.
  const clipValue =
    useImage && clipResult.status === "fulfilled"
      ? (clipResult.value as ScoredSearchHits<SearchResult>)
      : undefined;
  const strength = judgeMatchStrength({
    otherHits:
      clapHits.length + metadataHits.length + captionHits.length + transcriptHits.length + pathHits.length,
    clipBest: clipHits[0]?.similarity,
    clipStats: clipValue?.scoreStats,
    margin: config().search.weakMatchMargin,
  });
  diagnostics.matchStrength = strength;
  const closestOnly = strength.weak && url.searchParams.get("all") !== "1";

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
  const rawCounts = [
    clipResult,
    clapResult,
    transcriptResult,
    metadataResult,
    captionResult,
    pathResult,
  ].map((r) =>
    r.status === "fulfilled" && Array.isArray(r.value) ? r.value.length : 0,
  );
  const totalIsLowerBound = !closestOnly && rawCounts.some((n) => n >= CANDIDATE_LIMIT);
  // Sort the full set, then page it. Slicing first would only order each page
  // within itself, so infinite scroll restarted the date order every page.
  const ranked = [...fused.values()].sort((a, b) => b.similarity - a.similarity);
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
    useImage &&
    clipResult.status === "rejected" &&
    useAudio &&
    clapResult.status === "rejected"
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
    ...(strength.weak ? { noGoodMatch: true, closestOnly } : {}),
    query: q,
    sourceStatus,
    ...(debug ? { _diagnostics: diagnostics } : {}),
  });
};
