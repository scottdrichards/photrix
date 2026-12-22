import { useEffect, useId, useRef, useState } from "react";
import {
  Add12Regular,
  ArrowClockwise16Regular,
  CheckmarkCircle16Regular,
  Dismiss12Regular,
  ImageSparkle24Regular,
  Search20Regular,
  Sparkle16Filled,
  Sparkle24Regular,
  TextDescription24Regular,
  Warning16Filled,
} from "@fluentui/react-icons";
import { SEARCH_SOURCES } from "@photrix/filter-contract";
import {
  fetchSearchStatus,
  type SearchModelState,
  type SearchSource,
} from "../../api";
import { useFilter } from "../filter/FilterContext";
import { useSearchActivity } from "./searchActivity";
import {
  toFilterSources,
  toggleSearchSource,
  useDefaultSearchSources,
  writeDefaultSearchSources,
} from "./searchSourcePreferences";
import { logFailure } from "../../logFailure";
import {
  isParseTrouble,
  parsePhase,
  parseRowText,
  rowAfterSearch,
  rowWhileSearching,
  type QueryParseStatus,
  type Row,
} from "./searchStatusRows";
import { SourceRing } from "./SourceRing";
import css from "./SearchStatus.module.css";

const SOURCE_NAMES: Record<SearchSource, string> = {
  semantic: "Semantic",
  text: "Text",
};

/** What each kind covers, under its name in the popover. */
const SOURCE_DESCRIPTIONS: Record<SearchSource, string> = {
  semantic: "what the picture and sound look like",
  text: "names, tags, captions, transcripts, folders",
};

const SOURCE_ICONS: Record<SearchSource, React.ReactNode> = {
  semantic: <ImageSparkle24Regular fontSize={14} />,
  text: <TextDescription24Regular fontSize={14} />,
};

const POLL_MS = 1_000;
/** Stop waiting for a model to finish loading after a failed search. */
const MAX_RECOVERY_POLL_MS = 120_000;

/**
 * Poll /api/search/status while `active`. Returns the latest per-source model
 * states, or null before the first answer (or when polling is off). A failed
 * poll is logged and the next one retries: this is a hint, never a reason to
 * break search.
 */
const useSearchModelStates = (
  active: boolean,
): Partial<Record<SearchSource, SearchModelState>> | null => {
  const [states, setStates] =
    useState<Partial<Record<SearchSource, SearchModelState>> | null>(null);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = () => {
      fetchSearchStatus(controller.signal)
        .then((next) => setStates(next))
        .catch((error: unknown) => {
          // Disposal aborts with a string reason, which isAbort doesn't recognise.
          if (!controller.signal.aborted) {
            logFailure("search.status.failed", "Could not read search status")(error);
          }
        })
        .finally(() => {
          if (!controller.signal.aborted) timer = setTimeout(poll, POLL_MS);
        });
    };
    poll();
    return () => {
      controller.abort("disposed");
      clearTimeout(timer);
    };
  }, [active]);

  return states;
};

/**
 * The search bar's one control (feedback #143, reworked): status, switches and
 * the AI filter step, behind a single icon at the start of the bar.
 *
 * The icon summarises the current search: a magnifier when idle with
 * everything on, a ring that fills while it runs, a check when every kind of
 * matching answered, a warning when one was left out. When a kind is switched
 * off it shows a ring with a gap instead (a tick inside once finished), so a
 * narrowed search never looks like a full one. While the AI filters are being
 * worked out it shows a pulsing sparkle, amber once the model is slow; when the
 * AI filters failed it carries an amber badge.
 *
 * Hovering, focusing or tapping it lists both kinds with their state, time,
 * match count and the searches behind them, plus the AI filter step. Each has
 * a switch: a kind's switch changes the running search only (and re-runs it),
 * or with no search running sets what every new search uses; the AI switch is
 * always a lasting preference.
 */
