import { buildFilters, filtersToParam } from "./filters";
import { fetchWithDiagnostics, fetchJsonOrThrow } from "./http";
import { buildFileUrl, buildFilesQueryUrl, createPhotoItem } from "./photoItem";
import type {
  FaceClusterDetailResult,
  FaceClusterFace,
  FaceClusterPCAResult,
  FaceClusterResult,
} from "@photrix/api-contract";
import type {
  ClusterFace,
  FaceClusterPCAPoint,
  FetchPeopleClustersOptions,
  NamedPerson,
  PeopleClustersResult,
  PersonClusterDetailResult,
  PhotoPersonFace,
} from "./api.type";

export const toClusterFace = (face: FaceClusterFace): ClusterFace => {
  const { path: relativePath, fileName, mimeType, dimensionWidth, dimensionHeight, box, regions, faceId, dateTaken, frameTimeMs } = face;
  return {
    photo: createPhotoItem({
      folder: relativePath.slice(0, relativePath.length - fileName.length),
      fileName,
      mimeType,
      dimensionWidth: dimensionWidth ?? undefined,
      dimensionHeight: dimensionHeight ?? undefined,
      ...(regions != null ? { regions } : {}),
      ...(dateTaken !== undefined ? { dateTaken } : {}),
      faceTableBoxes: [box],
    }),
    box,
    faceId,
    ...(typeof frameTimeMs === "number" ? { frameTimeMs } : {}),
  };
};

export const fetchPeopleClusters = async ({
  includeSubfolders = false,
  path = "",
  ratingFilter,
  mediaTypeFilter = "all",
  locationBounds,
  dateRange,
  peopleInImageFilter,
  faceClusterFilter,
  faceClusterMatchMode,
  faceAttributeFilter,
  cameraModelFilter,
  lensFilter,
  signal,
}: FetchPeopleClustersOptions = {}): Promise<PeopleClustersResult> => {
  const params = new URLSearchParams();
  params.set("aggregate", "people");
  if (includeSubfolders) params.set("includeSubfolders", "true");

  const filterParam = filtersToParam(buildFilters({
    ratingFilter,
    mediaTypeFilter,
    locationBounds,
    dateRange,
    peopleInImageFilter,
    faceClusterFilter,
    faceClusterMatchMode,
    faceAttributeFilter,
    cameraModelFilter,
    lensFilter,
  }));
  if (filterParam) params.set("filter", filterParam);

  const url = buildFilesQueryUrl(path, params);
  const payload = await fetchJsonOrThrow<FaceClusterResult>(url, "fetch people clusters", { signal });

  return {
    clusters: payload.clusters.map((cluster) => ({
      id: cluster.id,
      count: cluster.count,
      representative: toClusterFace(cluster.representative),
      name: (cluster as Record<string, unknown>).name as string | null ?? null,
      tags: cluster.tags ?? [],
    })),
    totalFaces: payload.totalFaces,
    totalClusters: payload.totalClusters,
    pendingFaces: payload.pendingFaces ?? 0,
  };
};

