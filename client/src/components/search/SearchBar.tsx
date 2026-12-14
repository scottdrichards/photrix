import { useEffect, useRef, useState } from "react";
import { Dismiss12Regular, Dismiss16Regular, Warning16Filled } from "@fluentui/react-icons";
import {
  type InterpretedFilterChip,
  type InterpretedPersonAlternative,
  type InterpretedSearchFilter,
} from "@photrix/filter-contract";
import { interpretSearchQuery, warmSearchModel } from "../../api/naturalLanguageSearch";
import { useFilter, type FilterState } from "../filter/FilterContext";
import { SearchInterpretationChips } from "./SearchInterpretationChips";
import css from "./SearchBar.module.css";
import { SearchStatusIcon } from "./SearchStatus";
import { isParseTrouble, parseFallbackText, type QueryParseStatus } from "./searchStatusRows";
import { readDefaultSearchSources, toFilterSources } from "./searchSourcePreferences";
import { readStorage, writeStorage } from "../../storage";

const SEARCH_EXAMPLES = [
  "sunset on the beach",
  "birthday cake with candles",
  "kids playing in the snow",
  "hiking in the mountains",
  "family at the dinner table",
  "dog at the park",
  "city lights at night",
  "flowers in bloom",
];

// Feedback #102: AI interpretation is on by default (that's the whole point
// of the feature — type a sentence, get a filter back) but some searches are
// better served by the plain per-modality vector search below it, so this is
// a persistent opt-out rather than a one-off toggle.
const AI_SEARCH_STORAGE_KEY = "photrix_ai_search_enabled";

const readAiSearchPreference = (): boolean => readStorage(AI_SEARCH_STORAGE_KEY) !== "false";

const writeAiSearchPreference = (enabled: boolean): void =>
  writeStorage(AI_SEARCH_STORAGE_KEY, String(enabled));

/**
 * Filter fields a query interpretation is allowed to touch. Snapshotting exactly
 * these before applying is what makes "Undo" and per-chip removal exact rather
 * than a guess at what the previous state was.
 */
