import type { SearchSubSource } from "@photrix/filter-contract";
import type { SearchModelState, SearchSource, SearchSourceOutcome } from "../../api";
import {
  INTERPRET_TIMEOUT_MS,
  isInterpretFailure,
  type InterpretFailureReason,
} from "../../api/naturalLanguageSearch";

const PART_NAMES: Record<SearchSubSource, string> = {
  image: "image",
  audio: "audio",
  metadata: "tags",
  caption: "captions",
  transcript: "transcripts",
  path: "paths",
};

/** Kinds answered by plain SQL: there is never a model to wait for. */
const SQL_SOURCES: ReadonlySet<SearchSource> = new Set(["text"]);

/**
 * Where the search bar's AI filter step (turning the typed query into filters)
 * is. Shown in the status control so a slow or failed model is visible as
 * such, not mistaken for a slow search. `slow` marks a wait that has gone on
 * long enough to call stalled; `cancelled` is the user choosing not to wait.
 */
export type QueryParseStatus =
  | { state: "idle" }
  | { state: "running"; slow?: boolean }
  | { state: "done"; ms: number; filters: number }
  | { state: "fallback"; ms: number; reason: InterpretFailureReason | "cancelled" };

/**
 * The AI filter step did not work: stalled, slow, unavailable or skipped. A
 * server with no model set up is not trouble: it would flag every search
 * forever, and the popover already says so.
 */
export const isParseTrouble = (parse: QueryParseStatus): boolean =>
  (parse.state === "running" && parse.slow === true) ||
  (parse.state === "fallback" &&
    (parse.reason === "cancelled" || isInterpretFailure(parse.reason)));

const formatMs = (ms: number) =>
  ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;

/**
 * Why the AI filters were not used, in a few words. The server reports a
 * model that ran out of time as "unavailable", so the time tells the two
 * apart.
 */
export const parseFallbackText = (
  reason: InterpretFailureReason | "cancelled",
  ms: number,
): string => {
  switch (reason) {
    case "timeout":
      return `no answer in ${formatMs(INTERPRET_TIMEOUT_MS)}`;
    case "unavailable":
      return ms >= 2_500 ? `timed out after ${formatMs(ms)}` : "model unavailable";
    case "network":
      return "the request failed";
    case "error":
      return "model failed";
    case "not-on-gpu":
      return "model not on GPU";
    case "loading":
      return "model still loading";
    case "malformed":
      return "model answer unusable";
    case "skipped":
      return "skipped, the model failed a moment ago";
    case "cancelled":
      return "you skipped a slow answer";
    case "disabled":
      return "not set up on this server";
    case "no-filters":
      return "no filters found";
    case "empty-query":
      return "query too long";
  }
};

/** How one ring segment / popover row looks. */
export type Phase = "done" | "active" | "pending" | "failed" | "off" | "ready";

/** `detail` lists each individual search's count and time, under the row. */
export type Row = { source: SearchSource; phase: Phase; text: string; detail?: string };

const FAILURE_TEXT = {
  loading: "left out: model still loading",
  timeout: "left out: too slow to answer",
  error: "left out: failed",
} as const;

const formatCount = (count: number) => (count === 1 ? "1 match" : `${count} matches`);

/** A source while the search is in flight, from its model's readiness. */
export const rowWhileSearching = (
  source: SearchSource,
  state: SearchModelState | undefined,
): Row => {
  if (SQL_SOURCES.has(source) || state === "ready") {
    return { source, phase: "active", text: "searching…" };
  }
  if (state === "unavailable")
    return { source, phase: "off", text: "off on this server" };
  if (state === "loading" || state === "cold") {
    return { source, phase: "pending", text: "loading model…" };
  }
  return { source, phase: "pending", text: "starting…" };
};

/**
 * "captions 3 (12 ms) · paths 40 (8 ms)": the searches behind one kind. Cheap
 * to show and the quickest way to see which part was slow or found nothing.
 */
const partsDetail = (outcome: SearchSourceOutcome): string | undefined => {
  if (outcome.status === "skipped" || !outcome.parts) return undefined;
  const entries = Object.entries(outcome.parts) as [
    SearchSubSource,
    NonNullable<(typeof outcome.parts)[SearchSubSource]>,
  ][];
  const text = entries
    .flatMap(([part, partOutcome]) => {
      if (partOutcome.status === "skipped") return [];
      const name = PART_NAMES[part];
      if (partOutcome.status === "failed") return [`${name} left out`];
      const count = partOutcome.count ?? "done";
      return [
        partOutcome.ms === undefined
          ? `${name} ${count}`
          : `${name} ${count} (${formatMs(partOutcome.ms)})`,
      ];
    })
    .join(" · ");
  return text || undefined;
};

/**
 * A kind after the search answered, from its reported outcome. With no
 * per-kind report at all (an API that predates it), the search still
 * finished: say "done" rather than claim nothing was searched.
 */
export const rowAfterSearch = (
  source: SearchSource,
  outcome: SearchSourceOutcome | undefined,
  reported: boolean,
): Row => {
  if (!reported) return { source, phase: "done", text: "done" };
  if (!outcome || outcome.status === "skipped") {
    return { source, phase: "off", text: "not searched" };
  }
  const detail = partsDetail(outcome);
  if (outcome.status === "failed") {
    // Some of its searches still answered: say what they found.
    const found = outcome.count ? ` · ${formatCount(outcome.count)}` : "";
    return {
      source,
      phase: "failed",
      text: `${FAILURE_TEXT[outcome.reason]}${found}`,
      detail,
    };
  }
  const parts = [
    outcome.count === undefined ? "done" : formatCount(outcome.count),
    outcome.ms === undefined ? undefined : formatMs(outcome.ms),
  ].filter(Boolean);
  return { source, phase: "done", text: parts.join(" · "), detail };
};

/** The AI filters row: what the step did for the latest search. */
export const parseRowText = (parse: QueryParseStatus, enabled: boolean): string => {
  if (!enabled) return "off";
  switch (parse.state) {
    case "idle":
      return "on";
    case "running":
      return parse.slow ? "slow to answer…" : "working out filters…";
    case "done":
      return `${parse.filters === 1 ? "1 filter" : `${parse.filters} filters`} · ${formatMs(parse.ms)}`;
    case "fallback":
      return `${parseFallbackText(parse.reason, parse.ms)}, searched as typed`;
  }
};

/** Dot colour of the AI filters row. */
export const parsePhase = (parse: QueryParseStatus, enabled: boolean): Phase => {
  if (!enabled) return "off";
  if (isParseTrouble(parse)) return "failed";
  if (parse.state === "running") return "active";
  if (parse.state === "done") return "done";
  return "ready";
};
