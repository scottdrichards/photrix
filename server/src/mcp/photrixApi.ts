// Thin client over the Photrix HTTP API. The MCP server never touches the SQLite
// index directly — it calls the same REST endpoints the web client uses, so it
// inherits auth, share-scoping, and all query/aggregation logic for free and can
// run on a different host from Photrix itself.
import type {
  DateHistogramResult,
  FaceBox,
  FaceClusterDetailResult,
  FaceClusterResult,
  FaceClusterSummary,
  FaceReviewResult,
} from "@photrix/api-contract";
import type {
  FilterCondition,
  FilterElement as SharedFilterElement,
} from "@photrix/filter-contract";
import { config } from "../config/config.ts";
import { getLogger } from "../observability/logger.ts";

const log = getLogger("photrixApi");

/** How *this process* reaches Photrix: usually a loopback address. */
export const photrixBaseUrl = (): string => config().mcp.baseUrl;

// The people list costs a full face aggregation on a cache miss, and a name
// lookup needs it too, so a burst of tool calls would otherwise repeat it.
// Keyed by the caller's token: every user may see a different library.
const PEOPLE_CACHE_TTL_MS = 60_000;
const peopleCache = new Map<string, { at: number; value: Promise<FaceClusterResult> }>();

// Photrix serves files at /api/files/<relativePath>. Folder paths start with a
// leading "/", which the route does not want, and each segment must be
// percent-encoded so spaces/unicode in file names survive the fetch.
//
// `.` and `..` segments are refused, not encoded: `fetch` resolves them (and
// their `%2e` spellings) before sending, so a path such as `/a/../../api/x`
// would reach a different API route carrying the caller's own token. An empty
// path would reach the list route, so it is refused too. Anything else, dots
// inside a name included (`..jpg`, `a.b.jpg`), goes through unchanged.
export const encodeRelativePath = (relativePath: string): string => {
  const segments = relativePath.replace(/^\/+/, "").split("/");
  if (segments.every((s) => s === "") || segments.some((s) => s === "." || s === "..")) {
    throw new Error("Not a library path");
  }
  return segments.map(encodeURIComponent).join("/");
};

// The API URL of a result's image. Like every Photrix API route it needs the
// caller's token in an Authorization header, so a bare browser visit is
// refused; to look at a photo, use get_photo_image.
export const viewUrl = (relativePath: string, height = 1080): string =>
  `${config().mcp.publicUrl}/api/files/${encodeRelativePath(relativePath)}?representation=webSafe&height=${height}`;

// ---- Response shapes ----
// The people endpoints' shapes come from @photrix/api-contract, so they can't
// drift from what the server sends. The search and file endpoints have no
// shared type yet, so these are a subset of what they return.

type SearchItem = {
  folder: string;
  fileName: string;
  mimeType: string | null;
  similarity: number;
  sources: string[];
};
type SearchResponse = { items: SearchItem[]; total: number; query: string };

export type PersonCluster = FaceClusterSummary;

export type FileItem = {
  folder: string;
  fileName: string;
  mimeType?: string | null;
  dateTaken?: number | string | null;
  rating?: number | null;
  cameraMake?: string | null;
  cameraModel?: string | null;
  locationLatitude?: number | null;
  locationLongitude?: number | null;
  dimensionWidth?: number | null;
  dimensionHeight?: number | null;
  [key: string]: unknown;
};
type QueryResponse = {
  items: FileItem[];
  total: number;
  page: number;
  pageSize: number;
};
type DateRangeResponse = { minDate: number | null; maxDate: number | null };
type CountResponse = { count: number };

/** The `/api/suggestions` fields `list_values` offers. */
export const FIELD_VALUES_FIELDS = [
  "tags",
  "aiTags",
  "cameraMake",
  "cameraModel",
  "lens",
] as const;
type FieldValue = { value: string; count: number };

export type FilterElement = SharedFilterElement<FilterCondition>;
export type SortParam = `${"date" | "rating"}:${"asc" | "desc"}`;
type FetchedImage = { base64: string; mimeType: string };

