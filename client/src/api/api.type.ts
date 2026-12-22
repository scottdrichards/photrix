import type {
  DateRangeFilter,
  FaceAttributeFilter,
  FaceClusterMatchMode,
  GeoBoundsLike as GeoBounds,
  MediaTypeFilter,
  RatingFilter,
  ShareScope,
  SearchSource,
  SearchSubSource,
  ApiFilterOptions,
  SortOption,
} from "@photrix/filter-contract";
import type {
  BackgroundTaskStatus,
  ServerStatus as SharedServerStatus,
  TaskHoldup,
  DateHistogramBucket,
  DateHistogramGrouping,
  DateHistogramResult,
  FaceAnomalyFlag,
  FaceBox,
  FaceClusterCentroid,
  FaceClusterFace,
  FaceClusterPCAPoint as WireFaceClusterPCAPoint,
  FaceClusterResult,
  FaceClusterSummary,
  FaceReviewFace,
  FaceReviewResult,
  FaceVerdict,
} from "@photrix/api-contract";
export type { TaskHoldup };
export type { DateHistogramBucket, DateHistogramGrouping, DateHistogramResult, FaceAnomalyFlag, FaceBox, FaceVerdict };
export type { BackgroundTaskStatus, DateRangeFilter, FaceAttributeFilter, FaceClusterMatchMode, GeoBounds, MediaTypeFilter, RatingFilter, ShareScope, SearchSource, SearchSubSource, ApiFilterOptions, SortOption };

export interface ApiPhotoItem {
  folder: string;
  fileName: string;
  mimeType?: string | null;
  dateTaken?: string | null;
  dimensionWidth?: number;
  dimensionHeight?: number;
  sizeInBytes?: number;
  created?: string;
  modified?: string;
  [key: string]: unknown;
}

export interface PhotoItem {
  path: string;
  name: string;
  mediaType: "photo" | "video";
  /** The kinds of matching that found this result. */
  searchSources?: SearchSource[];
  /** The individual searches that found it (captions, folder name, …). */
  searchMatchedBy?: SearchSubSource[];
  /** For a video found by image search: the moment that matched, in ms (feedback #150). */
  searchMatchMs?: number;
  originalUrl: string;
  thumbnailUrl: string;
  microThumbnailUrl?: string;
  previewUrl: string;
  fullUrl: string;
  videoPreviewUrl?: string;
  hlsUrl?: string;
  livePhotoUrl?: string;
  metadata?: {
    mimeType?: string | null;
    sizeInBytes?: number;
    duration?: number;
    videoCodec?: string;
    dateTaken?: string | null;
    description?: string | null;
    aiDescription?: string | null;
    dimensionWidth?: number;
    dimensionHeight?: number;
    locationLatitude?: number;
    locationLongitude?: number;
    /** Derived whole-photo quality aggregate, 0..1; see server's
     * photoQuality.ts. Absent until at least one detected face is scored. */
    photoQualityScore?: number;
    /** Moment (burst/near-duplicate) cluster id; absent if not grouped. */
    momentClusterId?: number;
    /** True when this photo is its cluster's chosen representative. */
    momentClusterRepresentative?: boolean;
    /** Member count of this photo's moment cluster (only present on the
     * representative row a collapsed gallery query returns). */
    momentClusterSize?: number;
    /** Relative paths of up to 2 other members of this photo's moment
     * cluster, for rendering real thumbnails peeking out behind the
     * collapsed representative tile (only present on the representative
     * row). */
    momentClusterPreviewPaths?: string[];
    [key: string]: unknown;
  };
}

export type GeoPoint = {
  path: string;
  name: string;
  latitude: number;
  longitude: number;
  count?: number;
  /**
   * Epoch ms of the oldest/newest item at this pin. Drives the map's age color
   * ramp and the chronological movement path; undefined when nothing in the
   * bucket carries a usable date.
   */
  minDate?: number;
  maxDate?: number;
};

export type ClusterFace = {
  photo: PhotoItem;
  box: FaceBox;
  /** feedback #90 — targets this exact detection for exclude-from-cluster. */
  faceId: number;
  /** Faces found in a video: the frame (ms into it) the box is on. Absent for photos. */
  frameTimeMs?: number;
};

