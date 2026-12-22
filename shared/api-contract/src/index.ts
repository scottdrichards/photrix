/**
 * The JSON shapes the server sends and the client reads: one definition, so a
 * change to a response is a type error on both sides.
 *
 * Only shapes that travel over the wire unchanged belong here. The client
 * hydrates some of them (a face's path becomes a `PhotoItem`); those client
 * types are derived from these in `client/src/api/api.type.ts`, not copied.
 * Types only: nothing here may import from the client or the server.
 */

/** A rectangle in the photo's own pixel space (or a video frame's). */
export type FaceBox = {
  x: number;
  y: number;
  width: number;
  height: number;
};

/** One face crop as the people endpoints send it: where the photo is and where the box sits in it. */
export type FaceClusterFace = {
  path: string;
  fileName: string;
  box: FaceBox;
  mimeType: string | null;
  dimensionWidth: number | null;
  dimensionHeight: number | null;
  regions: string | null;
  /**
   * The `faces.id` row this crop came from, so one detection can be targeted
   * for exclusion independent of its photo.
   */
  faceId: number;
  /** ISO capture time, on the person-detail faces only (sort by date). */
  dateTaken?: string | null;
  /**
   * Video faces only: which frame (ms into the video) the box belongs to. A
   * face crop of a video has to name its frame, so the client passes this back
   * as the crop request's `t`. Absent for still photos.
   */
  frameTimeMs?: number;
};

export type FaceClusterSummary = {
  id: string;
  count: number;
  representative: FaceClusterFace;
  name: string | null;
  yearRangeLabel?: string | null;
  tags: string[];
};

export type FaceClusterCentroid = {
  id: string;
  count: number;
  representative: FaceClusterFace;
};

export type FaceClusterDetail = FaceClusterSummary & {
  faces: FaceClusterFace[];
  centroids: FaceClusterCentroid[];
  mergeSuggestions: FaceClusterSummary[];
};

export type FaceClusterResult = {
  clusters: FaceClusterSummary[];
  totalFaces: number;
  totalClusters: number;
  /**
   * Faces detected but not yet assigned to a cluster by the background
   * clustering task: lets the client show clustering progress.
   */
  pendingFaces: number;
};

export type FaceClusterDetailResult = {
  cluster: FaceClusterDetail | null;
};

export type FaceClusterPCAPoint = {
  id: string;
  count: number;
  name: string | null;
  representative: FaceClusterFace;
  x: number;
  y: number;
  z: number;
  focused: boolean;
};

export type FaceClusterPCAResult = {
  points: FaceClusterPCAPoint[];
};

/** The two values a face verdict can hold. */
export type FaceVerdict = "confirmed" | "rejected";

/** Why a face looks out of place beyond the embedding. */
export type FaceAnomalyFlag = "low-similarity" | "date" | "location" | "folder";

export type FaceCutoffSuggestion = {
  /**
   * Number of faces kept. Faces at this index and beyond fall below the cut,
   * so the suggestion is expressible either as a count or as `threshold`.
   */
  keepCount: number;
  /**
   * Midpoint of the gap. Using the midpoint rather than either endpoint means
   * no face sits exactly on the boundary, so "below the threshold" is
   * unambiguous however the value is later re-applied.
   */
  threshold: number;
  /** Size of the gap the cut sits in; the UI shows this as its confidence. */
  gap: number;
};

/**
 * One face as the review UI sees it: the crop, how far it sits from the
 * person's reference point, whether the user has already ruled on it, and what
 * (if anything) looks wrong about it beyond the embedding.
 */
export type FaceReviewFace = FaceClusterFace & {
  /** Cosine similarity to the person's anchor, or centroid. Null when unscoreable. */
  similarity: number | null;
  verdict: FaceVerdict | null;
  /** 0..1, the strongest single signal. */
  anomalyScore: number;
  flags: FaceAnomalyFlag[];
  /** One readable sentence per flag, for the UI to show as evidence. */
  reasons: string[];
};

export type FaceReviewResult = {
  personId: string;
  name: string | null;
  /**
   * True when `similarity` was measured against confirmed faces rather than the
   * running centroid. The UI says so, because an un-anchored distance is
   * measured from a point the intruders have already moved.
   */
  anchored: boolean;
  anchorCount: number;
  /** The person's current similarity floor, if one has been set. */
  radius: number | null;
  /** Sorted by similarity, descending. Excludes already-rejected faces. */
  faces: FaceReviewFace[];
  /** Previously rejected faces, so the UI can show and undo them. */
  rejected: FaceReviewFace[];
  /** Where the natural break in `faces` is, if there is one worth proposing. */
  suggestedCutoff: FaceCutoffSuggestion | null;
};

export type DateHistogramBucket = {
  start: number;
  end: number;
  count: number;
};

export type DateHistogramGrouping = "day" | "month" | "year";

export type DateHistogramResult = {
  buckets: DateHistogramBucket[];
  bucketSizeMs: number;
  minDate: number | null;
  maxDate: number | null;
  grouping: DateHistogramGrouping;
};

// --- GET /api/status: background tasks, analysis coverage and system load

