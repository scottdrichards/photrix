import { decodeEmbedding } from "../../indexDatabase/embeddingCodec.ts";
import { dotProduct } from "../../common/dotProduct.ts";

/**
 * One face cluster as FaceClusterEngine holds it in memory: a running mean of
 * its members' unit vectors, and what the user has said about its shape. The
 * functions here are the vector arithmetic on it; the engine owns the locking
 * and persistence around them.
 */
export type ClusterCentroid = {
  id: number;
  /** Unnormalized running mean of member unit vectors. */
  mean: Float32Array;
  /** Cached |mean|, so similarity is dot(v, mean) / magnitude. */
  magnitude: number;
  weight: number;
  /** `weight` when member similarities were last rescored (see refresh). */
  refreshedWeight: number;
  /**
   * User-set similarity floor for joining this cluster, measured against
   * `anchor` when there is one and the running mean otherwise. NULL = none.
   */
  radius: number | null;
  /** Unit-length centroid of the user-confirmed faces only; null until enough exist. */
  anchor: Float32Array | null;
  /** How many confirmed faces `anchor` was built from. */
  anchorCount: number;
};

/**
 * Converts a stored face embedding BLOB into a Float32 unit vector.
 *
 * Delegates to the storage codec, which infers the dimension from the blob
 * length. Returns null for empty, malformed or zero-magnitude embeddings;
 * callers stamp those UNCLUSTERABLE.
 */
export const toUnitFloat32 = (buffer: Buffer | Uint8Array): Float32Array | null =>
  decodeEmbedding(buffer);

/**
 * Similarity of a unit vector to a cluster's *reference* point — its anchor if
 * the user has confirmed enough faces to build one, otherwise the running mean.
 *
 * The distinction is the whole point of the anchor. Asking "is this face far
 * from the centroid?" when the centroid is a mean over the intruders you are
 * trying to find is self-defeating: every intruder has already moved the
 * target towards itself, and a cluster with several of them measures them as
 * closer than they are. The anchor is fixed by faces the user has vouched for,
 * so it doesn't move when a bad face joins.
 */
export const referenceSimilarity = (
  cluster: Pick<ClusterCentroid, "mean" | "magnitude" | "anchor">,
  unit: Float32Array,
): number =>
  cluster.anchor
    ? dotProduct(unit, cluster.anchor)
    : dotProduct(unit, cluster.mean) / cluster.magnitude;

export const magnitudeOf = (vector: Float32Array): number => {
  let magnitudeSquared = 0;
  for (let i = 0; i < vector.length; i += 1) {
    magnitudeSquared += vector[i] * vector[i];
  }
  return Math.sqrt(magnitudeSquared);
};

/** Adds one member's unit vector to the cluster's running mean. */
export const addToMean = (cluster: ClusterCentroid, unit: Float32Array): void => {
  const { mean, weight } = cluster;
  for (let i = 0; i < mean.length; i += 1) {
    mean[i] = (mean[i] * weight + unit[i]) / (weight + 1);
  }
  cluster.weight = weight + 1;
  cluster.magnitude = magnitudeOf(mean);
};

/** Takes one member's unit vector back out of the mean. The cluster must hold more than one. */
export const subtractFromMean = (cluster: ClusterCentroid, unit: Float32Array): void => {
  const { mean, weight } = cluster;
  for (let i = 0; i < mean.length; i += 1) {
    mean[i] = (mean[i] * weight - unit[i]) / (weight - 1);
  }
  cluster.weight = weight - 1;
  cluster.magnitude = magnitudeOf(mean);
};

/** Folds `source`'s members into `target`'s mean: the weighted average of both. */
export const mergeMeans = (target: ClusterCentroid, source: ClusterCentroid): void => {
  const totalWeight = source.weight + target.weight;
  for (let i = 0; i < target.mean.length; i += 1) {
    target.mean[i] =
      (target.mean[i] * target.weight + source.mean[i] * source.weight) / totalWeight;
  }
  target.weight = totalWeight;
  target.magnitude = magnitudeOf(target.mean);
};