/**
 * A face detected in a specific photo, resolved to its People cluster. Powers
 * the clickable name labels in the fullscreen face overlay. `personId` is the
 * `person-N` cluster id used for People deep links; `name` is null when the
 * person hasn't been named. `faceId` targets this exact detection — used by
 * the face-assign panel to exclude "the face already on screen" from its
 * related-faces preview.
 */
/** A stretch of a video, in ms from the start, that a person is on screen for. */
export type FaceAppearance = { startMs: number; endMs: number };

export type PhotoPersonFace = {
  faceId: number;
  box: FaceBox;
  personId: string;
  name: string | null;
  /**
   * In no cluster (feedback #191): `personId` is a placeholder that names no
   * person, and the face can only be named on its own, by its `faceId`.
   */
  unclustered?: true;
  /** Video faces only: the frame the box is on. */
  frameTimeMs?: number;
  /** Video faces only: when this person is on screen, earliest first. */
  appearances?: FaceAppearance[];
};

/** A named person, for the face-assign panel's existing-name autocomplete. */
export type NamedPerson = {
  id: string;
  name: string;
};

/** One face in the review view: the server's review face with its crop hydrated into a `ClusterFace`. */
export type ReviewFace = ClusterFace & Omit<FaceReviewFace, keyof FaceClusterFace>;

export type PersonReview = Omit<FaceReviewResult, "faces" | "rejected"> & {
  /** Sorted by similarity, descending. */
  faces: ReviewFace[];
  rejected: ReviewFace[];
};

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

/** The server's cluster summary, with the representative crop hydrated into a `ClusterFace`. */
export type PersonCluster = Omit<FaceClusterSummary, "representative"> & {
  representative: ClusterFace;
};

export type PersonClusterWithFaces = PersonCluster & {
  faces: ClusterFace[];
  centroids: PersonCentroid[];
  mergeSuggestions: PersonCluster[];
};

export type PersonCentroid = Omit<FaceClusterCentroid, "representative"> & {
  representative: ClusterFace;
};

export type PeopleClustersResult = Omit<FaceClusterResult, "clusters"> & {
  clusters: PersonCluster[];
};

export type PersonClusterDetailResult = {
  cluster: PersonClusterWithFaces | null;
};

export interface ApiPhotoResponse {
  items: ApiPhotoItem[];
  total: number;
  page: number;
  pageSize: number;
}

export interface FetchPhotosOptions {
  page?: number;
  pageSize?: number;
  metadata?: ReadonlyArray<string>;
  includeSubfolders?: boolean;
  path?: string;
  signal?: AbortSignal;
  ratingFilter?: RatingFilter | null;
  mediaTypeFilter?: MediaTypeFilter;
  locationBounds?: GeoBounds | null;
  dateRange?: DateRangeFilter | null;
  peopleInImageFilter?: ApiFilterOptions["peopleInImageFilter"];
  faceClusterFilter?: ApiFilterOptions["faceClusterFilter"];
  faceClusterMatchMode?: FaceClusterMatchMode;
  faceAttributeFilter?: FaceAttributeFilter | null;
  cameraModelFilter?: ApiFilterOptions["cameraModelFilter"];
  lensFilter?: ApiFilterOptions["lensFilter"];
  expandToFolder?: boolean;
  /** Result ordering; omit for the server default (newest first). */
  sortBy?: SortOption;
  /**
   * False lists every burst member as its own tile instead of one stack. A
   * link to chosen photos shows each one the owner picked.
   */
  collapseMomentClusters?: boolean;
}

export type FetchFoldersOptions = Omit<
  FetchPhotosOptions,
  "page" | "pageSize" | "metadata" | "expandToFolder"
>;

export type SuggestionsField =
  | "personInImage"
  | "tags"
  | "aiTags"
  | "cameraMake"
  | "cameraModel"
  | "lens"
  | "rating";