const snapshotInterpretedFields = (state: FilterState): InterpretedSearchFilter => ({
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

const isPersonChip = (chip: InterpretedFilterChip): boolean =>
  chip.value !== undefined && PERSON_CHIP_FIELDS.has(chip.field);

/**
 * Whether the filter still carries what this chip added. Other controls (the
 * face filter panel, the date histogram) edit the same fields, so a chip can
 * be undone from outside the search bar (feedback #166).
 */
const isChipStillApplied = (
  chip: InterpretedFilterChip,
  filter: FilterState,
  previous: InterpretedSearchFilter,
): boolean => {
  if (chip.value !== undefined) {
    const key = chip.field === "faceClusterFilter" ? "faceClusterFilter" : "peopleInImageFilter";
    return (filter[key] ?? []).includes(chip.value);
  }
  if (chip.field === "path") {
    return filter.path !== previous.path || filter.includeSubfolders !== previous.includeSubfolders;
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
    .filter((word) => nameWords.has(word.toLowerCase().replace(/['’]s$|[^\p{L}\p{N}'’-]/gu, "")));
  return typed.length > 0
    ? typed.map((word) => word.replace(/['’]s$|[^\p{L}\p{N}'’-]/gu, "")).join(" ")
    : chip.label;
};

/**
 * Feedback #184: what a removed chip hands back to the free-text search. The
 * server says which typed words produced it ("christmas" for a December date);
 * the free-text chip itself has nothing to hand back.
 */
const textForChip = (query: string, chip: InterpretedFilterChip): string | undefined => {
  if (chip.field === "semanticQuery") return undefined;
  if (chip.sourceText) return chip.sourceText;
  return isPersonChip(chip) ? typedTermForChip(query, chip) : undefined;
};

/** Append `extra` to `text`, skipping words the text already has. */
const appendWords = (text: string | undefined, extra: string): string | undefined => {
  const have = new Set((text ?? "").toLowerCase().split(/\s+/).filter(Boolean));
  const added = extra.split(/\s+/).filter((word) => word && !have.has(word.toLowerCase()));
  return [text, ...added].filter(Boolean).join(" ") || undefined;
};

type ActiveInterpretation = {
  /** The query the user typed, kept so "Undo" can restore it verbatim. */
  query: string;
  chips: InterpretedFilterChip[];
  ignored: string[];
  /** Filter values from before the interpretation was applied. */
  previous: InterpretedSearchFilter;
};

/**
 * A new search starts from the user's default kinds of matching. Switching one
 * off in the status control during a search changes only that search, so the
 * next submit must put the defaults back (feedback #199 asked for the switches;
 * they now live in SearchStatusIcon rather than as a row of icons here).
 */
const sourcesForNewSearch = () => toFilterSources(readDefaultSearchSources());

/**
 * How long the AI filters may take before the bar says they are slow and
 * offers to search without them. A warm model answers well inside this; the
 * hard stop is the client deadline (INTERPRET_TIMEOUT_MS, 4 s).
 */
const SLOW_PARSE_MS = 1_500;

/**
 * Focusing the box or typing asks the server to load the AI filter model, so
 * a cold load (tens of seconds) happens while the user types rather than when
 * they press Enter. Debounced so a burst of keystrokes sends one request.
 */
const WARM_DEBOUNCE_MS = 300;

/** The free text is searched as text; the chips' own text is not. */
const withoutTextChips = (chips: InterpretedFilterChip[]): InterpretedFilterChip[] =>
  chips.filter((chip) => chip.field !== "semanticQuery");

export const SearchBar = () => {
  const { filter, setFilter } = useFilter();
  const query = filter.semanticQuery ?? "";
  const inputRef = useRef<HTMLInputElement>(null);
  const [exampleIdx, setExampleIdx] = useState(0);
  const [exampleVisible, setExampleVisible] = useState(true);
  const [isFocused, setIsFocused] = useState(false);
  // The input is uncontrolled; this mirrors whether it has text, for the X.
  const [hasText, setHasText] = useState(query !== "");
  const [interpretation, setInterpretation] = useState<ActiveInterpretation | null>(null);
  const [aiSearchEnabled, setAiSearchEnabled] = useState(readAiSearchPreference);
  // Where the model step of the latest submit is, for the status control.
  // isInterpreting is true from submit until the model answers (feedback #196).
  const [parseStatus, setParseStatus] = useState<QueryParseStatus>({ state: "idle" });
  const isInterpreting = parseStatus.state === "running";
  // The notice below the bar about a failed AI step can be dismissed; the
  // next search brings it back if it fails again.
  const [noticeDismissed, setNoticeDismissed] = useState(false);
  const slowTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const warmTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(
    () => () => {
      clearTimeout(slowTimer.current);
      clearTimeout(warmTimer.current);
    },
    [],
  );
  // Only the newest submit may apply an interpretation; an older, slower one
  // must never reach in and re-filter results the user has moved on from.
  const submitSeq = useRef(0);
  // The interpretation lands one round-trip after submit, and the snapshot it
  // reverts to has to be the filter as it is *then*, not as it was at submit.
  const filterRef = useRef(filter);
  filterRef.current = filter;
  const interpretationRef = useRef(interpretation);
  interpretationRef.current = interpretation;

  useEffect(() => {
    const id = setInterval(() => {
      setExampleVisible(false);
      setTimeout(() => {
        setExampleIdx((i) => (i + 1) % SEARCH_EXAMPLES.length);
        setExampleVisible(true);
      }, 500);
    }, 10000);
    return () => clearInterval(id);
  }, []);

  const hasActiveQuery = !!query || !!interpretation || isInterpreting;

  /** Set the box's text from code (the input is uncontrolled). */
  const setBoxText = (text: string) => {
    if (inputRef.current) inputRef.current.value = text;
    setHasText(text !== "");
  };

  /** The box shows whatever free text is still being searched for. */
  const showLeftoverQuery = (semanticQuery: string | undefined) => setBoxText(semanticQuery ?? "");

  /** Never awaited: the search itself must not wait on a warm-up. */
  const scheduleWarm = () => {
    if (!aiSearchEnabled) return;
    clearTimeout(warmTimer.current);
    warmTimer.current = setTimeout(warmSearchModel, WARM_DEBOUNCE_MS);
  };

  // Feedback #166: a derived filter removed from somewhere else (the face
  // filter panel) takes its chip with it, and once nothing derived is left the
  // box stops showing a query that is no longer being searched.
  useEffect(() => {
    if (!interpretation) return;
    const live = interpretation.chips.filter((chip) =>
      isChipStillApplied(chip, filter, interpretation.previous),
    );
    if (live.length === interpretation.chips.length) return;
    if (live.length > 0) {
      setInterpretation({ ...interpretation, chips: live });
      return;
    }
    setInterpretation(null);
    // Inline rather than showLeftoverQuery: only refs and state setters here.
    if (inputRef.current) inputRef.current.value = filter.semanticQuery ?? "";
    setHasText(!!filter.semanticQuery);
  }, [filter, interpretation]);

  /** Put every field an interpretation changed back the way it was. */
  const revertInterpretation = (
    active: ActiveInterpretation,
    overrides: Partial<FilterState> = {},
  ) => {
    setFilter((prev) => ({ ...prev, ...active.previous, ...overrides }));
    setInterpretation(null);
  };

  /** Run the typed text as a plain search, dropping any interpretation. */
  const searchAsTyped = (value: string, searchSources = sourcesForNewSearch()) => {
    const active = interpretationRef.current;
    if (active) revertInterpretation(active, { semanticQuery: value || undefined, searchSources });
    else setFilter({ semanticQuery: value || undefined, searchSources });
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const value = inputRef.current?.value.trim() ?? "";
    const seq = ++submitSeq.current;
    clearTimeout(slowTimer.current);
    setNoticeDismissed(false);

    const searchSources = sourcesForNewSearch();
    if (!value || !aiSearchEnabled) {
      // Nothing for the model to do: search as typed, straight away.
      setParseStatus({ state: "idle" });
      searchAsTyped(value, searchSources);
      return;
    }

    // Feedback #196: wait for the model before touching the filter. Running the
    // plain text search first and then swapping in the interpreted one made the
    // grid change twice, and the first answer was the wrong one. Whatever was on
    // screen stays until the one answer is ready, which is at most a few
    // seconds (INTERPRET_TIMEOUT_MS); past SLOW_PARSE_MS the bar says the model
    // is slow and offers to search without it.
    setParseStatus({ state: "running" });
    slowTimer.current = setTimeout(() => {
      if (seq === submitSeq.current) setParseStatus({ state: "running", slow: true });
    }, SLOW_PARSE_MS);
    const startedAt = performance.now();
    void interpretSearchQuery(value).then((result) => {
      // A newer submit, a clear or "search as typed" owns the filter now.
      if (seq !== submitSeq.current) return;
      clearTimeout(slowTimer.current);
      const ms = performance.now() - startedAt;
      const active = interpretationRef.current;

      // Never apply one that failed schema validation server-side
      // (`interpreted: false`): search the typed text, as without AI.
      if (!result.interpreted) {
        setParseStatus({ state: "fallback", ms, reason: result.reason });
        searchAsTyped(value, searchSources);
        return;
      }
      const chips = withoutTextChips(result.chips);
      setParseStatus({ state: "done", ms, filters: chips.length });

      // The newest interpretation replaces the previous one outright, so the
      // fields to snapshot and to revert to are those from before the first.
      const base = active ? { ...filterRef.current, ...active.previous } : filterRef.current;
      setInterpretation(
        chips.length > 0
          ? {
              query: value,
              chips,
              ignored: result.ignored,
              previous: snapshotInterpretedFields(base),
            }
          : null,
      );
      setFilter((prev) => ({
        ...prev,
        ...(active ? active.previous : {}),
        ...result.filter,
        // Absent in the payload means "no free text left over"; spreading alone
        // would leave the whole sentence as the CLIP query.
        semanticQuery: result.filter.semanticQuery,
        searchSources,
      }));
    });
  };

  /**
   * The user would rather not wait for a slow model: search the typed text
   * now. The model's answer, if it ever comes, is ignored.
   */
  const handleSkipParse = () => {
    if (parseStatus.state !== "running") return;
    submitSeq.current += 1;
    clearTimeout(slowTimer.current);
    setParseStatus({ state: "fallback", ms: 0, reason: "cancelled" });
    searchAsTyped(inputRef.current?.value.trim() ?? "");
  };

  const handleClear = () => {
    setBoxText("");
    submitSeq.current += 1;
    clearTimeout(slowTimer.current);
    setParseStatus({ state: "idle" });
    const searchSources = sourcesForNewSearch();
    if (interpretation)
      revertInterpretation(interpretation, { semanticQuery: undefined, searchSources });
    else setFilter({ semanticQuery: undefined, searchSources });
  };

  /**
   * Drop one derived filter, keeping the rest of the interpretation in place.
   * The words it came from go back into the free-text search (feedback #184):
   * "christmas lights" read as December, and removing that should leave a
   * search for christmas lights, not just "lights".
   */
  const handleRemoveChip = (chip: InterpretedFilterChip) => {
    const active = interpretation;
    if (!active) return;
    const extraText = textForChip(active.query, chip);
    const leftover = extraText ? appendWords(filter.semanticQuery, extraText) : filter.semanticQuery;

    const remaining = active.chips.filter(
      (candidate) =>
        candidate.field !== chip.field ||
        (chip.value !== undefined && candidate.value !== chip.value),
    );

    setFilter((prev) => {
      const next: FilterState = { ...prev };
      if (chip.value !== undefined) {
        // Array-valued field: take out just this entry, restore the pre-search
        // value once the last one goes.
        const key =
          chip.field === "faceClusterFilter"
            ? "faceClusterFilter"
            : "peopleInImageFilter";
        const kept = (prev[key] ?? []).filter((entry) => entry !== chip.value);
        next[key] = kept.length > 0 ? kept : active.previous[key];
      } else if (chip.field === "path") {
        next.path = active.previous.path;
        next.includeSubfolders = active.previous.includeSubfolders;
      } else {
        next[chip.field] = active.previous[chip.field] as never;
      }
      if (extraText) next.semanticQuery = leftover;
      return next;
    });

    setInterpretation(remaining.length > 0 ? { ...active, chips: remaining } : null);
    // With the last derived filter gone, the box shows what is still searched.
    if (remaining.length === 0 || extraText) showLeftoverQuery(leftover);
  };

  /**
   * Feedback #170: the typed name matched several people and the model picked
   * one. Swap the filter to the one the user meant; the chip they swapped away
   * from becomes an alternative, so the choice can be undone the same way.
   */
  const handleSwapPerson = (chip: InterpretedFilterChip, to: InterpretedPersonAlternative) => {
    const active = interpretation;
    if (!active || !isPersonChip(chip) || chip.value === undefined) return;
    const from = chip.value;
    const fromKey = chip.field as InterpretedPersonAlternative["field"];

    setFilter((prev) => {
      const next: FilterState = { ...prev };
      const without = (prev[fromKey] ?? []).filter((entry) => entry !== from);
      // Applying the interpretation replaced the field outright, so a field
      // only the swap target uses starts empty, not from the pre-search value.
      const target =
        to.field === fromKey
          ? without
          : active.chips.some((other) => other.field === to.field)
            ? (prev[to.field] ?? [])
            : [];
      if (to.field !== fromKey) {
        next[fromKey] = without.length > 0 ? without : active.previous[fromKey];
      }
      next[to.field] = target.includes(to.value) ? target : [...target, to.value];
      return next;
    });

    const swapped: InterpretedFilterChip = {
      ...to,
      alternatives: [
        { field: fromKey, label: chip.label, value: from },
        ...(chip.alternatives ?? []).filter(
          (other) => other.field !== to.field || other.value !== to.value,
        ),
      ],
    };
    setInterpretation({
      ...active,
      chips: active.chips.map((other) =>
        other.field === chip.field && other.value === from ? swapped : other,
      ),
    });
  };

  const handleUndoInterpretation = () => {
    if (!interpretation) return;
    setBoxText(interpretation.query);
    revertInterpretation(interpretation, { semanticQuery: interpretation.query });
  };

  // Emptying the box, the X inside it, or Escape on a filled box clears the
  // search.
  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== "Escape") return;
    if (inputRef.current?.value) {
      e.preventDefault();
      handleClear();
    } else inputRef.current?.blur();
  };

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setHasText(e.target.value !== "");
    scheduleWarm();
    if (e.target.value === "" && hasActiveQuery) handleClear();
  };

  const handleClearButton = () => {
    handleClear();
    inputRef.current?.focus();
  };

  const toggleAiSearch = () => {
    const next = !aiSearchEnabled;
    setAiSearchEnabled(next);
    writeAiSearchPreference(next);
    if (!next) {
      clearTimeout(slowTimer.current);
      setParseStatus({ state: "idle" });
      // A search still waiting on the model goes ahead without it.
      if (isInterpreting) {
        submitSeq.current += 1;
        searchAsTyped(inputRef.current?.value.trim() ?? "");
        return;
      }
      submitSeq.current += 1;
    }
    // Turning AI off mid-search shouldn't leave a stale AI-derived filter
    // behind — fall back to the originally-typed query exactly like "Undo"
    // does (not filter.semanticQuery, which by now holds only the leftover
    // free text the interpretation didn't consume).
    if (!next && interpretation) {
      setBoxText(interpretation.query);
      revertInterpretation(interpretation, { semanticQuery: interpretation.query });
    }
  };

  const parseTrouble = aiSearchEnabled && isParseTrouble(parseStatus);
  const showSlowNotice = parseStatus.state === "running" && parseStatus.slow === true;
  const showFallbackNotice =
    parseTrouble && parseStatus.state === "fallback" && !noticeDismissed;

  return (
    // Always a visible field: on phones it gets a full-width row of its own
    // in the header, so there is no collapsed icon-only mode to manage. Status,
    // the kinds of matching and the AI filter switch all live in the one
    // control at its start; the only thing after the input is its clear X,
    // and only while there is text to clear.
    <div className={css.searchWrapper}>
      <form
        className={css.searchBar}
        onSubmit={handleSubmit}
        role="search"
        aria-busy={isInterpreting}
      >
        <SearchStatusIcon
          parse={parseStatus}
          aiEnabled={aiSearchEnabled}
          onToggleAi={toggleAiSearch}
        />
        <div className={css.inputWrap}>
          <input
            ref={inputRef}
            className={css.input}
            type="search"
            placeholder=""
            defaultValue={query}
            aria-label="Search your photos"
            enterKeyHint="search"
            onKeyDown={handleKeyDown}
            onChange={handleChange}
            onFocus={() => {
              setIsFocused(true);
              scheduleWarm();
            }}
            onBlur={() => setIsFocused(false)}
          />
          {hasText && (
            <button
              type="button"
              className={css.clearButton}
              onClick={handleClearButton}
              // Keep focus (and a phone's keyboard) in the box.
              onMouseDown={(e) => e.preventDefault()}
              aria-label="Clear search"
              title="Clear search"
            >
              <Dismiss16Regular aria-hidden="true" />
            </button>
          )}
          {!hasActiveQuery && !hasText && !isFocused && (
            <span
              className={`${css.examplePlaceholder} ${exampleVisible ? css.examplePlaceholderVisible : ""}`}
              aria-hidden
            >
              e.g. &ldquo;{SEARCH_EXAMPLES[exampleIdx]}&rdquo;
            </span>
          )}
        </div>
      </form>

      {(showSlowNotice || showFallbackNotice || interpretation) && (
        <div className={css.below}>
          {showSlowNotice && (
            <div className={css.parseNotice} role="status" data-kind="slow">
              <Warning16Filled className={css.parseNoticeIcon} aria-hidden="true" />
              <span className={css.parseNoticeText}>AI filters are slow to answer…</span>
              <button type="button" className={css.parseNoticeAction} onClick={handleSkipParse}>
                Search as typed
              </button>
            </div>
          )}
          {showFallbackNotice && parseStatus.state === "fallback" && (
            <div className={css.parseNotice} role="status" data-kind="fallback">
              <Warning16Filled className={css.parseNoticeIcon} aria-hidden="true" />
              <span className={css.parseNoticeText}>
                AI filters not used ({parseFallbackText(parseStatus.reason, parseStatus.ms)}).
                Searching &ldquo;{query}&rdquo; as typed.
              </span>
              <button
                type="button"
                className={css.parseNoticeDismiss}
                onClick={() => setNoticeDismissed(true)}
                aria-label="Dismiss"
                title="Dismiss"
              >
                <Dismiss12Regular />
              </button>
            </div>
          )}
          {interpretation && (
            <SearchInterpretationChips
              query={interpretation.query}
              chips={interpretation.chips}
              remainingText={filter.semanticQuery}
              ignored={interpretation.ignored}
              onRemoveChip={handleRemoveChip}
              onSwapPerson={handleSwapPerson}
              onUndo={handleUndoInterpretation}
            />
          )}
        </div>
      )}
    </div>
  );
};
