import { useState } from "react";
import type { DateRangeSelection } from "@photrix/filter-contract";
import { cx } from "../../cx";
import css from "./DateHistogram.module.css";
import { endOfDay, parseDateInputValue, startOfDay, toDateInputValue } from "./dateAxis";

const DAY_MS = 24 * 60 * 60 * 1000;

const wholeYear = (year: number) => ({
  start: new Date(year, 0, 1).getTime(),
  end: endOfDay(new Date(year, 11, 31).getTime()),
});

type DateRangeControlsProps = {
  value: DateRangeSelection | null;
  /** The library's first and last dates, for the bound a single field leaves open. */
  minDate: number | null;
  maxDate: number | null;
  onChange: (range: DateRangeSelection) => void;
};

/**
 * Exact dates for the date filter: From and To fields (the phone's own date
 * picker) and a few common ranges, beside the histogram, which only picks
 * whole bars. Both fields cover whole days, To up to its last millisecond.
 */
export const DateRangeControls = ({ value, minDate, maxDate, onChange }: DateRangeControlsProps) => {
  // What a field holds while a date is half typed. Controlled from the filter
  // alone, the field would be set back on every keystroke that isn't a date yet.
  const [draft, setDraft] = useState<{ start?: string; end?: string }>({});
  const setDraftField = (bound: "start" | "end", text: string | undefined) =>
    setDraft((d) => (bound === "start" ? { ...d, start: text } : { ...d, end: text }));
  const now = Date.now();
  const thisYear = new Date(now).getFullYear();
  const presets = [
    { label: "Last 30 days", range: { start: startOfDay(now - 29 * DAY_MS), end: endOfDay(now) } },
    { label: "This year", range: wholeYear(thisYear) },
    { label: String(thisYear - 1), range: wholeYear(thisYear - 1) },
  ];

  const setBound = (bound: "start" | "end", input: string) => {
    const day = parseDateInputValue(input);
    if (day === null) {
      // A cleared or half-typed field leaves the filter as it is; Clear removes it.
      setDraftField(bound, input);
      return;
    }
    setDraftField(bound, undefined);
    // With no range yet, the other bound is the library's first or last date.
    const start = bound === "start" ? day : (value?.start ?? Math.min(day, minDate ?? day));
    const end =
      bound === "end" ? endOfDay(day) : (value?.end ?? Math.max(endOfDay(day), maxDate ?? 0));
    // A From after the To, or a To before the From, narrows to that one day.
    onChange(start <= end ? { start, end } : { start: day, end: endOfDay(day) });
  };

  const field = (bound: "start" | "end", label: string) => (
    <label className={css.field}>
      <span>{label}</span>
      <input
        type="date"
        className="input"
        value={draft[bound] ?? (value ? toDateInputValue(value[bound]) : "")}
        onChange={(e) => setBound(bound, e.target.value)}
        onBlur={() => setDraftField(bound, undefined)}
      />
    </label>
  );

  return (
    <>
      <div className={css.fields}>
        {field("start", "From")}
        {field("end", "To")}
      </div>
      <div className={css.presets} role="group" aria-label="Quick date ranges">
        {presets.map(({ label, range }) => {
          const active = value?.start === range.start && value?.end === range.end;
          return (
            <button
              key={label}
              type="button"
              className={cx("btn btn-sm", active && "btn-primary")}
              aria-pressed={active}
              onClick={() => onChange(range)}
            >
              {label}
            </button>
          );
        })}
      </div>
    </>
  );
};
