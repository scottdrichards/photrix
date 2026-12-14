import type { AsyncSqlite } from "../../common/asyncSqlite.ts";
import { dotProduct } from "../../common/dotProduct.ts";
import { type ClusterCentroid, toUnitFloat32 } from "./clusterCentroid.ts";

/**
 * A cluster's stored per-face `clusterSimilarity` is written once, against the
 * centroid as it was when each face joined — the seed is stored as 1.0 and
 * early joiners keep inflated scores as the running mean drifts. Left alone,
 * the People tab's `MAX(clusterSimilarity)` representative sticks to the seed
 * even after thousands of faces have pulled the centroid onto a different face.
 * The background refresh rescoring members against the current centroid runs
 * for a cluster once its weight has grown past whichever of these is larger:
 * an absolute floor (so a small cluster still eventually corrects) or a
 * fraction of the weight at its last refresh (so big clusters refresh on
 * proportional churn, not on every handful of new faces).
 */
const SIMILARITY_REFRESH_MIN_DELTA = 8;
const SIMILARITY_REFRESH_GROWTH_FRACTION = 0.25;

/** Read/write chunk sizes within one cluster's rescore. */
const REFRESH_READ_CHUNK = 512;
const REFRESH_WRITE_CHUNK = 512;

/** Whether a cluster has grown enough since its last refresh to rescore it. */
const hasDrifted = (cluster: ClusterCentroid): boolean => {
  const grown = cluster.weight - cluster.refreshedWeight;
  return (
    grown >=
    Math.max(
      SIMILARITY_REFRESH_MIN_DELTA,
      cluster.refreshedWeight * SIMILARITY_REFRESH_GROWTH_FRACTION,
    )
  );
};

/** Up to `max` clusters due a refresh, the worst drift first. */
export const mostDriftedClusters = (
  clusters: ClusterCentroid[],
  max: number,
): ClusterCentroid[] =>
  clusters
    .filter(hasDrifted)
    .sort((a, b) => b.weight - b.refreshedWeight - (a.weight - a.refreshedWeight))
    .slice(0, max);

/**
 * Rescores one cluster's members against its current centroid and advances
 * its refresh marker. The caller must hold the engine's mutation chain.
 */
export const refreshClusterSimilarities = async (
  db: AsyncSqlite,
  cluster: ClusterCentroid,
): Promise<void> => {
  // Capture the baseline before touching the DB; nothing mutates the cluster
  // mid-pass (we hold the chain), so this is the weight the rescore reflects.
  const refreshedWeight = cluster.weight;
  const advanceMarker = {
    sql: "UPDATE faceClusters SET similarityRefreshedWeight = ? WHERE id = ?",
    params: [refreshedWeight, cluster.id] as unknown[],
  };

  // A degenerate centroid (member vectors cancelled to ~zero magnitude) would
  // divide to NaN; just advance the marker so it doesn't refresh every pass.
  if (cluster.magnitude <= 0) {
    await db.transaction([advanceMarker]);
    cluster.refreshedWeight = refreshedWeight;
    return;
  }

  // Marker rides the final write batch (see rescoreMembers): after every face
  // is rescored. If a crash interrupts an earlier chunk the marker stays put
  // and the idempotent rescore simply reruns next pass.
  await rescoreMembers(db, [cluster.id], cluster.mean, cluster.magnitude, [
    advanceMarker,
  ]);
  cluster.refreshedWeight = refreshedWeight;
};

/**
 * Scores each member face of `subjectClusterIds` against the (`mean`,
 * `magnitude`) centroid and writes `clusterSimilarity`, chunking reads/writes
 * and yielding between chunks so a large rescore doesn't monopolize the event
 * loop. `trailing` statements are appended to the final write batch so a
 * refresh marker commits atomically with the last rescore.
 */
export const rescoreMembers = async (
  db: AsyncSqlite,
  subjectClusterIds: number[],
  mean: Float32Array,
  magnitude: number,
  trailing: Array<{ sql: string; params: unknown[] }> = [],
): Promise<void> => {
  let updates: Array<{ sql: string; params: unknown[] }> = [];
  const flush = async () => {
    if (!updates.length) return;
    await db.transaction(updates);
    updates = [];
  };

  for (const clusterId of subjectClusterIds) {
    const idRows = await db.all<{ id: number }>(
      `SELECT f.id FROM faces f
       JOIN faceEmbeddings fe ON fe.faceId = f.id
       WHERE f.clusterId = ?`,
      clusterId,
    );
    for (let i = 0; i < idRows.length; i += REFRESH_READ_CHUNK) {
      const ids = idRows.slice(i, i + REFRESH_READ_CHUNK).map((row) => row.id);
      const faceRows = await db.all<{ id: number; embedding: Buffer }>(
        `SELECT faceId AS id, embedding FROM faceEmbeddings
         WHERE faceId IN (${ids.map(() => "?").join(", ")})`,
        ...ids,
      );
      for (const row of faceRows) {
        const unit = toUnitFloat32(row.embedding);
        if (!unit) continue;
        const similarity = dotProduct(unit, mean) / magnitude;
        updates.push({
          sql: "UPDATE faces SET clusterSimilarity = ? WHERE id = ?",
          params: [similarity, row.id],
        });
      }
      if (updates.length >= REFRESH_WRITE_CHUNK) await flush();
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  updates.push(...trailing);
  await flush();
};
