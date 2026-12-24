import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  FIELD_VALUES_FIELDS,
  type FilterElement,
  type PhotrixApi,
} from "./photrixApi.ts";
import {
  andAll,
  dayOf,
  errorMessage,
  errorResult,
  FILE_METADATA,
  formatFileLine,
  pageFooter,
  pageSchema,
  SORTS,
  sortSchema,
  textResult,
} from "./toolHelpers.ts";

// The library as a whole: which tags and cameras it holds, where its photos
// were taken, and how they spread over time.

const EARTH_RADIUS_KM = 6371;
const DAY_MS = 24 * 60 * 60 * 1000;

const toRadians = (degrees: number) => (degrees * Math.PI) / 180;
const toDegrees = (radians: number) => (radians * 180) / Math.PI;

/**
 * The latitude/longitude box that encloses a circle on the globe. A circle that
 * reaches a pole covers every longitude; one that crosses the ±180° meridian
 * needs a longitude range on each side of it.
 */
export const boxAround = (
  latitude: number,
  longitude: number,
  radiusKm: number,
): FilterElement[] => {
  const angle = radiusKm / EARTH_RADIUS_KM;
  const latDelta = toDegrees(angle);
  const south = Math.max(latitude - latDelta, -90);
  const north = Math.min(latitude + latDelta, 90);
  const latitudes = { locationLatitude: { min: south, max: north } };
  if (south === -90 || north === 90) {
    return [latitudes, { locationLongitude: { min: -180, max: 180 } }];
  }

  // Wider than latDelta / cos(latitude): the circle's easternmost point is
  // nearer the pole than its centre.
  const lonDelta = toDegrees(Math.asin(Math.sin(angle) / Math.cos(toRadians(latitude))));
  const west = longitude - lonDelta;
  const east = longitude + lonDelta;
  if (west > -180 && east < 180) {
    return [latitudes, { locationLongitude: { min: west, max: east } }];
  }
  return [
    latitudes,
    {
      operation: "or",
      conditions: [
        { locationLongitude: { min: west <= -180 ? west + 360 : west, max: 180 } },
        { locationLongitude: { min: -180, max: east >= 180 ? east - 360 : east } },
      ],
    },
  ];
};

export const registerLibraryTools = (server: McpServer, api: PhotrixApi): void => {
  server.registerTool(
    "list_values",
    {
      title: "List tags, cameras or lenses",
      description:
        "List the distinct values a metadata field has in the library, most used first, with how many files have each. Use it to find the exact tags and cameraMake values query_photos accepts. aiTags, cameraModel and lens are for information: query_photos has no filter for them. Counts cover every file, including ones the library hides by default, so they can be higher than a query_photos total.",
      inputSchema: {
        field: z
          .enum(FIELD_VALUES_FIELDS)
          .describe(
            "tags come from the files or the user; aiTags were added automatically.",
          ),
        search: z
          .string()
          .optional()
          .describe("Only values containing this text (case-insensitive)."),
        limit: z.number().int().min(1).max(100).default(50).describe("Max values."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ field, search, limit }) => {
      try {
        const values = await api.listFieldValues({ field, search, limit });
        if (values.length === 0) {
          return textResult(
            search
              ? `No ${field} values contain "${search}".`
              : `No files have any ${field} values.`,
          );
        }
        const lines = values.map((v) => `- ${v.value} (${v.count})`).join("\n");
        const more =
          values.length === limit
            ? "\n\nThere may be more: raise limit (up to 100) or narrow with search."
            : "";
        return textResult(`${values.length} ${field} value(s):\n${lines}${more}`);
      } catch (err) {
        return errorResult(errorMessage(err));
      }
    },
  );

  server.registerTool(
    "photos_near",
    {
      title: "Photos near a location",
      description:
        "Find photos and videos taken near a point, from their GPS coordinates; files without any are never found. Work out a named place's coordinates yourself (e.g. Paris: latitude 48.86, longitude 2.35). The area searched is the latitude/longitude box around the circle, not the circle itself, so results near its corners can be farther away than radiusKm (about 1.4 times, more near the poles). Results are ordered by sort, not by distance.",
      inputSchema: {
        latitude: z
          .number()
          .min(-90)
          .max(90)
          .describe("Degrees north; south is negative."),
        longitude: z
          .number()
          .min(-180)
          .max(180)
          .describe("Degrees east; west is negative."),
        radiusKm: z
          .number()
          .min(0.1)
          .max(2000)
          .default(25)
          .describe("Radius in km, searched as the box that encloses it."),
        sort: sortSchema,
        limit: z.number().int().min(1).max(200).default(30).describe("Max results."),
        page: pageSchema,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ latitude, longitude, radiusKm, sort, limit, page }) => {
      try {
        const res = await api.queryFiles({
          filter: andAll(boxAround(latitude, longitude, radiusKm)),
          metadata: FILE_METADATA,
          pageSize: limit,
          page,
          sort: SORTS[sort],
          includeSubfolders: true,
        });
        const area = `within about ${radiusKm} km of ${latitude}, ${longitude}`;
        if (res.items.length === 0) {
          return textResult(
            page > 1
              ? `No more photos ${area}.`
              : `No photos with GPS coordinates ${area}.`,
          );
        }
        const lines = res.items.map(formatFileLine).join("\n");
        return textResult(
          `${res.total} photo(s) ${area}:\n${lines}\n\n${pageFooter(res.total, page, limit, res.items.length)}`,
        );
      } catch (err) {
        return errorResult(errorMessage(err));
      }
    },
  );

  server.registerTool(
    "photo_timeline",
    {
      title: "Photo timeline",
      description:
        "How many photos and videos were taken over time: the library's date span cut into about 40 equal slices, with a count for each (empty ones are left out). Use it to see when the most photos were taken, or to pick a date range for query_photos. Slices don't line up with months or years. In a library of 50 or more, the earliest 1% are left out, so a few misdated files don't stretch the span; undated files aren't counted.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const { buckets, bucketSizeMs, minDate } = await api.getDateHistogram();
        if (minDate === null) return textResult("The library has no dated photos yet.");
        // Photrix can't cut a span of zero length into slices.
        if (buckets.length === 0) {
          return textResult(
            `The library's dated photos were all taken at the same time, on ${dayOf(minDate)}.`,
          );
        }
        const label = (ms: number) =>
          bucketSizeMs < DAY_MS
            ? new Date(ms).toISOString().slice(0, 16).replace("T", " ")
            : dayOf(ms);
        const lines = buckets
          .filter((b) => b.count > 0)
          .map((b) => `- ${label(b.start)} to ${label(b.end)}: ${b.count}`)
          .join("\n");
        return textResult(`Photos per time slice, oldest first:\n${lines}`);
      } catch (err) {
        return errorResult(errorMessage(err));
      }
    },
  );
};