export const fetchClusterDetail = async (
  {
    clusterId,
    // Feedback #105: pass true when viewing a "Match Group"/merged
    // sub-cluster on its own — otherwise the server resolves the request
    // back up to the whole merged person, and "View" shows the exact same
    // faces you already had open.
    exactCluster = false,
    includeSubfolders = false,
    path = "",
    ratingFilter,
    mediaTypeFilter = "all",
    locationBounds,
    dateRange,
    peopleInImageFilter,
    faceClusterFilter,
    faceClusterMatchMode,
    faceAttributeFilter,
    cameraModelFilter,
    lensFilter,
    signal,
  }: FetchPeopleClustersOptions & { clusterId: string; exactCluster?: boolean } = {
    clusterId: "",
  },
): Promise<PersonClusterDetailResult> => {
  const params = new URLSearchParams();
  params.set("aggregate", "peopleClusterDetail");
  params.set("clusterId", clusterId);
  if (exactCluster) params.set("exactCluster", "true");
  if (includeSubfolders) params.set("includeSubfolders", "true");

  const filterParam = filtersToParam(buildFilters({
    ratingFilter,
    mediaTypeFilter,
    locationBounds,
    dateRange,
    peopleInImageFilter,
    faceClusterFilter,
    faceClusterMatchMode,
    faceAttributeFilter,
    cameraModelFilter,
    lensFilter,
  }));
  if (filterParam) params.set("filter", filterParam);

  const url = buildFilesQueryUrl(path, params);
  const payload = await fetchJsonOrThrow<FaceClusterDetailResult>(url, "fetch cluster detail", { signal });

  if (!payload.cluster) return { cluster: null };

  return {
    cluster: {
      id: payload.cluster.id,
      count: payload.cluster.count,
      representative: toClusterFace(payload.cluster.representative),
      faces: payload.cluster.faces.map(toClusterFace),
      name: (payload.cluster as Record<string, unknown>).name as string | null ?? null,
      tags: payload.cluster.tags ?? [],
      centroids: (payload.cluster.centroids ?? []).map((centroid) => ({
        id: centroid.id,
        count: centroid.count,
        representative: toClusterFace(centroid.representative),
      })),
      mergeSuggestions: (payload.cluster.mergeSuggestions ?? []).map((cluster) => ({
        id: cluster.id,
        count: cluster.count,
        name: cluster.name,
        yearRangeLabel:
          (cluster as Record<string, unknown>).yearRangeLabel as string | null | undefined,
        representative: toClusterFace(cluster.representative),
        tags: [],
      })),
    },
  };
};

/**
 * Fetches the detected faces for a single file, resolved to their People
 * clusters, so the fullscreen viewer can label each face with its person's
 * name and link to the person page. Returns an empty array for files with no
 * clustered faces.
 */
export const fetchPeopleFacesForFile = async (
  path: string,
  signal?: AbortSignal,
): Promise<PhotoPersonFace[]> => {
  const params = new URLSearchParams();
  params.set("aggregate", "facesForFile");
  params.set("path", path);
  const url = buildFilesQueryUrl("", params);
  const payload = await fetchJsonOrThrow<{ faces?: PhotoPersonFace[] }>(
    url,
    "fetch faces for file",
    { signal },
  );
  return Array.isArray(payload.faces) ? payload.faces : [];
};

/** Every named person, for the face-assign panel's existing-name autocomplete. */
export const fetchNamedPeople = async (signal?: AbortSignal): Promise<NamedPerson[]> => {
  const payload = await fetchJsonOrThrow<{ people?: NamedPerson[] }>(
    "/api/people/named",
    "fetch named people",
    { signal },
  );
  return Array.isArray(payload.people) ? payload.people : [];
};

/**
 * A few other sightings of one cluster's person — the fullscreen face-assign
 * panel's "does this look right?" preview before naming/merging. Pass the
 * face already on screen as `excludeFaceId` so the preview doesn't just show
 * the same photo back.
 */
export const fetchClusterFacePreview = async ({
  clusterId,
  excludeFaceId,
  limit,
  signal,
}: {
  clusterId: string;
  excludeFaceId?: number;
  limit?: number;
  signal?: AbortSignal;
}): Promise<ClusterFace[]> => {
  const params = new URLSearchParams();
  params.set("clusterId", clusterId);
  if (excludeFaceId != null) params.set("excludeFaceId", String(excludeFaceId));
  if (limit != null) params.set("limit", String(limit));
  const payload = await fetchJsonOrThrow<{ faces?: FaceClusterFace[] }>(
    `/api/people/cluster-preview?${params.toString()}`,
    "fetch cluster face preview",
    { signal },
  );
  return Array.isArray(payload.faces) ? payload.faces.map(toClusterFace) : [];
};

export const fetchFaceClustersPCA = async ({
  clusterId,
  signal,
}: {
  clusterId?: string;
  signal?: AbortSignal;
} = {}): Promise<FaceClusterPCAPoint[]> => {
  const params = new URLSearchParams();
  params.set("aggregate", "faceCentroidsPCA");
  if (clusterId) params.set("clusterId", clusterId);
  const url = buildFilesQueryUrl("", params);
  const payload = await fetchJsonOrThrow<FaceClusterPCAResult>(url, "fetch face cluster PCA", { signal });

  if (!Array.isArray(payload.points)) {
    throw new Error("Server returned unexpected response — try restarting the server to pick up the new faceCentroidsPCA endpoint");
  }

  return payload.points.map((p) => ({
    id: p.id,
    count: p.count,
    name: p.name,
    representative: {
      photo: createPhotoItem({
        folder: p.representative.path.slice(0, p.representative.path.length - p.representative.fileName.length),
        fileName: p.representative.fileName,
        mimeType: p.representative.mimeType,
        dimensionWidth: p.representative.dimensionWidth ?? undefined,
        dimensionHeight: p.representative.dimensionHeight ?? undefined,
      }),
      box: p.representative.box,
      faceId: p.representative.faceId,
      ...(typeof p.representative.frameTimeMs === "number"
        ? { frameTimeMs: p.representative.frameTimeMs }
        : {}),
    },
    x: p.x,
    y: p.y,
    z: p.z,
    focused: p.focused,
  }));
};

