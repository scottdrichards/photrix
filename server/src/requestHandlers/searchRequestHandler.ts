import type http from "node:http";
import {
  normalizeSearchSources,
  parseSort,
  SEARCH_SOURCES,
  SEARCH_SUB_SOURCES,
  type SearchSource,
  type SearchSubSource,
  type ShareScope,
  type SortOption,
} from "@photrix/filter-contract";
import type { IndexDatabase } from "../indexDatabase/indexDatabase.ts";
import {
  embedText,
  getImageSearchModelLoad,
  getImageSearchModelState,
  type SearchModelState,
} from "../imageAnalysis/imageAnalysisWorker.ts";
import {
  embedTextWithClap,
  getAudioSearchModelLoad,
  getAudioSearchModelState,
} from "../audioProcessing/clapWorker.ts";
import type { ModelLoadProgress } from "../common/modelLoadTimer.ts";
import { getLogger } from "../observability/logger.ts";
import { writeJson } from "../common/writeJson.ts";
import { config } from "../config/config.ts";

const log = getLogger("searchRequestHandler");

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

/**
 * Readiness of the model behind each individual search. The text searches are
 * plain SQL, so they are always ready. Cheap to call: it reads in-process flags
 * only and never spawns or wakes a worker.
 */
const getSubSourceStates = (): Record<SearchSubSource, SearchModelState> => ({
  image: getImageSearchModelState(),
  audio: getAudioSearchModelState(),
  transcript: "ready",
  caption: "ready",
  metadata: "ready",
  path: "ready",
});

/**
 * One state for a kind of matching from the states of its searches: ready
 * when every search that can run is ready, loading while any is still
 * loading, unavailable only when none can run at all.
 */
const combineModelStates = (states: SearchModelState[]): SearchModelState => {
  const usable = states.filter((state) => state !== "unavailable");
  if (usable.length === 0) return "unavailable";
  if (usable.includes("loading")) return "loading";
  if (usable.includes("cold")) return "cold";
  return "ready";
};

const getSearchSourceStates = (
  parts: Record<SearchSubSource, SearchModelState> = getSubSourceStates(),
): Record<SearchSource, SearchModelState> => ({
  semantic: combineModelStates(SEARCH_SUB_SOURCES.semantic.map((part) => parts[part])),
  text: combineModelStates(SEARCH_SUB_SOURCES.text.map((part) => parts[part])),
});

/**
 * What happened to one search in a request, so the client can say why a
 * modality is missing from the results instead of silently showing fewer.
 * `loading` means it timed out while its model was still being loaded — the
 * common, self-resolving case — as opposed to a warm model that was too slow.
 * `count` is how many hits it contributed to the fusion (after its relevance
 * floor), so the UI can show what each kind of matching found.
 */
export type SearchPartOutcome =
  | { status: "ok"; ms?: number; count?: number }
  | { status: "skipped" }
  | { status: "failed"; reason: "loading" | "timeout" | "error"; ms?: number };

/**
 * The outcome of one kind of matching: `failed` when any of its searches was
 * left out (`count` then says what the rest still found), with each search's
 * own outcome in `parts` for the timings in the status popover.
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

/**
 * Feedback #162: for each model-backed search, how long its current load has
 * run and how long the last one took, so the UI can show progress rather
 * than a bare "still loading".
 */
const getSearchSourceLoads = (): Partial<Record<SearchSubSource, ModelLoadProgress>> => ({
  image: getImageSearchModelLoad(),
  audio: getAudioSearchModelLoad(),
});

/** GET /api/search/status — per-source model readiness for the search UI. */
export const searchStatusRequestHandler = (res: http.ServerResponse): void => {
  const parts = getSubSourceStates();
  writeJson(res, 200, {
    sources: getSearchSourceStates(parts),
    parts,
    loads: getSearchSourceLoads(),
  });
};

