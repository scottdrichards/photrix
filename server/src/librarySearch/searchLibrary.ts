import {
  SEARCH_SOURCES,
  type SearchSource,
  type SearchSubSource,
} from "@photrix/filter-contract";
import { embedText } from "../imageAnalysis/imageAnalysisWorker.ts";
import { embedTextWithClap } from "../audioProcessing/clapWorker.ts";
import { config } from "../config/config.ts";
import type { IndexDatabase } from "../indexDatabase/indexDatabase.ts";
import type { FilterElement } from "../indexDatabase/indexDatabase.type.ts";
import type { ScoredSearchHits } from "../indexDatabase/analysisSearch.ts";
import { filterToSQL } from "../indexDatabase/filterToSQL.ts";
import { getLogger } from "../observability/logger.ts";
import { fuseRankings, type FusedResult, type SearchResult } from "./searchRanking.ts";
import { judgeMatchStrength, type MatchStrength } from "./searchMatchStrength.ts";

const log = getLogger("librarySearch");

/** How many results a search with no good match shows, unless asked for all. */
export const CLOSEST_RESULTS = 8;

export type LibrarySearchDatabase = {
  analysis: Pick<
    IndexDatabase["analysis"],
    | "semanticSearch"
    | "audioSemanticSearch"
    | "audioTranscriptSearch"
    | "metadataSearch"
    | "captionSearch"
    | "pathSearch"
  >;
};

type LibrarySearchPart = {
  enabled: boolean;
  result: PromiseSettledResult<SearchResult[]>;
  /** Hits after the relevance floor, best first. */
  hits: SearchResult[];
  ms: number | undefined;
};

type LibrarySearch = {
  /** Every file found, best match first. */
  ranked: FusedResult[];
  fused: Map<string, FusedResult>;
  /** Weak: nothing but CLIP's least-unlike photos, so only the closest few should show. */
  strength: MatchStrength;
  parts: Record<SearchSubSource, LibrarySearchPart>;
  /** A search came back full, so there may be more matches than `ranked` holds. */
  truncated: boolean;
  timings: Record<string, number>;
  stageTimings: Record<string, number>;
  diagnostics: Record<string, unknown>;
};

const reasonText = (reason: unknown): string =>
  reason instanceof Error ? reason.message : String(reason);

/**
 * What a client may be told about a failed source: never the error text, which
 * can carry paths, addresses or SQL. The text goes to the log.
 */
const coarseReason = (reason: unknown): "timeout" | "error" =>
  reasonText(reason).includes("timed out") ? "timeout" : "error";

// Each embedding source ranks the *whole* library and returns its top-N, so a
// source always contributes results even when nothing genuinely matches the
// query — e.g. "sunset" has no characteristic sound, yet CLAP still hands back
// its least-dissimilar videos as pure noise. Rank fusion then ranks that noise.
// We drop hits below an absolute cosine floor so a modality only contributes
// when it actually matched. Both floors are env-tunable; defaults come from
// measuring real queries (see the `?debug=1` diagnostics on /api/search).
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
 * Runs one search over the library: every enabled kind of matching in
 * parallel, fused into one ranking. Both `/api/search` and the scope of a
 * shared search come from here, so a share link holds what its owner saw.
 *
 * A source that fails is reported in `parts`, not thrown.
 */
