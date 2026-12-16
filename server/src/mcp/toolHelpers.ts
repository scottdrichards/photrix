import { z } from "zod";
import {
  viewUrl,
  type FileItem,
  type FilterElement,
  type PersonCluster,
  type SortParam,
} from "./photrixApi.ts";

// What the MCP tools share: how a file is written out for the agent, result and
// paging shapes, date and sort arguments, and matching a typed name to a person.

const relativePathOf = (item: { folder: string; fileName: string }): string =>
  `${item.folder}${item.fileName}`;

// Metadata fields we ask Photrix to return for file queries. `folder`/`fileName`
// always come back as the identity; these enrich the result for the agent.
export const FILE_METADATA = [
  "mimeType",
  "dateTaken",
  "rating",
  "cameraMake",
  "cameraModel",
  "locationLatitude",
  "locationLongitude",
  "dimensionWidth",
  "dimensionHeight",
];

const DAY_MS = 24 * 60 * 60 * 1000;

const asMs = (value: number | string | null | undefined): number | null => {
  if (typeof value === "number") return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
};

const VIDEO_EXTENSION = /\.(mp4|mov|m4v|avi|mkv|webm|mts|m2ts|3gp|wmv|mpg|mpeg)$/i;
export const isVideoPath = (path: string): boolean => VIDEO_EXTENSION.test(path);

export const formatFileLine = (item: FileItem): string => {
  const path = relativePathOf(item);
  const bits: string[] = [];
  if (item.mimeType?.startsWith("video/") || isVideoPath(path)) bits.push("video");
  const ms = asMs(item.dateTaken);
  if (ms !== null) bits.push(new Date(ms).toISOString().slice(0, 10));
  if (typeof item.rating === "number" && item.rating > 0) {
    bits.push(`${"★".repeat(item.rating)}`);
  }
  if (item.cameraMake || item.cameraModel) {
    bits.push([item.cameraMake, item.cameraModel].filter(Boolean).join(" "));
  }
  const meta = bits.length ? ` — ${bits.join(" · ")}` : "";
  return `- ${path}${meta}\n  view: ${viewUrl(path)}`;
};

export const textResult = (text: string) => ({
  content: [{ type: "text" as const, text }],
});
export const errorResult = (message: string) => ({
  content: [{ type: "text" as const, text: message }],
  isError: true,
});
export const errorMessage = (err: unknown) =>
  err instanceof Error ? err.message : String(err);

/** "Showing 21–40 of 373" plus a hint to fetch the next page when there is one. */
export const pageFooter = (
  total: number,
  page: number,
  pageSize: number,
  shown: number,
) => {
  const first = (page - 1) * pageSize + 1;
  const last = first + shown - 1;
  const more = last < total ? ` Pass page: ${page + 1} for more.` : "";
  return `Showing ${first}–${last} of ${total}.${more}`;
};

/**
 * A dateTaken range from ISO dates. A bare date ('2023-12-31') as the upper
 * bound covers that whole day.
 */
export const parseDateRange = (
  dateFrom: string | undefined,
  dateTo: string | undefined,
): { range?: { min?: number; max?: number }; error?: string } => {
  if (!dateFrom && !dateTo) return {};
  const range: { min?: number; max?: number } = {};
  if (dateFrom) {
    const t = Date.parse(dateFrom);
    if (Number.isNaN(t)) return { error: `Invalid dateFrom: ${dateFrom}` };
    range.min = t;
  }
  if (dateTo) {
    const t = Date.parse(dateTo);
    if (Number.isNaN(t)) return { error: `Invalid dateTo: ${dateTo}` };
    range.max = t + (dateTo.length <= 10 ? DAY_MS - 1 : 0);
  }
  return { range };
};

export const andAll = (conditions: FilterElement[]): FilterElement | undefined =>
  conditions.length === 0
    ? undefined
    : conditions.length === 1
      ? conditions[0]
      : { operation: "and", conditions };

export const SORTS = {
  newest: "date:desc",
  oldest: "date:asc",
  best: "rating:desc",
} as const satisfies Record<string, SortParam>;
export const sortSchema = z
  .enum(["newest", "oldest", "best"])
  .default("newest")
  .describe("Order: newest or oldest first, or best (highest-rated first).");
export const pageSchema = z
  .number()
  .int()
  .min(1)
  .default(1)
  .describe("Page of results, starting at 1. Each page holds `limit` items.");

