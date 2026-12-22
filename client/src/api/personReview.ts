import { fetchWithDiagnostics, fetchJsonOrThrow } from "./http";
import { toClusterFace } from "./people";
import type {
  FaceClusterFace,
  FaceReviewFace,
  FaceReviewResult,
} from "@photrix/api-contract";
import type { ClusterFace, FaceVerdict, PersonReview, ReviewFace } from "./api.type";

// The person review panel's calls: one person's faces ranked against their
// reference point, and the cut line, verdict and cap changes made from there.
/**
 * One person's faces ordered by how far they sit from that person's reference
 * point, each with its verdict and anomaly evidence, plus a suggested cut line.
 *
 * The server returns the face crops in the same `FaceClusterFace` shape everything
 * else here uses, so the extra review fields are grafted onto the usual
 * `ClusterFace` rather than given a parallel photo model.
 */
export const fetchPersonReview = async (
  clusterId: string,
  signal?: AbortSignal,
): Promise<PersonReview> => {
  const payload = await fetchJsonOrThrow<FaceReviewResult>(
    `/api/people/review?clusterId=${encodeURIComponent(clusterId)}`,
    "fetch person review",
    { signal },
  );

  const toReviewFace = (face: FaceReviewFace): ReviewFace => ({
    ...toClusterFace(face),
    similarity: face.similarity,
    verdict: face.verdict,
    anomalyScore: face.anomalyScore,
    flags: face.flags ?? [],
    reasons: face.reasons ?? [],
  });

  return {
    personId: payload.personId,
    name: payload.name,
    anchored: payload.anchored,
    anchorCount: payload.anchorCount,
    radius: payload.radius,
    faces: (payload.faces ?? []).map(toReviewFace),
    rejected: (payload.rejected ?? []).map(toReviewFace),
    suggestedCutoff: payload.suggestedCutoff,
  };
};

/**
 * Applies (or previews, with `dryRun`) a cut line: every face below `threshold`
 * leaves the person, and the threshold sticks as their radius. Pass
 * `threshold: null` to clear an existing radius instead.
 */
export const applyPersonCutoff = async ({
  clusterId,
  threshold,
  dryRun,
}: {
  clusterId: string;
  threshold: number | null;
  dryRun?: boolean;
}): Promise<{ affected: number }> => {
  const response = await fetchWithDiagnostics(
    "/api/people/cutoff",
    "apply person cutoff",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clusterId, threshold, ...(dryRun ? { dryRun } : {}) }),
    },
  );
  if (!response.ok) {
    throw new Error(`Failed to apply cutoff (status ${response.status})`);
  }
  const data = (await response.json()) as { affected?: number };
  return { affected: data.affected ?? 0 };
};

/**
 * Records the user's judgement on specific faces — or withdraws it with
 * `verdict: null`, which returns them to the clustering engine's opinion.
 */
export const setFaceVerdicts = async (
  faceIds: number[],
  verdict: FaceVerdict | null,
): Promise<number> => {
  const response = await fetchWithDiagnostics(
    "/api/people/verdict",
    "set face verdicts",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ faceIds, verdict }),
    },
  );
  if (!response.ok) {
    throw new Error(`Failed to set face verdict (status ${response.status})`);
  }
  const data = (await response.json()) as { applied?: number };
  return data.applied ?? 0;
};

/**
 * Re-derives a cluster's centre and radius from its current members, splitting
 * it when one cap cannot hold them without also covering a rejected face.
 */
export const refitCluster = async (
  clusterId: string,
): Promise<{ caps: number; uncovered: number }> => {
  const response = await fetchWithDiagnostics("/api/people/refit", "refit cluster", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ clusterId }),
  });
  if (!response.ok) throw new Error(`Failed to refit (status ${response.status})`);
  const data = (await response.json()) as { caps?: number; uncovered?: number };
  return { caps: data.caps ?? 0, uncovered: data.uncovered ?? 0 };
};

export type CapChange = {
  /** How many faces the change moves. Includes the one you clicked. */
  affected: number;
  /** A handful of them, for a "this is what you're about to do" preview. */
  sample: ClusterFace[];
  faceIds: number[];
  /**
   * Only on shrink: false when the face sits closer to the centre than members
   * being kept, so no radius removes it and a per-face rejection is the tool.
   */
  excludable?: boolean;
};

const toCapChange = (payload: {
  affected?: number;
  sample?: FaceClusterFace[];
  faceIds?: number[];
  excludable?: boolean;
}): CapChange => ({
  affected: payload.affected ?? 0,
  sample: (payload.sample ?? []).map(toClusterFace),
  faceIds: payload.faceIds ?? [],
  ...(payload.excludable !== undefined ? { excludable: payload.excludable } : {}),
});

/** Tightens the radius until `faceId` falls outside. `dryRun` previews the cost. */
export const shrinkToExcludeFace = async ({
  clusterId,
  faceId,
  dryRun,
}: {
  clusterId: string;
  faceId: number;
  dryRun?: boolean;
}): Promise<CapChange> => {
  const response = await fetchWithDiagnostics(
    "/api/people/shrink-exclude",
    "shrink to exclude face",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clusterId, faceId, ...(dryRun ? { dryRun } : {}) }),
    },
  );
  if (!response.ok) throw new Error(`Failed to exclude (status ${response.status})`);
  return toCapChange(await response.json());
};
