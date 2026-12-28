import { findNearbyCity } from "./majorCities.ts";

/** What the label needs from each selected file. */
export type SelectionLabelFile = {
  mimeType?: string | null;
  dateTaken?: Date | number | string | null;
  created?: Date | number | string | null;
  locationLatitude?: number | null;
  locationLongitude?: number | null;
};

// Capture dates are stored as local wall-clock time written as if UTC, so
// formatting in UTC shows the date the photo was actually taken on.
const DATE_RANGE_FORMAT = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

const toTime = (value: SelectionLabelFile["dateTaken"]): number | null => {
  if (value == null) return null;
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? time : null;
};

const nounFor = (files: SelectionLabelFile[]): string => {
  const videos = files.filter((file) => file.mimeType?.startsWith("video/")).length;
  const one = files.length === 1;
  if (videos === files.length) return one ? "video" : "videos";
  if (videos === 0) return one ? "photo" : "photos";
  return "items";
};

/** "Jun 12 – 14, 2024", "Jun 12, 2024", or null when nothing is dated. */
export const selectionDateRange = (files: SelectionLabelFile[]): string | null => {
  const times = files
    .map((file) => toTime(file.dateTaken) ?? toTime(file.created))
    .filter((time): time is number => time !== null);
  if (times.length === 0) return null;
  const first = Math.min(...times);
  const last = Math.max(...times);
  // ICU puts thin and narrow no-break spaces around the dash; plain spaces
  // read the same and survive every link-preview renderer.
  return DATE_RANGE_FORMAT.formatRange(new Date(first), new Date(last)).replace(
    /[\u2009\u202f]/g,
    " ",
  );
};

/**
 * The city most of the geotagged files were taken near, or null. Named only
 * when it covers at least half of them, so a trip across three cities isn't
 * labelled with whichever came first.
 */
export const selectionPlace = (files: SelectionLabelFile[]): string | null => {
  const counts = new Map<string, number>();
  let geotagged = 0;
  for (const { locationLatitude: lat, locationLongitude: lon } of files) {
    if (typeof lat !== "number" || typeof lon !== "number") continue;
    geotagged++;
    const city = findNearbyCity(lat, lon);
    if (city) counts.set(city.name, (counts.get(city.name) ?? 0) + 1);
  }
  let best: [string, number] | null = null;
  for (const entry of counts) {
    if (!best || entry[1] > best[1]) best = entry;
  }
  return best && best[1] * 2 >= geotagged ? best[0] : null;
};

/** Long searches are cut: the title is a headline in link previews. */
const MAX_SEARCH_IN_LABEL = 60;

const quotedSearch = (search: string | undefined): string | null => {
  const text = search?.replace(/\s+/g, " ").trim();
  if (!text) return null;
  return text.length > MAX_SEARCH_IN_LABEL
    ? `“${text.slice(0, MAX_SEARCH_IN_LABEL - 1).trimEnd()}…”`
    : `“${text}”`;
};

/**
 * A selection link's title, from what is known about its files and the search
 * they were picked from rather than a model call:
 * "12 photos · “beach day” · Jun 12 – 14, 2024 · Los Angeles".
 */
export const selectionLabel = (files: SelectionLabelFile[], search?: string): string =>
  [
    `${files.length.toLocaleString("en-US")} ${nounFor(files)}`,
    quotedSearch(search),
    selectionDateRange(files),
    selectionPlace(files),
  ]
    .filter(Boolean)
    .join(" · ");