/** Photrix's standard heights; the server snaps any other value up to the next. */
export const IMAGE_HEIGHTS = { small: 320, medium: 640, large: 1080 } as const;

export const nameOf = (c: PersonCluster) => c.name?.trim() ?? "";
export const normalize = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");

/**
 * Finds a named person from what an agent typed: the exact name, else a name
 * that starts with it ('Alice' for 'Alice Diane Richards'), else one containing
 * every word of it. More than one candidate is reported rather than guessed.
 */
export const resolvePerson = (
  clusters: PersonCluster[],
  query: string,
): { match?: PersonCluster; candidates: PersonCluster[] } => {
  const q = normalize(query);
  const named = clusters.filter((c) => nameOf(c));
  const exact = named.filter((c) => normalize(nameOf(c)) === q);
  if (exact.length) return { match: exact[0], candidates: exact };
  const words = q.split(" ").filter(Boolean);
  const tiers = [
    named.filter((c) => normalize(nameOf(c)).startsWith(q)),
    named.filter((c) => {
      const parts = normalize(nameOf(c)).split(" ");
      return words.every((w) => parts.some((p) => p.startsWith(w)));
    }),
  ];
  for (const tier of tiers) {
    if (tier.length === 1) return { match: tier[0], candidates: tier };
    if (tier.length > 1) return { candidates: tier };
  }
  return { candidates: [] };
};

const PERSON_ID = /^person-\d+$/;

/**
 * A person id ('person-42') from what an agent passed: an id as-is, or a name
 * that `resolvePerson` can single out. An ambiguous or unknown name comes back
 * as an error naming the candidates, so the agent can call again with an id.
 */
export const resolvePersonArg = async (
  listPeople: () => Promise<{ clusters: PersonCluster[] }>,
  person: string,
): Promise<{ id: string; numericId: number; label: string } | { error: string }> => {
  const trimmed = person.trim();
  if (PERSON_ID.test(trimmed)) {
    return { id: trimmed, numericId: Number(trimmed.slice("person-".length)), label: "" };
  }
  const { clusters } = await listPeople();
  const { match, candidates } = resolvePerson(clusters, person);
  if (!match) {
    return {
      error: candidates.length
        ? `"${person}" matches more than one person: ${candidates
            .slice(0, 10)
            .map((c) => `${c.id} (${nameOf(c)})`)
            .join(", ")}. Call again with the id.`
        : `No person named "${person}" found. Call list_people to see people and their ids.`,
    };
  }
  return {
    id: match.id,
    numericId: Number(match.id.slice("person-".length)),
    label: ` (${nameOf(match)})`,
  };
};

/** "2023-04-01" from an ISO string or epoch ms, or "undated". */
export const dayOf = (value: number | string | null | undefined): string => {
  const ms = asMs(value);
  return ms === null ? "undated" : new Date(ms).toISOString().slice(0, 10);
};

// The web app's face crop: the box (centre x/y, width, height, all 0..1 of the
// picture) grown by this much on every side so the crop shows the whole head.
const FACE_CROP_PADDING = 0.6;

/** The `crop` (and, for a video, `t`) query parameters that show one face. */
export const faceCropParams = (face: {
  box: { x: number; y: number; width: number; height: number };
  frameTimeMs?: number;
}): Record<string, string> => {
  const clamp01 = (n: number) => Math.min(1, Math.max(0, n));
  const grow = 1 + 2 * FACE_CROP_PADDING;
  const w = clamp01(face.box.width * grow);
  const h = clamp01(face.box.height * grow);
  const x = clamp01(Math.min(Math.max(face.box.x - w / 2, 0), 1 - w));
  const y = clamp01(Math.min(Math.max(face.box.y - h / 2, 0), 1 - h));
  // The server wants x and y below 1; a box at the far edge rounds to just under.
  const fix = (n: number) => String(Math.min(n, 0.9999));
  return {
    crop: [fix(x), fix(y), String(w), String(h)].join(","),
    ...(typeof face.frameTimeMs === "number" ? { t: String(face.frameTimeMs) } : {}),
  };
};

/** "12.3s" for a video face's frame, for the agent to tell frames apart. */
export const frameLabel = (frameTimeMs: number | undefined): string =>
  typeof frameTimeMs === "number"
    ? ` (video, frame at ${(frameTimeMs / 1000).toFixed(1)}s)`
    : "";
