import type {
  ClientFilterState,
  InterpretedFilterChip,
  InterpretedSearchFilter,
} from "@photrix/filter-contract";
import { attemptSync } from "./result";

/** A typed search the AI step turned into filters, as the search bar shows it. */
export type ActiveInterpretation = {
  /** The query the user typed, kept so "Undo" can restore it verbatim. */
  query: string;
  chips: InterpretedFilterChip[];
  ignored: string[];
  /** Filter values from before the interpretation was applied. */
  previous: InterpretedSearchFilter;
};

/** The filters a chip can stand for; the leftover free text has no chip. */
const CHIP_FIELDS = [
  "path",
  "mediaTypeFilter",
  "peopleInImageFilter",
  "faceClusterFilter",
  "ratingFilter",
  "dateRange",
] as const;

/**
 * The `chips=` URL param: what each chip shows and which filter it set. The
 * filters themselves have their own params. People the typed name could also have
 * meant are left out, since a shared link would name them to its visitors.
 */
export const serializeChips = (chips: InterpretedFilterChip[]): string =>
  JSON.stringify(
    chips.map(({ field, label, value, sourceText }) => ({ field, label, value, sourceText })),
  );

const isOptionalText = (value: unknown): value is string | undefined =>
  value === undefined || typeof value === "string";

const parseChip = (raw: unknown): InterpretedFilterChip | null => {
  if (typeof raw !== "object" || raw === null) return null;
  const { field: rawField, label, value, sourceText } = raw as Record<string, unknown>;
  const field = CHIP_FIELDS.find((known) => known === rawField);
  if (!field || typeof label !== "string") return null;
  if (!isOptionalText(value) || !isOptionalText(sourceText)) return null;
  return {
    field,
    label,
    ...(value === undefined ? {} : { value }),
    ...(sourceText === undefined ? {} : { sourceText }),
  };
};

/**
 * The search as it was typed, read back from a URL: a refresh, or a share link's
 * first page. `filter` is the state the same URL describes. What the filters were
 * before the search isn't in the URL, so undoing it clears what its chips set and
 * keeps everything else.
 */
export const parseInterpretation = (
  asked: string | null,
  rawChips: string | null,
  filter: ClientFilterState,
): ActiveInterpretation | null => {
  const query = asked?.trim();
  if (!query || !rawChips) return null;
  const parsed = attemptSync(() => JSON.parse(rawChips) as unknown);
  if (!parsed.ok || !Array.isArray(parsed.value)) return null;
  const chips = parsed.value.map(parseChip).filter((chip) => chip !== null);
  if (chips.length === 0) return null;

  const setByChip = (field: InterpretedFilterChip["field"]) =>
    chips.some((chip) => chip.field === field);
  const withoutChipValues = (field: "faceClusterFilter" | "peopleInImageFilter") => {
    const kept = filter[field]?.filter(
      (entry) => !chips.some((chip) => chip.field === field && chip.value === entry),
    );
    return setByChip(field) && !kept?.length ? undefined : (kept ?? filter[field]);
  };
  return {
    query,
    chips,
    ignored: [],
    previous: {
      path: setByChip("path") ? "" : filter.path,
      includeSubfolders: setByChip("path") ? true : filter.includeSubfolders,
      mediaTypeFilter: setByChip("mediaTypeFilter") ? "all" : filter.mediaTypeFilter,
      peopleInImageFilter: withoutChipValues("peopleInImageFilter"),
      faceClusterFilter: withoutChipValues("faceClusterFilter"),
      ratingFilter: setByChip("ratingFilter") ? undefined : filter.ratingFilter,
      dateRange: setByChip("dateRange") ? undefined : filter.dateRange,
      semanticQuery: undefined,
    },
  };
};
