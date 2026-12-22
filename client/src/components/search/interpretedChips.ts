import type {
  InterpretedFilterChip,
  InterpretedSearchFilter,
} from "@photrix/filter-contract";
import type { FilterState } from "../filter/FilterContext";

/**
 * Filter fields a query interpretation is allowed to touch. Snapshotting exactly
 * these before applying is what makes "Undo" and per-chip removal exact rather
 * than a guess at what the previous state was.
 */
export const snapshotInterpretedFields = (
  state: FilterState,
): InterpretedSearchFilter => ({
  path: state.path,
  includeSubfolders: state.includeSubfolders,
  mediaTypeFilter: state.mediaTypeFilter,
  peopleInImageFilter: state.peopleInImageFilter,
  faceClusterFilter: state.faceClusterFilter,
  ratingFilter: state.ratingFilter,
  dateRange: state.dateRange,
  semanticQuery: state.semanticQuery,
});

const PERSON_CHIP_FIELDS = new Set(["faceClusterFilter", "peopleInImageFilter"]);

export const isPersonChip = (chip: InterpretedFilterChip): boolean =>
  chip.value !== undefined && PERSON_CHIP_FIELDS.has(chip.field);

/**
 * Whether the filter still carries what this chip added. Other controls (the
 * face filter panel, the date histogram) edit the same fields, so a chip can
 * be undone from outside the search bar (feedback #166).
 */
export const isChipStillApplied = (
  chip: InterpretedFilterChip,
  filter: FilterState,
  previous: InterpretedSearchFilter,
): boolean => {
  if (chip.value !== undefined) {
    const key =
      chip.field === "faceClusterFilter" ? "faceClusterFilter" : "peopleInImageFilter";
    return (filter[key] ?? []).includes(chip.value);
  }
  if (chip.field === "path") {
    return (
      filter.path !== previous.path ||
      filter.includeSubfolders !== previous.includeSubfolders
    );
  }
  const field = chip.field as keyof InterpretedSearchFilter;
  return JSON.stringify(filter[field]) !== JSON.stringify(previous[field]);
};

/**
 * The words of the typed query that named this person: "rachel" for a chip
 * labelled "Rachel Johnson Shepherd". Falls back to the label itself. Only
 * needed when the server didn't say which words a chip came from.
 */
const typedTermForChip = (query: string, chip: InterpretedFilterChip): string => {
  const nameWords = new Set(chip.label.toLowerCase().split(/\s+/).filter(Boolean));
  const typed = query
    .split(/\s+/)
    .filter((word) =>
      nameWords.has(word.toLowerCase().replace(/['’]s$|[^\p{L}\p{N}'’-]/gu, "")),
    );
  return typed.length > 0
    ? typed.map((word) => word.replace(/['’]s$|[^\p{L}\p{N}'’-]/gu, "")).join(" ")
    : chip.label;
};

/**
 * Feedback #184: what a removed chip hands back to the free-text search. The
 * server says which typed words produced it ("christmas" for a December date);
 * the free-text chip itself has nothing to hand back.
 */
export const textForChip = (
  query: string,
  chip: InterpretedFilterChip,
): string | undefined => {
  if (chip.field === "semanticQuery") return undefined;
  if (chip.sourceText) return chip.sourceText;
  return isPersonChip(chip) ? typedTermForChip(query, chip) : undefined;
};

/** Append `extra` to `text`, skipping words the text already has. */
export const appendWords = (
  text: string | undefined,
  extra: string,
): string | undefined => {
  const have = new Set((text ?? "").toLowerCase().split(/\s+/).filter(Boolean));
  const added = extra
    .split(/\s+/)
    .filter((word) => word && !have.has(word.toLowerCase()));
  return [text, ...added].filter(Boolean).join(" ") || undefined;
};

/** The free text is searched as text; the chips' own text is not. */
export const withoutTextChips = (
  chips: InterpretedFilterChip[],
): InterpretedFilterChip[] => chips.filter((chip) => chip.field !== "semanticQuery");