/** One detected face in a file, resolved to its person (see `aggregate=facesForFile`). */
export type PhotoFace = {
  faceId: number;
  box: FaceBox;
  personId: string;
  name: string | null;
  /** In no cluster: `personId` names no person, and only the face itself can be named. */
  unclustered?: true;
  /** Video faces only: the frame the box is on. */
  frameTimeMs?: number;
};

/** The user-editable fields of a file; see PATCH /api/files/{path}. */
export type FileMetadataPatch = {
  rating?: number | null;
  tags?: string[];
  description?: string | null;
};

/** The owner-only POST /api/people/<action> routes the MCP tools call. */
export type PeopleAction =
  | "rename"
  | "merge"
  | "tags"
  | "assign-face"
  | "verdict"
  | "separate"
  | "cutoff";

/** What GET /api/people/optimize proposes; see people/review/planOptimization.ts. */
export type OptimizeProposal =
  | {
      kind: "merge";
      targetId: string;
      sourceId: string;
      similarity: number;
      targetName: string | null;
      sourceName: string | null;
      nameConflict: boolean;
    }
  | {
      kind: "tighten";
      clusterId: string;
      name: string | null;
      threshold: number;
      affected: number;
      gap: number;
    };

// ---- API calls ----

// Each MCP request builds its own token-bound api so a remote agent
// authenticates to Photrix with *its own* key; this server has none. Photrix is
// the single source of auth: a revoked key simply produces a 401 here.
export type PhotrixApi = {
  searchPhotos: (opts: {
    q: string;
    limit: number;
    folder?: string;
    includeSubfolders: boolean;
    sources?: string[];
  }) => Promise<SearchResponse>;
  listPeople: (includeSubfolders?: boolean) => Promise<FaceClusterResult>;
  /** A person's faces, best match first (at most 2000), optionally within a file filter. */
  getPersonPhotos: (
    clusterId: string,
    filter?: FilterElement,
  ) => Promise<FaceClusterDetailResult>;
  /** One person's faces ranked against their reference, with anomaly flags. */
  getPersonReview: (clusterId: string) => Promise<FaceReviewResult>;
  /** Library-wide repair proposals (merges and tightenings). Changes nothing. */
  getPeopleProposals: (minWeight?: number) => Promise<{ proposals: OptimizeProposal[] }>;
  /** The faces detected in one file, each with its person. */
  getFacesForFile: (relativePath: string) => Promise<PhotoFace[]>;
  /** One file's metadata by its relativePath, or null when the index has no such file. */
  getFile: (relativePath: string, metadata: string[]) => Promise<FileItem | null>;
  /** Changes a file's rating, tags or description. */
  updateFile: (relativePath: string, patch: FileMetadataPatch) => Promise<void>;
  /** Calls POST /api/people/<action> and returns its JSON. */
  peopleAction: <T = { ok: true }>(action: PeopleAction, body: object) => Promise<T>;
  queryFiles: (opts: {
    filter?: FilterElement;
    metadata: string[];
    pageSize: number;
    page?: number;
    sort?: SortParam;
    includeSubfolders?: boolean;
  }) => Promise<QueryResponse>;
  getDateRange: () => Promise<DateRangeResponse>;
  /** How many files were taken in each equal slice of the library's date span. */
  getDateHistogram: () => Promise<DateHistogramResult>;
  /** A field's distinct values, most used first. Photrix returns at most 100. */
  listFieldValues: (opts: {
    field: (typeof FIELD_VALUES_FIELDS)[number];
    search?: string;
    limit: number;
  }) => Promise<FieldValue[]>;
  getCount: (filter?: FilterElement) => Promise<CountResponse>;
  /** `extra` adds query parameters, such as a `crop` region or a video frame's `t`. */
  fetchImage: (
    relativePath: string,
    height: number,
    extra?: Record<string, string>,
  ) => Promise<FetchedImage>;
  /**
   * "ok", "unauthorized" (Photrix refused the token), or how long Photrix asks
   * a rate-limited token to wait. Throws when Photrix can't be reached.
   */
  checkAuth: () => Promise<"ok" | "unauthorized" | { retryAfterSeconds: number }>;
};

const RATE_LIMITED = 429;
const retryAfterOf = (res: Response): number =>
  Math.max(1, Number(res.headers.get("retry-after")) || 1);