export type FetchSuggestionsOptions = {
  field: SuggestionsField;
  q: string;
  allowBlankQuery?: boolean;
  includeCounts?: boolean;
  limit?: number;
  includeSubfolders?: boolean;
  path?: string;
  ratingFilter?: RatingFilter | null;
  mediaTypeFilter?: MediaTypeFilter;
  locationBounds?: GeoBounds | null;
  dateRange?: DateRangeFilter | null;
  peopleInImageFilter?: ApiFilterOptions["peopleInImageFilter"];
  faceClusterFilter?: ApiFilterOptions["faceClusterFilter"];
  faceClusterMatchMode?: FaceClusterMatchMode;
  faceAttributeFilter?: FaceAttributeFilter | null;
  cameraModelFilter?: ApiFilterOptions["cameraModelFilter"];
  lensFilter?: ApiFilterOptions["lensFilter"];
  signal?: AbortSignal;
};

export interface FetchPhotosResult {
  items: PhotoItem[];
  total: number;
  /** True when `total` is a floor (a capped search), so show "500+". */
  totalIsLowerBound?: boolean;
  /** A search that found nothing that really matches, only the least unlike. */
  noGoodMatch?: boolean;
  /** With `noGoodMatch`: only the closest few were returned, not every result. */
  closestOnly?: boolean;
  page: number;
  pageSize: number;
}

export type SuggestionWithCount = {
  value: string;
  count: number;
};

export type FolderSummary = {
  name: string;
  count: number;
};

export interface FetchGeotaggedPhotosOptions extends Omit<
  FetchPhotosOptions,
  "page" | "pageSize" | "metadata"
> {
  pageSize?: number;
  locationBounds?: GeoBounds | null;
  clusterSize?: number;
}

export type FetchDateRangeOptions = Omit<
  FetchPhotosOptions,
  "page" | "pageSize" | "metadata" | "dateRange"
>;

export type FetchDateHistogramOptions = Omit<
  FetchPhotosOptions,
  "page" | "pageSize" | "metadata"
> & {
  /** Desired number of histogram buckets; server clamps to [12, 80]. */
  buckets?: number;
};

export type FetchPeopleClustersOptions = Omit<
  FetchPhotosOptions,
  "page" | "pageSize" | "metadata"
>;

export type ProgressEntry = {
  completed: number;
  total: number;
  percent: number;
};

export type ServerStatus = SharedServerStatus;

export type SemanticSearchResult = {
  items: (ApiPhotoItem & { similarity: number; sources?: SearchSource[] })[];
  total: number;
  query: string;
};

export type FetchSemanticSearchOptions = {
  q: string;
  limit?: number;
  /** Feedback #141: pages further into the same ranked result set. */
  offset?: number;
  signal?: AbortSignal;
  /** Restrict the search to these sources; omit to use all of them. */
  searchSources?: SearchSource[];
  /**
   * Every result even when nothing matched well. Without it, such a search
   * returns only the closest few (see `noGoodMatch`).
   */
  allMatches?: boolean;
} & Omit<FetchPhotosOptions, "page" | "pageSize" | "metadata">;

export type VideoNegotiationResult =
  /**
   * `previewMaxSeconds` is only present for grid-preview negotiations. It is the
   * point the preview must loop at — for a cached HLS source it is the end of
   * the segments that already exist, so playing past it would make the server
   * start encoding.
   */
  | { mode: "hls"; url: string; reason: string; previewMaxSeconds?: number }
  | { mode: "direct"; url: string; reason: string; previewMaxSeconds?: number }
  | { mode: "error"; reason: string };

export type TranscriptSegment = { start: number; end: number; text: string };

/**
 * One photo inside a moment cluster (burst/near-duplicate group) — the
 * expanded stack view's per-member data. See the server's
 * indexDatabase.type.ts MomentClusterMember for the source shape.
 */
export type MomentClusterMember = {
  photo: PhotoItem;
  isRepresentative: boolean;
  sharpnessScore: number | null;
  photoQualityScore: number | null;
};

export type MomentClusterDetail = {
  id: string;
  members: MomentClusterMember[];
};

export type FaceClusterPCAPoint = Omit<WireFaceClusterPCAPoint, "representative"> & {
  representative: ClusterFace;
};