export const SearchStatusIcon = ({
  parse = { state: "idle" },
  aiEnabled = true,
  onToggleAi,
}: {
  parse?: QueryParseStatus;
  /** Whether new searches ask the model for filters. */
  aiEnabled?: boolean;
  /** Flip the AI filter preference. Without it the AI row has no switch. */
  onToggleAi?: () => void;
}) => {
  const { active, searching, outcome, retry } = useSearchActivity();
  const { filter, setFilter } = useFilter();
  const defaults = useDefaultSearchSources();
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const popoverId = useId();

  // A running search is edited for itself only; otherwise the defaults are.
  const editingSearch = active;
  const enabled: readonly SearchSource[] = editingSearch
    ? (filter.searchSources ?? SEARCH_SOURCES)
    : defaults;
  const partial = enabled.length < SEARCH_SOURCES.length;

  const failed =
    !active || searching
      ? []
      : enabled.filter((source) => outcome?.[source]?.status === "failed");
  const awaitingModel = failed.filter((source) => {
    const o = outcome?.[source];
    return o?.status === "failed" && o.reason === "loading";
  });

  // After a partial result, keep watching until the missing model is ready,
  // but not forever, in case it never comes back.
  const [recoveryExpired, setRecoveryExpired] = useState(false);
  useEffect(() => {
    setRecoveryExpired(false);
    if (awaitingModel.length === 0) return;
    const timer = setTimeout(() => setRecoveryExpired(true), MAX_RECOVERY_POLL_MS);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [outcome]);

  const states = useSearchModelStates(
    active && (searching || (!recoveryExpired && awaitingModel.length > 0)),
  );
  const nowReady =
    awaitingModel.length > 0 && awaitingModel.every((source) => states?.[source] === "ready");

  // A tap outside closes a pinned popover.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!wrapperRef.current?.contains(event.target as Node)) {
        setOpen(false);
        setPinned(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  const rows: Row[] = SEARCH_SOURCES.map((source) => {
    if (!enabled.includes(source)) {
      const text = !editingSearch
        ? "off for every search"
        : defaults.includes(source)
          ? "off for this search"
          : "off (your default)";
      return { source, phase: "off", text };
    }
    if (!active) return { source, phase: "ready", text: "on" };
    return searching
      ? rowWhileSearching(source, states?.[source])
      : rowAfterSearch(source, outcome?.[source], outcome !== null);
  });
  const anyLoadingModel = active && searching && rows.some((row) => row.text === "loading model…");
  const parsing = aiEnabled && parse.state === "running";
  const parseTrouble = aiEnabled && isParseTrouble(parse);
  const parseText = parseRowText(parse, aiEnabled);

  const onCount = `${enabled.length} of ${SEARCH_SOURCES.length} kinds of matching on`;
  const summary = parsing
    ? parse.slow
      ? "AI filters are slow to answer"
      : "Working out filters"
    : !active
      ? partial
        ? `Search uses ${onCount}`
        : "Search uses every kind of matching"
      : searching
        ? "Searching"
        : failed.length > 0
          ? `${failed.length === 1 ? "1 kind" : `${failed.length} kinds`} of matching left out`
          : outcome
            ? partial
              ? `Done, ${onCount}`
              : "Every kind of matching answered"
            : "Search finished";
  // The AI trouble is said in the label too, so it is never only a colour.
  const label = parseTrouble && !parsing ? `${summary}; AI filters not used` : summary;

  let glyph: React.ReactNode;
  if (parsing) glyph = <Sparkle16Filled className={css.parseGlyph} />;
  else if (active && searching) glyph = <SourceRing phases={rows} spinning={!partial} />;
  else if (failed.length > 0) glyph = <Warning16Filled className={css.warning} />;
  else if (active && !partial) glyph = <CheckmarkCircle16Regular className={css.ok} />;
  else if (!active && !partial) glyph = <Search20Regular className={css.idleGlyph} />;
  else glyph = <SourceRing phases={rows} spinning={false} check={active} />;

  const state = parsing
    ? "parsing"
    : !active
      ? "idle"
      : searching
        ? "searching"
        : failed.length > 0
          ? "failed"
          : "done";

  const toggle = (source: SearchSource) => {
    const next = toggleSearchSource(enabled, source);
    if (!next) return;
    if (editingSearch) setFilter({ searchSources: toFilterSources(next) });
    else writeDefaultSearchSources(next);
  };

  const differsFromDefault =
    editingSearch &&
    (enabled.length !== defaults.length || enabled.some((source) => !defaults.includes(source)));

  const close = () => {
    setOpen(false);
    setPinned(false);
  };

  return (
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions -- hover mirrors the button, which is the real control; Escape bubbles up from the button and popover
    <div
      ref={wrapperRef}
      className={css.wrapper}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => {
        if (!pinned) setOpen(false);
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") close();
      }}
    >
      <button
        type="button"
        className={css.iconButton}
        data-state={state}
        data-partial={partial || undefined}
        data-ready={nowReady || undefined}
        data-parse-slow={(parsing && parse.slow) || undefined}
        data-parse-trouble={(parseTrouble && !parsing) || undefined}
        aria-label={`Search status: ${label}`}
        aria-expanded={open}
        aria-controls={popoverId}
        onClick={() => {
          // Touch has no hover, so a tap pins the details open; a second tap
          // closes them.
          if (pinned) close();
          else {
            setOpen(true);
            setPinned(true);
          }
        }}
        onFocus={() => setOpen(true)}
        onBlur={(event) => {
          if (!pinned && !wrapperRef.current?.contains(event.relatedTarget as Node)) setOpen(false);
        }}
      >
        {glyph}
        {parseTrouble && !parsing && <span className={css.troubleBadge} aria-hidden="true" />}
      </button>
      {open && (
        <div
          id={popoverId}
          className={css.popover}
          onBlur={(event) => {
            if (!pinned && !wrapperRef.current?.contains(event.relatedTarget as Node)) {
              setOpen(false);
            }
          }}
        >
          <div className={css.title} role="status" aria-live="polite">
            {summary}
          </div>
          <ul className={css.rows}>
            {rows.map((row) => {
              const isOn = enabled.includes(row.source);
              const isLast = isOn && enabled.length === 1;
              const name = SOURCE_NAMES[row.source];
              const scope = editingSearch ? "for this search" : "for every search";
              return (
                <li key={row.source} className={css.row} data-phase={row.phase}>
                  <span className={css.dot} data-phase={row.phase} aria-hidden="true" />
                  {SOURCE_ICONS[row.source]}
                  <span className={css.name} title={SOURCE_DESCRIPTIONS[row.source]}>
                    {name}
                  </span>
                  <span className={css.text}>{row.text}</span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={isOn}
                    className={css.sourceSwitch}
                    disabled={isLast}
                    aria-label={`${name} matching ${scope}`}
                    title={
                      isLast
                        ? "One kind of matching has to stay on"
                        : `${isOn ? "Turn off" : "Turn on"} ${scope}`
                    }
                    onClick={() => toggle(row.source)}
                  >
                    {isOn ? <Dismiss12Regular /> : <Add12Regular />}
                  </button>
                  <span className={css.detail}>{row.detail ?? SOURCE_DESCRIPTIONS[row.source]}</span>
                </li>
              );
            })}
            <li className={`${css.row} ${css.aiRow}`} data-phase={parsePhase(parse, aiEnabled)}>
              <span
                className={css.dot}
                data-phase={parsePhase(parse, aiEnabled)}
                aria-hidden="true"
              />
              <Sparkle24Regular fontSize={14} />
              <span className={css.name}>AI filters</span>
              <span className={css.text}>{parseText}</span>
              {onToggleAi && (
                <button
                  type="button"
                  role="switch"
                  aria-checked={aiEnabled}
                  className={css.sourceSwitch}
                  aria-label="AI filters for every search"
                  title={`${aiEnabled ? "Turn off" : "Turn on"} AI filters for every search`}
                  onClick={onToggleAi}
                >
                  {aiEnabled ? <Dismiss12Regular /> : <Add12Regular />}
                </button>
              )}
              <span className={css.detail}>
                people, places, dates and folders read from what you type
              </span>
            </li>
          </ul>
          {anyLoadingModel && (
            <div className={css.hint}>A model that isn&apos;t loaded can take up to 15 s.</div>
          )}
          <div className={css.hint}>
            {editingSearch
              ? "Switching a kind off changes this search only."
              : "Changes here apply to every search."}
          </div>
          {differsFromDefault && (
            <button
              type="button"
              className={css.linkButton}
              onClick={() => writeDefaultSearchSources(enabled)}
            >
              Use these for every search
            </button>
          )}
          {failed.length > 0 && retry && (
            <div className={css.retryRow}>
              <span className={css.hint}>
                {awaitingModel.length === 0
                  ? "Retry to try again."
                  : nowReady
                    ? "Ready now. Retry to include them."
                    : recoveryExpired
                      ? "Still not ready."
                      : "Waiting for the model to finish loading…"}
              </span>
              <button
                type="button"
                className={css.retry}
                data-ready={nowReady || undefined}
                onClick={() => {
                  close();
                  retry();
                }}
              >
                <ArrowClockwise16Regular /> Retry
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
