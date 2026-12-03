import { useSyncExternalStore } from "react";
import { SEARCH_SOURCES, type SearchSource } from "@photrix/filter-contract";
import { attemptSync } from "../../result";
import { readStorage, writeStorage } from "../../storage";

/**
 * The kinds of matching a new search starts with. Switched in the search status
 * control while no search is running, and kept across searches and reloads.
 * Switching one off *during* a search only changes that search (the filter's
 * `searchSources`); the next search starts from these again.
 *
 * Stored as the sources turned *off*, so a kind of matching added in a later
 * release starts on rather than silently missing from every search.
 */
const STORAGE_KEY = "photrix_search_sources_off";

/**
 * Before the five kinds of matching merged into two, this key listed the old
 * ones. A kind stays off only if every old source it absorbed was off: turning
 * off just "audio" never meant "no semantic search".
 */
const LEGACY_PARTS: Record<SearchSource, readonly string[]> = {
  semantic: ["image", "audio"],
  text: ["transcript", "caption", "metadata"],
};

const isOff = (source: SearchSource, off: readonly unknown[]): boolean =>
  off.includes(source) || LEGACY_PARTS[source].every((legacy) => off.includes(legacy));

const parse = (raw: string | null): SearchSource[] => {
  if (!raw) return [...SEARCH_SOURCES];
  // A hand-edited or corrupt value means every source on.
  const parsed = attemptSync((): unknown => JSON.parse(raw));
  if (!parsed.ok || !Array.isArray(parsed.value)) return [...SEARCH_SOURCES];
  const off: unknown[] = parsed.value;
  const on = SEARCH_SOURCES.filter((source) => !isOff(source, off));
  // Search needs at least one source; a value that turns them all off is junk.
  return on.length > 0 ? on : [...SEARCH_SOURCES];
};

/** Rewrite a legacy value in the current form, so the mapping runs once. */
const migrate = (raw: string | null, sources: readonly SearchSource[]): string | null => {
  if (!raw) return raw;
  const parsed = attemptSync((): unknown => JSON.parse(raw));
  if (!parsed.ok || !Array.isArray(parsed.value)) return raw;
  const values: unknown[] = parsed.value;
  const legacy = values.some(
    (value) => !(SEARCH_SOURCES as readonly unknown[]).includes(value),
  );
  if (!legacy) return raw;
  const next = JSON.stringify(
    SEARCH_SOURCES.filter((source) => !sources.includes(source)),
  );
  writeStorage(STORAGE_KEY, next);
  return next;
};

let cachedRaw: string | null | undefined;
let cachedSources: readonly SearchSource[] = SEARCH_SOURCES;
const listeners = new Set<() => void>();

/** Sources a new search uses, in SEARCH_SOURCES order. Never empty. */
export const readDefaultSearchSources = (): readonly SearchSource[] => {
  const raw = readStorage(STORAGE_KEY);
  // useSyncExternalStore needs the same array back until the value changes.
  if (raw !== cachedRaw) {
    cachedSources = parse(raw);
    cachedRaw = migrate(raw, cachedSources);
  }
  return cachedSources;
};

export const writeDefaultSearchSources = (sources: readonly SearchSource[]): void => {
  const off = SEARCH_SOURCES.filter((source) => !sources.includes(source));
  writeStorage(STORAGE_KEY, JSON.stringify(off));
  listeners.forEach((listener) => listener());
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const useDefaultSearchSources = (): readonly SearchSource[] =>
  useSyncExternalStore(subscribe, readDefaultSearchSources, readDefaultSearchSources);

/**
 * The filter's `searchSources` for a set of sources: `undefined` when every
 * source is on, which keeps `sources=` out of the URL in the common case.
 */
export const toFilterSources = (
  sources: readonly SearchSource[],
): SearchSource[] | undefined =>
  sources.length >= SEARCH_SOURCES.length
    ? undefined
    : SEARCH_SOURCES.filter((source) => sources.includes(source));

/**
 * `sources` with `source` switched. Null when that would leave nothing to
 * search with: the last source stays on.
 */
export const toggleSearchSource = (
  sources: readonly SearchSource[],
  source: SearchSource,
): SearchSource[] | null => {
  const next = sources.includes(source)
    ? sources.filter((s) => s !== source)
    : SEARCH_SOURCES.filter((s) => sources.includes(s) || s === source);
  return next.length > 0 ? next : null;
};