type Options = {
  database: IndexDatabase;
  shareFilter?: unknown;
  shareScope?: ShareScope<unknown> | null;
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
const sortSearchResults = <T extends Record<string, unknown>>(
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

  type SearchResult = {
    folder: string;
    fileName: string;
    mimeType: string | null;
    similarity: number;
    [key: string]: unknown;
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
      const reason =
        result.reason instanceof Error ? result.reason.message : String(result.reason);
      diagnostics[label] = { status: "rejected", ms: timings[label], reason };
      log.warn(
        {
          source: label,
          reason,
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
  ): SearchPartOutcome => {
    if (!enabled) return { status: "skipped" };
    if (result.status === "fulfilled") return { status: "ok", ms: timings[label], count };
    const message =
      result.reason instanceof Error ? result.reason.message : String(result.reason);
    const timedOut = message.includes("timed out");
    const reason =
      statesAtStart[part] !== "ready" && statesAtStart[part] !== "unavailable"
        ? "loading"
        : timedOut
          ? "timeout"
          : "error";
    return { status: "failed", reason, ms: timings[label] };
  };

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
    diagnostics[label] = !enabled
      ? { status: "skipped" }
      : result.status === "fulfilled"
        ? { status: "fulfilled", ms: timings[label], returned: hits.length }
        : {
            status: "rejected",
            ms: timings[label],
            reason: result.reason instanceof Error ? result.reason.message : String(result.reason),
          };
  };
  recordTextDiagnostics("metadata", useMetadata, metadataResult, metadataHits);
  recordTextDiagnostics("caption", useCaption, captionResult, captionHits);
  recordTextDiagnostics("transcript", useTranscript, transcriptResult, transcriptHits);
  recordTextDiagnostics("path", usePath, pathResult, pathHits);

  // Fuse the rankings by reciprocal rank rather than raw score. The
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
  type FusedResult = SearchResult & {
    sources: Set<SearchSource>;
    matchedBy: Set<SearchSubSource>;
  };
  const RRF_K = 60;
  const fused = new Map<string, FusedResult>();

  // Each individual search is its own ranking in the fusion, as before the
  // kinds were merged, so a file found by several of them (its caption *and*
  // its folder name) still outranks one found by a single search.
  const fuseResults = (results: Array<SearchResult>, part: SearchSubSource) => {
    const source: SearchSource = SEARCH_SUB_SOURCES.semantic.includes(part) ? "semantic" : "text";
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
  };

  fuseResults(clipHits, "image");
  fuseResults(clapHits, "audio");
  fuseResults(metadataHits, "metadata");
  fuseResults(captionHits, "caption");
  fuseResults(transcriptHits, "transcript");
  fuseResults(pathHits, "path");

  // One outcome per kind of matching. Its count is distinct files, so a file
  // whose caption and path both matched counts once.
  const filesPerSource: Record<SearchSource, number> = { semantic: 0, text: 0 };
  for (const hit of fused.values()) {
    for (const source of hit.sources) filesPerSource[source] += 1;
  }
  const FAILURE_PRIORITY = ["loading", "timeout", "error"] as const;
  const groupOutcome = (source: SearchSource): SearchSourceOutcome => {
    if (!enabledSources.has(source)) return { status: "skipped" };
    const parts = Object.fromEntries(
      SEARCH_SUB_SOURCES[source].map((part) => [part, partStatus[part]]),
    ) as Partial<Record<SearchSubSource, SearchPartOutcome>>;
    const outcomes = Object.values(parts);
    const msValues = outcomes.flatMap((o) => ("ms" in o && o.ms !== undefined ? [o.ms] : []));
    // The searches run in parallel, so the kind took as long as its slowest.
    const ms = msValues.length > 0 ? Math.max(...msValues) : undefined;
    const count = filesPerSource[source];
    const failures = outcomes.flatMap((o) => (o.status === "failed" ? [o.reason] : []));
    if (failures.length === 0) return { status: "ok", ms, count, parts };
    const reason = FAILURE_PRIORITY.find((r) => failures.includes(r)) ?? "error";
    return { status: "failed", reason, ms, count, parts };
  };
  const sourceStatus: Record<SearchSource, SearchSourceOutcome> = {
    semantic: groupOutcome("semantic"),
    text: groupOutcome("text"),
  };

  // Feedback #113: the count of every floor-passing candidate before the
  // display page gets sliced off it — see CANDIDATE_LIMIT above for why this
  // is a meaningfully larger, truer number than `items.length` without
  // costing much more than the scan the search was doing anyway.
  const total = fused.size;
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
  const totalIsLowerBound = rawCounts.some((n) => n >= CANDIDATE_LIMIT);
  // Sort the full set, then page it. Slicing first would only order each page
  // within itself, so infinite scroll restarted the date order every page.
  const ranked = [...fused.values()].sort((a, b) => b.similarity - a.similarity);
  const page = sortSearchResults(ranked, sort).slice(offset, offset + limit);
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
    const message =
      clipResult.reason instanceof Error
        ? clipResult.reason.message
        : String(clipResult.reason);
    return writeJson(res, 503, {
      error: "Search workers unavailable",
      message,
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
    query: q,
    sourceStatus,
    ...(debug ? { _diagnostics: diagnostics } : {}),
  });
};