export const searchLibrary = async (
  database: LibrarySearchDatabase,
  {
    query,
    filter,
    within,
    sources = SEARCH_SOURCES,
    candidateLimit,
  }: {
    query: string;
    /** Bounds every source: a share's filter, the folder, the user's filters. */
    filter: FilterElement;
    /**
     * Everything the caller may search: `{}` for the owner, the share's scope
     * for a visitor. `filter` must stay inside it. Whether anything matched well
     * is judged across all of it, so narrowing to a folder never hides a match
     * the wider search shows. Never wider than the caller may see: the verdict
     * would tell a visitor what the rest of the library holds.
     */
    within: FilterElement;
    sources?: Iterable<SearchSource>;
    /** The most hits each individual search returns. */
    candidateLimit: number;
  },
): Promise<LibrarySearch> => {
  const enabledSources = new Set(sources);
  const useSemantic = enabledSources.has("semantic");
  const useText = enabledSources.has("text");

  // Cap how long the whole search waits on any one source. The embedding-based
  // searches depend on Python ML workers that can be slow or wedged (a stuck
  // forward pass, a model still loading, CPU starvation from background work).
  // Without a bound the search would block on the slowest worker's internal
  // timeout (CLIP 120s, CLAP 10min), so a single slow worker makes the whole
  // request appear to hang. Time the laggards out and return whatever resolved.
  const timeoutMs = config().search.timeoutMs;
  const withTimeout = <T>(p: Promise<T>, label: string): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`${label} search timed out after ${timeoutMs}ms`)),
        timeoutMs,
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

  // Run the wanted searches in parallel; failures in audio workers are
  // non-fatal. A disabled source resolves to `[]` without touching its worker,
  // so the slow embedding models are never invoked when their source is off.
  // The query is embedded once, however often it is searched.
  const { analysis } = database;
  let clipVector: Promise<Float32Array> | undefined;
  let clapVector: Promise<Float32Array> | undefined;
  const runSearches = (
    where: FilterElement,
    suffix: "" | "Within",
    isWanted: (label: string) => boolean,
  ) => {
    const run = (label: string, search: () => Promise<SearchResult[]>) =>
      isWanted(label)
        ? timed(`${label}${suffix}`, search())
        : Promise.resolve<SearchResult[]>([]);
    return Promise.allSettled([
      run("clip", async () => {
        const vector = await (clipVector ??= timeStage("clipEmbed", embedText(query)));
        return timeStage(
          `clip${suffix}Scan`,
          analysis.semanticSearch(vector, where, candidateLimit),
        );
      }),
      run("clap", async () => {
        const vector = await (clapVector ??= timeStage("clapEmbed", embedTextWithClap(query)));
        return timeStage(
          `clap${suffix}Scan`,
          analysis.audioSemanticSearch(vector, where, candidateLimit),
        );
      }),
      run("transcript", () => analysis.audioTranscriptSearch(query, where, candidateLimit)),
      run("metadata", () => analysis.metadataSearch(query, where, candidateLimit)),
      run("caption", () => analysis.captionSearch(query, where, candidateLimit)),
      run("path", () => analysis.pathSearch(query, where, candidateLimit)),
    ]);
  };
  const isEnabled = (label: string) =>
    label === "clip" || label === "clap" ? useSemantic : useText;
  const [clipResult, clapResult, transcriptResult, metadataResult, captionResult, pathResult] =
    await runSearches(filter, "", isEnabled);

  // Apply the per-source relevance floor and record the raw cosine distribution
  // so the floors can be calibrated against real queries. `applyFloor` runs
  // before fusion: results dropped here never enter the ranking at all.
  const diagnostics: Record<string, unknown> = {};
  const applyFloor = (
    label: string,
    result: PromiseSettledResult<SearchResult[]>,
    floor: number,
  ): SearchResult[] => {
    if (!useSemantic) {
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
  const { clipMinSimilarity, clapMinSimilarity, weakMatchMargin } = config().search;
  const clipHits = applyFloor("clip", clipResult, clipMinSimilarity);
  const clapHits = applyFloor("clap", clapResult, clapMinSimilarity);

  // The SQL text searches report a plain count; the embedding ones were
  // already recorded by applyFloor with their score distribution.
  const textHits = (
    label: SearchSubSource,
    result: PromiseSettledResult<SearchResult[]>,
  ): SearchResult[] => {
    if (!useText) {
      diagnostics[label] = { status: "skipped" };
      return [];
    }
    if (result.status === "rejected") {
      log.warn({ source: label, reason: reasonText(result.reason) }, "search source failed");
      diagnostics[label] = {
        status: "rejected",
        ms: timings[label],
        reason: coarseReason(result.reason),
      };
      return [];
    }
    diagnostics[label] = {
      status: "fulfilled",
      ms: timings[label],
      returned: result.value.length,
    };
    return result.value;
  };
  const metadataHits = textHits("metadata", metadataResult);
  const captionHits = textHits("caption", captionResult);
  const transcriptHits = textHits("transcript", transcriptResult);
  const pathHits = textHits("path", pathResult);

  const fused = fuseRankings([
    [clipHits, "image"],
    [clapHits, "audio"],
    [metadataHits, "metadata"],
    [captionHits, "caption"],
    [transcriptHits, "transcript"],
    [pathHits, "path"],
  ]);

  // Nothing but CLIP's least-unlike photos? Then the search says so and shows
  // only the closest few, rather than the whole library ranked as if it matched.
  const judge = (
    clip: PromiseSettledResult<SearchResult[]>,
    otherHits: number,
  ): MatchStrength => {
    const hits: ScoredSearchHits<SearchResult> | undefined =
      clip.status === "fulfilled" ? clip.value : undefined;
    const best = hits?.[0]?.similarity;
    return judgeMatchStrength({
      otherHits,
      clipBest: best !== undefined && best >= clipMinSimilarity ? best : undefined,
      clipStats: hits?.scoreStats,
      margin: weakMatchMargin,
    });
  };

  // The verdict on the whole of `within`, for a search that looks weak inside a
  // narrower `filter`. "Birthday cake" matches captions elsewhere in the library
  // but none in one folder, whose cakes are then only CLIP hits: judged alone,
  // that folder's search showed 8 photos where the unfiltered one showed 12 of
  // the same folder. A search that failed above is not waited for again.
  const judgeWithin = async (): Promise<MatchStrength> => {
    const failed = new Set(
      Object.entries({
        clip: clipResult,
        clap: clapResult,
        transcript: transcriptResult,
        metadata: metadataResult,
        caption: captionResult,
        path: pathResult,
      }).flatMap(([label, { status }]) => (status === "rejected" ? [label] : [])),
    );
    const [clip, clap, ...text] = await runSearches(
      within,
      "Within",
      (label) => isEnabled(label) && !failed.has(label),
    );
    const hitsOf = (result: PromiseSettledResult<SearchResult[]>) => {
      if (result.status === "fulfilled") return result.value;
      log.warn({ reason: reasonText(result.reason) }, "judging the wider search failed");
      return [];
    };
    return judge(clip, [
      ...hitsOf(clap).filter(({ similarity }) => similarity >= clapMinSimilarity),
      ...text.flatMap(hitsOf),
    ].length);
  };

  const isNarrowed =
    JSON.stringify(filterToSQL(filter)) !== JSON.stringify(filterToSQL(within));
  const ownStrength = judge(
    clipResult,
    clapHits.length +
      metadataHits.length +
      captionHits.length +
      transcriptHits.length +
      pathHits.length,
  );
  const strength = ownStrength.weak && isNarrowed ? await judgeWithin() : ownStrength;
  diagnostics.matchStrength = strength;

  const part = (
    enabled: boolean,
    label: string,
    result: PromiseSettledResult<SearchResult[]>,
    hits: SearchResult[],
  ): LibrarySearchPart => ({ enabled, result, hits, ms: timings[label] });
  const parts: Record<SearchSubSource, LibrarySearchPart> = {
    image: part(useSemantic, "clip", clipResult, clipHits),
    audio: part(useSemantic, "clap", clapResult, clapHits),
    metadata: part(useText, "metadata", metadataResult, metadataHits),
    caption: part(useText, "caption", captionResult, captionHits),
    transcript: part(useText, "transcript", transcriptResult, transcriptHits),
    path: part(useText, "path", pathResult, pathHits),
  };

  return {
    ranked: [...fused.values()].sort((a, b) => b.similarity - a.similarity),
    fused,
    strength,
    parts,
    truncated: Object.values(parts).some(
      ({ result }) => result.status === "fulfilled" && result.value.length >= candidateLimit,
    ),
    timings,
    stageTimings,
    diagnostics,
  };
};