/**
 * Why a background task isn't making full progress right now.
 *
 * - `background-off`: the "Enable background tasks" switch is off.
 * - `user-active`: someone is using the app, and background work yields.
 * - `gpu-lent`: as `user-active`, and the GPU was also handed to video
 *   playback (the ML workers were killed to free its memory). Only reported
 *   for tasks that use the GPU.
 * - `server-busy`: the server is under load, so the task runs in bursts.
 * - `waiting-for-resources`: queued until running tasks free `resources`.
 * - `faces-on-cpu`: running, but the face model fell back to the CPU because
 *   the GPU is full, so it is several times slower.
 */
type TaskHoldupReason =
  | "background-off"
  | "user-active"
  | "gpu-lent"
  | "server-busy"
  | "waiting-for-resources"
  | "faces-on-cpu";

export type TaskHoldup = {
  reason: TaskHoldupReason;
  /** `waiting-for-resources` only: the budgets that are full, e.g. "gpu". */
  resources?: string[];
  /** `waiting-for-resources` only: the running tasks holding them. */
  heldBy?: string[];
};

export type BackgroundTaskStatus = {
  id: string;
  name: string;
  queue: "background" | "implied";
  state: "queued" | "running" | "paused" | "cancelled" | "complete";
  itemsProcessed?: number;
  total?: number;
  portionComplete?: number;
  description?: string;
  /** Present only while the task is held up; see {@link TaskHoldup}. */
  holdup?: TaskHoldup;
  /**
   * The task's own estimate of the time left, when it can price its remaining
   * work better than items-per-second can (items that differ widely in cost).
   */
  etaMs?: number;
};

export type ComputeProcessRole = "image" | "clap" | "whisper" | "other";

export type GpuProcess = {
  pid: number;
  role: ComputeProcessRole;
  vramMB: number;
};

export type ComputeWorkerMetric = {
  id: string;
  role: ComputeProcessRole;
  pid: number;
  vramMB: number; // 0 when the worker holds no VRAM (e.g. running on CPU)
  rssMB: number;
  suspended: boolean;
  leases: number;
};

export type SystemMetrics = {
  cpu: {
    usage: number; // percentage 0-100
    cores: number;
  };
  memory: {
    used: number; // bytes
    total: number; // bytes
    usage: number; // percentage 0-100
  };
  disk?: {
    readLatencyMs?: number;
    writeLatencyMs?: number;
    utilization?: number; // percentage 0-100
    iopsRead?: number;
    iopsWrite?: number;
  };
  gpu?: {
    usage: number; // percentage 0-100
    memory?: {
      used: number; // MB
      total: number; // MB
    };
    processes?: GpuProcess[];
    // VRAM in use on the card but not attributable to any visible pid — e.g.
    // processes on the host or in sibling containers sharing a passed-through
    // GPU. A small residue (driver/context overhead) is normal.
    unaccountedMB?: number;
  };
  workers?: ComputeWorkerMetric[];
};

// Live arbitration state, so the status UI can show *why* the ML workers are (or
// aren't) holding VRAM right now: a user request in flight fully stops
// background work, and a user GPU request additionally reclaims (kills) the
// background workers' VRAM until the user goes idle.
type ArbitrationState = {
  userActive: boolean;
  workersSuspended: boolean;
  gpuReclaimed: boolean;
  overloaded: boolean;
  runningTasks: { name: string; queue: string; priority: string }[];
};

/**
 * How far a library-wide analysis has got, reported whether or not its task is
 * running, so a finished or resting pass doesn't just vanish from the status.
 * The library's denominator is `done + waiting + retrying + unreadable`.
 */
export type AnalysisCoverage = {
  /** Matches the background task's `name`. */
  name: string;
  /** What one item is, plural ("videos"). */
  unit: string;
  done: number;
  /** Not done yet, and nothing stops the task taking them. */
  waiting: number;
  /** Failed, and held back for a cool-down before an automatic retry. */
  retrying: number;
  /** When the first held-back item becomes due again (epoch ms). */
  nextRetryAt?: number;
  /** Can't be decoded; never retried. */
  unreadable: number;
};

export type ServerStatus = {
  backgroundTasks: BackgroundTaskStatus[];
  /** Absent from servers that predate it. */
  coverage?: AnalysisCoverage[];
  maintenance: {
    backgroundTasksEnabled: boolean;
  };
  system: SystemMetrics;
  arbitration?: ArbitrationState;
};

/** What a file's first bytes say it is. */
export type UnreadableContent = "jpeg" | "png" | "gif" | "webp" | "heic" | "video";

/**
 * Why a library file can't be shown. `analysis` means only face and search
 * analysis failed on it, which records no further detail.
 */
export type UnreadableReason =
  | "empty"
  | "incomplete"
  | "wrong-type"
  | "too-large"
  | "damaged"
  | "analysis";

export type UnreadableFile = {
  path: string;
  sizeInBytes: number | null;
  reason: UnreadableReason;
  /** What the file really holds, when its extension says something else. */
  contains?: UnreadableContent;
  /** When it last failed (epoch ms). */
  failedAt: number;
};

/** `GET /api/status/unreadable-files`. */
export type UnreadableFilesResponse = { files: UnreadableFile[] };

/** `POST /api/status/unreadable-files/retry`. */
export type UnreadableRetryResponse = { queued: number };
