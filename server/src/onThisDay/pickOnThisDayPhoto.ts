import type { IndexDatabase } from "../indexDatabase/indexDatabase.ts";
import type { FilterElement } from "../indexDatabase/indexDatabase.type.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const FINALISTS = 10;

type Library = Pick<IndexDatabase, "queryFiles"> & {
  stats: Pick<IndexDatabase["stats"], "getDateRange">;
  maintenance: Pick<IndexDatabase["maintenance"], "getDefaultExclusionFilter">;
  faceClusters: Pick<IndexDatabase["faceClusters"], "queryFaceClusters">;
};

/**
 * Relative paths, among the photos matching `filter`, that contain a face the
 * owner has named. Skipped (empty) when `needed` is false.
 */
const namedPeoplePhotos = async (
  database: Library,
  filter: FilterElement,
  needed: boolean,
): Promise<Set<string>> => {
  if (!needed) return new Set();
  const { clusters } = await database.faceClusters.queryFaceClusters({ filter });
  // Cluster ids read "person-<n>"; a faceCluster condition wants the number.
  const ids = clusters
    .filter((cluster) => cluster.name)
    .map((cluster) => Number(cluster.id.replace("person-", "")))
    .filter(Number.isFinite);
  if (ids.length === 0) return new Set();
  // One condition per person: several in a single faceCluster means "all of them".
  const { items } = await database.queryFiles({
    filter: {
      operation: "and",
      conditions: [
        filter,
        { operation: "or", conditions: ids.map((faceCluster) => ({ faceCluster })) },
      ],
    },
    metadata: [],
  });
  return new Set(items.map((item) => item.folder + item.fileName));
};

/**
 * Photos taken on `date`'s month and day in an earlier year, as relativePaths
 * in random order, best first: up to ten of the highest star rating, preferring
 * the best faces. Empty when there are none. Screenshots, videos and whatever
 * the owner hides by default never qualify. Neither does an image with no camera
 * make or model and no named person: a flyer or text graphic saved from Messages
 * or the web (the same rule as the Python pickers' `pick_rules.py`).
 */
export const pickOnThisDayPhotos = async (
  database: Library,
  date: string,
): Promise<string[]> => {
  const [year, month, day] = date.split("-").map(Number);
  const { minDate } = await database.stats.getDateRange({});
  if (!minDate) return [];
  const firstYear = minDate.getUTCFullYear();
  // dateTaken is the camera's wall clock stored as if it were UTC, so a UTC day
  // is the day on the photo. 29 February only exists in leap years.
  const days = Array.from({ length: Math.max(0, year - firstYear) }, (_, i) =>
    Date.UTC(firstYear + i, month - 1, day),
  ).filter((start) => new Date(start).getUTCDate() === day);
  if (days.length === 0) return [];

  const hidden = await database.maintenance.getDefaultExclusionFilter();
  const onTheseDays: FilterElement = {
    operation: "and",
    conditions: [
      {
        operation: "or",
        conditions: days.map((start) => ({
          dateTaken: { min: new Date(start), max: new Date(start + DAY_MS - 1) },
        })),
      },
      { mimeType: { startsWith: "image/" } },
      ...(hidden ? [{ operation: "not" as const, conditions: [hidden] }] : []),
    ],
  };
  const { items } = await database.queryFiles<
    ["rating", "photoQualityScore", "isScreenCapture", "cameraMake", "cameraModel"]
  >({
    filter: onTheseDays,
    metadata: [
      "rating",
      "photoQualityScore",
      "isScreenCapture",
      "cameraMake",
      "cameraModel",
    ],
    sort: { field: "rating", direction: "desc" },
  });
  const noCamera = (item: (typeof items)[number]) =>
    item.cameraMake == null && item.cameraModel == null;
  const named = await namedPeoplePhotos(database, onTheseDays, items.some(noCamera));
  const photos = items
    .filter((item) => !item.isScreenCapture)
    .filter((item) => !noCamera(item) || named.has(item.folder + item.fileName))
    .sort(
      (a, b) =>
        (b.rating ?? 0) - (a.rating ?? 0) ||
        (b.photoQualityScore ?? -1) - (a.photoQualityScore ?? -1),
    );
  const finalists = photos
    .filter((photo) => (photo.rating ?? 0) === (photos[0].rating ?? 0))
    .slice(0, FINALISTS);
  // Fisher-Yates: every finalist equally likely to come first.
  for (let i = finalists.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [finalists[i], finalists[j]] = [finalists[j], finalists[i]];
  }
  return finalists.map((photo) => photo.folder + photo.fileName);
};

/** One photo from `pickOnThisDayPhotos`, or null when there is none. */
export const pickOnThisDayPhoto = async (
  database: Library,
  date: string,
): Promise<string | null> => (await pickOnThisDayPhotos(database, date))[0] ?? null;
