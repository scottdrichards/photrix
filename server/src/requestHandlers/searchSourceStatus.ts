import type http from "node:http";
import {
  SEARCH_SUB_SOURCES,
  type SearchSource,
  type SearchSubSource,
} from "@photrix/filter-contract";
import {
  getImageSearchModelLoad,
  getImageSearchModelState,
  type SearchModelState,
} from "../imageAnalysis/imageAnalysisWorker.ts";
import {
  getAudioSearchModelLoad,
  getAudioSearchModelState,
} from "../audioProcessing/clapWorker.ts";
import type { ModelLoadProgress } from "../common/modelLoadTimer.ts";
import { writeJson } from "../common/writeJson.ts";

// Whether each kind of search can run (model readiness), and what happened to
// each in one request, for the search UI's status popover.

/**
 * Readiness of the model behind each individual search. The text searches are
 * plain SQL, so they are always ready. Cheap to call: it reads in-process flags
 * only and never spawns or wakes a worker.
 */
export const getSubSourceStates = (): Record<SearchSubSource, SearchModelState> => ({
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

/** One search's outcome; a failure while its model was not yet warm is "loading". */
export const partOutcome = ({
  enabled,
  result,
  count,
  ms,
  stateAtStart,
}: {
  enabled: boolean;
  result: PromiseSettledResult<unknown>;
  count: number;
  ms: number | undefined;
  stateAtStart: SearchModelState;
}): SearchPartOutcome => {
  if (!enabled) return { status: "skipped" };
  if (result.status === "fulfilled") return { status: "ok", ms, count };
  const message =
    result.reason instanceof Error ? result.reason.message : String(result.reason);
  const timedOut = message.includes("timed out");
  const reason =
    stateAtStart !== "ready" && stateAtStart !== "unavailable"
      ? "loading"
      : timedOut
        ? "timeout"
        : "error";
  return { status: "failed", reason, ms };
};

const FAILURE_PRIORITY = ["loading", "timeout", "error"] as const;

/**
 * One kind of matching's outcome from its searches' outcomes. `count` is the
 * distinct files it matched, so a file whose caption and path both matched
 * counts once.
 */
export const sourceOutcome = (
  parts: Partial<Record<SearchSubSource, SearchPartOutcome>>,
  count: number,
): SearchSourceOutcome => {
  const outcomes = Object.values(parts);
  const msValues = outcomes.flatMap((o) =>
    "ms" in o && o.ms !== undefined ? [o.ms] : [],
  );
  // The searches run in parallel, so the kind took as long as its slowest.
  const ms = msValues.length > 0 ? Math.max(...msValues) : undefined;
  const failures = outcomes.flatMap((o) => (o.status === "failed" ? [o.reason] : []));
  if (failures.length === 0) return { status: "ok", ms, count, parts };
  const reason = FAILURE_PRIORITY.find((r) => failures.includes(r)) ?? "error";
  return { status: "failed", reason, ms, count, parts };
};