// How much context to include around the detected face, as a fraction of the
// face's own size added on every side. 0.6 → the crop is ~2.2× the face box, so
// there's headroom for hair/chin without shrinking the face too far.
const FACE_CROP_PADDING = 0.6;

/** The padded face region, as fractions of the photo, that a face crop shows. */
export const faceCropRegion = (face: ClusterFace) => {
  const clamp01 = (n: number) => Math.min(1, Math.max(0, n));
  const grow = 1 + 2 * FACE_CROP_PADDING;
  const w = clamp01(face.box.width * grow);
  const h = clamp01(face.box.height * grow);
  const x = clamp01(Math.min(Math.max(face.box.x - w / 2, 0), 1 - w));
  const y = clamp01(Math.min(Math.max(face.box.y - h / 2, 0), 1 - h));
  return { x, y, w, h };
};

export const buildFaceCropUrl = (face: ClusterFace, size = 320): string => {
  const { x, y, w, h } = faceCropRegion(face);
  return buildFileUrl(face.photo.path, {
    crop: `${x},${y},${w},${h}`,
    height: String(size),
    // A face found in a video is on one frame of it; the server crops that frame.
    ...(face.frameTimeMs !== undefined ? { t: String(face.frameTimeMs) } : {}),
  });
};

export const renameCluster = async (
  clusterId: string,
  name: string | null,
): Promise<void> => {
  const response = await fetchWithDiagnostics("/api/people/rename", "rename cluster", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ clusterId, name }),
  });
  if (!response.ok) throw new Error(`Failed to rename cluster (status ${response.status})`);
};

/**
 * Moves one face to another person — an existing one (`personId`) or a new one
 * (`name`). Only this face changes; the rest of either person is untouched.
 */
export const assignFaceToPerson = async (
  faceId: number,
  target: { personId: string } | { name: string },
): Promise<{ personId: string; name: string | null }> => {
  const response = await fetchWithDiagnostics("/api/people/assign-face", "assign face to person", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ faceId, ...target }),
  });
  if (!response.ok) {
    throw new Error(`Failed to assign face (status ${response.status})`);
  }
  const data = (await response.json()) as { personId: string; name: string | null };
  return { personId: data.personId, name: data.name };
};

export const mergeClusters = async (
  sourceClusterIds: string[],
  targetClusterId: string,
): Promise<void> => {
  const response = await fetchWithDiagnostics("/api/people/merge", "merge clusters", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sourceClusterIds, targetClusterId }),
  });
  if (!response.ok) throw new Error(`Failed to merge clusters (status ${response.status})`);
};

export const separateCluster = async (clusterId: string): Promise<void> => {
  const response = await fetchWithDiagnostics("/api/people/separate", "separate cluster", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ clusterId }),
  });
  if (!response.ok) throw new Error(`Failed to separate cluster (status ${response.status})`);
};

export const setPersonTags = async (clusterId: string, tags: string[]): Promise<void> => {
  const response = await fetchWithDiagnostics("/api/people/tags", "set person tags", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ clusterId, tags }),
  });
  if (!response.ok) throw new Error(`Failed to set person tags (status ${response.status})`);
};

/** Removes one outlier detection from its cluster (feedback #90). */
export const excludeFaceFromCluster = async (faceId: number): Promise<void> => {
  const response = await fetchWithDiagnostics(
    "/api/people/exclude-face",
    "exclude face from cluster",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ faceId }),
    },
  );
  if (!response.ok) {
    throw new Error(`Failed to exclude face (status ${response.status})`);
  }
};