const rateLimitedMessage = (res: Response): string =>
  `Photrix is limiting requests from this key. Try again in ${retryAfterOf(res)} s.`;

export const createPhotrixApi = (token: string): PhotrixApi => {
  const apiFetch = async (
    pathWithQuery: string,
    init: { method?: "POST" | "PATCH"; body?: object } = {},
  ): Promise<Response> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config().mcp.timeoutMs);
    try {
      return await fetch(`${photrixBaseUrl()}${pathWithQuery}`, {
        signal: controller.signal,
        ...(init.method ? { method: init.method } : {}),
        headers: {
          Authorization: `Bearer ${token}`,
          ...(init.body ? { "content-type": "application/json" } : {}),
        },
        ...(init.body ? { body: JSON.stringify(init.body) } : {}),
      });
    } finally {
      clearTimeout(timer);
    }
  };

  const apiJson = async <T>(
    pathWithQuery: string,
    init?: Parameters<typeof apiFetch>[1],
  ): Promise<T> => {
    let res: Response;
    try {
      res = await apiFetch(pathWithQuery, init);
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        throw new Error(
          `Photrix request timed out after ${config().mcp.timeoutMs}ms (${pathWithQuery}). Is the server running?`,
        );
      }
      // Logged, not returned: the cause and the base URL name an internal host.
      log.error({ err, baseUrl: config().mcp.baseUrl }, "Could not reach Photrix");
      throw new Error("Could not reach Photrix. Is the server running?");
    }
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      if (res.status === RATE_LIMITED) throw new Error(rateLimitedMessage(res));
      throw new Error(
        `Photrix API returned ${res.status} for ${pathWithQuery.split("?")[0]}${detail ? `: ${detail.slice(0, 300)}` : ""}`,
      );
    }
    return (await res.json()) as T;
  };

  // A write can rename, merge or move faces, so the cached people list is stale.
  const forgetPeople = () => {
    for (const key of peopleCache.keys()) {
      if (key.startsWith(`${token}\u0000`)) peopleCache.delete(key);
    }
  };

  return {
    searchPhotos: (opts) => {
      const params = new URLSearchParams({ q: opts.q, limit: String(opts.limit) });
      if (opts.folder) params.set("path", opts.folder);
      if (opts.includeSubfolders) params.set("includeSubfolders", "true");
      if (opts.sources?.length) params.set("sources", opts.sources.join(","));
      return apiJson<SearchResponse>(`/api/search?${params.toString()}`);
    },

    listPeople: (includeSubfolders = true) => {
      const params = new URLSearchParams({ aggregate: "people" });
      if (includeSubfolders) params.set("includeSubfolders", "true");
      const key = `${token}\u0000${params.toString()}`;
      const hit = peopleCache.get(key);
      if (hit && Date.now() - hit.at < PEOPLE_CACHE_TTL_MS) return hit.value;
      const value = apiJson<FaceClusterResult>(`/api/files/?${params.toString()}`);
      peopleCache.set(key, { at: Date.now(), value });
      // A failure must not be served from the cache for the next minute.
      value.catch(() => peopleCache.delete(key));
      return value;
    },

    getPersonPhotos: (clusterId, filter) => {
      const params = new URLSearchParams({
        aggregate: "peopleClusterDetail",
        clusterId,
        includeSubfolders: "true",
      });
      if (filter !== undefined) params.set("filter", JSON.stringify(filter));
      return apiJson<FaceClusterDetailResult>(`/api/files/?${params.toString()}`);
    },

    getPersonReview: (clusterId) =>
      apiJson<FaceReviewResult>(
        `/api/people/review?${new URLSearchParams({ clusterId }).toString()}`,
      ),

    getPeopleProposals: (minWeight) =>
      apiJson<{ proposals: OptimizeProposal[] }>(
        `/api/people/optimize${minWeight !== undefined ? `?minWeight=${minWeight}` : ""}`,
      ),

    getFacesForFile: async (relativePath) => {
      const params = new URLSearchParams({
        aggregate: "facesForFile",
        path: relativePath,
      });
      const payload = await apiJson<{ faces?: PhotoFace[] }>(
        `/api/files/?${params.toString()}`,
      );
      return Array.isArray(payload.faces) ? payload.faces : [];
    },

    getFile: async (relativePath, metadata) => {
      // An exact path list is answered from the unique path index. Stacks and
      // the default exclusion are off so the named file always resolves.
      const params = new URLSearchParams({
        metadata: metadata.join(","),
        pageSize: "1",
        includeSubfolders: "true",
        includeExcluded: "true",
        collapseMomentClusters: "false",
        filter: JSON.stringify({ relativePath: [relativePath] }),
      });
      const res = await apiJson<QueryResponse>(`/api/files/?${params.toString()}`);
      return res.items[0] ?? null;
    },

    updateFile: async (relativePath, patch) => {
      await apiJson<{ ok: true }>(`/api/files/${encodeRelativePath(relativePath)}`, {
        method: "PATCH",
        body: patch,
      });
    },

    peopleAction: async <T>(action: PeopleAction, body: object) => {
      try {
        return await apiJson<T>(`/api/people/${action}`, { method: "POST", body });
      } finally {
        forgetPeople();
      }
    },

    queryFiles: (opts) => {
      const params = new URLSearchParams({
        metadata: opts.metadata.join(","),
        pageSize: String(opts.pageSize),
      });
      if (opts.includeSubfolders ?? true) params.set("includeSubfolders", "true");
      if (opts.filter !== undefined) params.set("filter", JSON.stringify(opts.filter));
      // Sort and page on the server: fetching a big page to sort it here cost
      // ~18 s for on_this_day, against ~0.1 s for the sorted page.
      if (opts.sort) params.set("sort", opts.sort);
      if (opts.page && opts.page > 1) params.set("page", String(opts.page));
      return apiJson<QueryResponse>(`/api/files/?${params.toString()}`);
    },

    getDateRange: () =>
      apiJson<DateRangeResponse>(
        `/api/files/?aggregate=dateRange&includeSubfolders=true`,
      ),

    getDateHistogram: () =>
      apiJson<DateHistogramResult>(
        `/api/files/?aggregate=dateHistogram&includeSubfolders=true`,
      ),

    listFieldValues: async (opts) => {
      const params = new URLSearchParams({
        field: opts.field,
        limit: String(opts.limit),
        includeCounts: "true",
      });
      if (opts.search) params.set("q", opts.search);
      const res = await apiJson<{ suggestions: FieldValue[] }>(
        `/api/suggestions?${params.toString()}`,
      );
      return res.suggestions;
    },

    getCount: (filter) => {
      const params = new URLSearchParams({ count: "true", includeSubfolders: "true" });
      if (filter !== undefined) params.set("filter", JSON.stringify(filter));
      return apiJson<CountResponse>(`/api/files/?${params.toString()}`);
    },

    // Pull a display-ready copy of an image so the agent can actually "see" the
    // photo. `webSafe` transcodes HEIC/RAW to JPEG and resizes to the given edge.
    fetchImage: async (relativePath, height, extra = {}) => {
      const params = new URLSearchParams({
        representation: "webSafe",
        height: String(height),
        ...extra,
      });
      const res = await apiFetch(
        `/api/files/${encodeRelativePath(relativePath)}?${params.toString()}`,
      );
      if (!res.ok) {
        const detail = await res.text().catch(() => "");
        if (res.status === RATE_LIMITED) throw new Error(rateLimitedMessage(res));
        throw new Error(
          `Could not fetch image ${relativePath} (${res.status})${detail ? `: ${detail.slice(0, 200)}` : ""}`,
        );
      }
      const mimeType = res.headers.get("content-type") ?? "image/jpeg";
      const buffer = Buffer.from(await res.arrayBuffer());
      return { base64: buffer.toString("base64"), mimeType };
    },

    // Any route behind Photrix's auth gate answers 401 for a bad token; this one
    // only reads in-process state, so it costs nothing to ask.
    checkAuth: async () => {
      const res = await apiFetch("/api/feature-flags");
      await res.body?.cancel();
      if (res.status === 401) return "unauthorized";
      if (res.status === RATE_LIMITED) return { retryAfterSeconds: retryAfterOf(res) };
      if (!res.ok) throw new Error(`Photrix auth check returned ${res.status}`);
      return "ok";
    },
  };
};
