import type { IndexDatabase } from "../indexDatabase/indexDatabase.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const FINALISTS = 10;

/**
 * A photo taken on `date`'s month and day in an earlier year, as its
 * relativePath, or null when there is none. Picked at random from the ten best:
 * highest star rating, then best faces. Screenshots, videos and whatever the
 * owner hides by default never qualify.
 */
export const pickOnThisDayPhoto = async (
  database: Pick<IndexDatabase, "getDateRange" | "getDefaultExclusionFilter" | "queryFiles">,
  date: string,
): Promise<string | null> => {
  const [year, month, day] = date.split("-").map(Number);
  const { minDate } = await database.getDateRange({});
  if (!minDate) return null;
  const firstYear = minDate.getUTCFullYear();
  // dateTaken is the camera's wall clock stored as if it were UTC, so a UTC day
  // is the day on the photo. 29 February only exists in leap years.
  const days = Array.from({ length: Math.max(0, year - firstYear) }, (_, i) =>
    Date.UTC(firstYear + i, month - 1, day),
  ).filter((start) => new Date(start).getUTCDate() === day);
  if (days.length === 0) return null;

  const hidden = await database.getDefaultExclusionFilter();
  const { items } = await database.queryFiles<["rating", "photoQualityScore", "isScreenCapture"]>({
    filter: {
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
    },
    metadata: ["rating", "photoQualityScore", "isScreenCapture"],
    sort: { field: "rating", direction: "desc" },
  });
  const photos = items
    .filter((item) => !item.isScreenCapture)
    .sort(
      (a, b) =>
        (b.rating ?? 0) - (a.rating ?? 0) ||
        (b.photoQualityScore ?? -1) - (a.photoQualityScore ?? -1),
    );
  const finalists = photos
    .filter((photo) => (photo.rating ?? 0) === (photos[0].rating ?? 0))
    .slice(0, FINALISTS);
  const winner = finalists[Math.floor(Math.random() * finalists.length)];
  return winner ? winner.folder + winner.fileName : null;
};
