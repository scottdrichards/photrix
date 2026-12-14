import type { AsyncSqlite } from "../../common/asyncSqlite.ts";
import { type FaceClusterFace } from "../../indexDatabase/indexDatabase.type.ts";
import { splitPath } from "../../indexDatabase/utils/pathUtils.ts";
import { decodeEmbedding } from "../../indexDatabase/embeddingCodec.ts";
import { LOW_CONFIDENCE_CLUSTER_ID } from "./faceClusterEngine.ts";
import { faceClusterIdFromString, faceClusterIdToString } from "./faceClusterId.ts";
import { faceRowToClusterFace } from "./faceRowToClusterFace.ts";

/** Read-only face queries: one file's faces (for the viewer overlay and video strip) and a person's preview faces. */
export class FileFacesQueries {
  constructor(private readonly db: AsyncSqlite) {}

  /** Returns face rows for a file in insertion order. Empty array means scanned-no-faces. */
  async getFacesForFile(relativePath: string): Promise<
    Array<{
      id: number;
      box: { x: number; y: number; width: number; height: number };
      confidence: number;
      embedding: Float64Array;
      personId: number | null;
      detectedAt: number;
    }>
  > {
    const { folder, fileName } = splitPath(relativePath);
    const rows = await this.db.all<{
      id: number;
      boxX: number;
      boxY: number;
      boxWidth: number;
      boxHeight: number;
      confidence: number;
      embedding: Buffer;
      personId: number | null;
      detectedAt: number;
    }>(
      `SELECT f.id, f.boxX, f.boxY, f.boxWidth, f.boxHeight, f.confidence,
              fe.embedding, f.personId, f.detectedAt
       FROM faces f
       LEFT JOIN faceEmbeddings fe ON fe.faceId = f.id
       WHERE f.folder = ? AND f.fileName = ?
       ORDER BY f.id`,
      folder,
      fileName,
    );

    return rows.map((row) => {
      // The stored form is int8 (see embeddingCodec.ts); the codec decodes it —
      // and any legacy blob — to a Float32 unit vector. This signature stays
      // Float64 for its callers, so widen on the way out. The LEFT JOIN means a
      // face with no embedding row yields an empty vector rather than throwing.
      const unit = decodeEmbedding(row.embedding);
      return {
        id: row.id,
        box: {
          x: row.boxX,
          y: row.boxY,
          width: row.boxWidth,
          height: row.boxHeight,
        },
        confidence: row.confidence,
        embedding: unit ? Float64Array.from(unit) : new Float64Array(0),
        personId: row.personId,
        detectedAt: row.detectedAt,
      };
    });
  }

  /**
   * Returns the detected faces for a file joined to their People cluster, for
   * the fullscreen face-name overlay. Only faces assigned to a real cluster
   * (`clusterId > 0`) are returned; each carries the effective person id (after
   * merges, via `COALESCE(faceClusters.personId, faces.clusterId)`) and that
   * person's name when the user has named them. Boxes are normalized centre
   * coordinates, matching `faceTableBoxes` on the client.
   *
   * `includeUnclustered` (feedback #191) adds a photo's faces that the
   * confidence gate kept out of clustering. They belong to no person, so they
   * come back `unclustered` with a placeholder `personId` that names no
   * cluster; `assignFaceToPerson` can still name one, as a person of its own
   * or as one more face of an existing person. Faces a person rejected, and
   * faces with no embedding, cannot be named that way and stay out.
   */
  async getPeopleFacesForFile(
    relativePath: string,
    { includeUnclustered = false }: { includeUnclustered?: boolean } = {},
  ): Promise<
    Array<{
      faceId: number;
      box: { x: number; y: number; width: number; height: number };
      personId: string;
      name: string | null;
      /** In no cluster: nameable only as a single face. */
      unclustered?: true;
      /** Video faces only: the frame the box is on. */
      frameTimeMs?: number;
      /** Video faces only: when this person is on screen, earliest first. */
      appearances?: Array<{ startMs: number; endMs: number }>;
    }>
  > {
    const { folder, fileName } = splitPath(relativePath);
    // Unclustered faces are photos' only (`frameTimeMs IS NULL`): a video's
    // low-confidence detections are sampled frames of the same few people,
    // not faces someone is looking at.
    const rows = await this.db.all<{
      id: number;
      boxX: number;
      boxY: number;
      boxWidth: number;
      boxHeight: number;
      personId: number;
      name: string | null;
      frameTimeMs: number | null;
      clusterId: number;
    }>(
      `SELECT
         faces.id,
         faces.boxX,
         faces.boxY,
         faces.boxWidth,
         faces.boxHeight,
         COALESCE(cluster.personId, faces.clusterId) AS personId,
         person.name AS name,
         faces.frameTimeMs,
         faces.clusterId
       FROM faces
       LEFT JOIN faceClusters AS cluster ON cluster.id = faces.clusterId
       LEFT JOIN faceClusters AS person
         ON person.id = COALESCE(cluster.personId, faces.clusterId)
       WHERE faces.folder = ? AND faces.fileName = ?
         AND (
           faces.clusterId > 0
           OR (
             ? = 1
             AND faces.clusterId = ?
             AND faces.frameTimeMs IS NULL
             AND EXISTS (SELECT 1 FROM faceEmbeddings WHERE faceEmbeddings.faceId = faces.id)
           )
         )
       ORDER BY faces.id`,
      folder,
      fileName,
      includeUnclustered ? 1 : 0,
      LOW_CONFIDENCE_CLUSTER_ID,
    );
    // Only video faces have appearances, so a photo skips the lookup.
    const appearances = rows.some((row) => typeof row.frameTimeMs === "number")
      ? await this.getFaceAppearances(rows.map((row) => row.id))
      : new Map<number, Array<{ startMs: number; endMs: number }>>();

    return rows.map((row) => ({
      faceId: row.id,
      box: {
        x: row.boxX,
        y: row.boxY,
        width: row.boxWidth,
        height: row.boxHeight,
      },
      ...(row.clusterId > 0
        ? { personId: faceClusterIdToString(row.personId), name: row.name }
        : { personId: `unclustered-${row.id}`, name: null, unclustered: true as const }),
      ...(typeof row.frameTimeMs === "number" ? { frameTimeMs: row.frameTimeMs } : {}),
      ...(appearances.has(row.id) ? { appearances: appearances.get(row.id) } : {}),
    }));
  }

  /**
   * When each of these faces is on screen, earliest first, keyed by face id.
   * Faces from stills have no rows and are absent from the map.
   */
  async getFaceAppearances(
    faceIds: readonly number[],
  ): Promise<Map<number, Array<{ startMs: number; endMs: number }>>> {
    const result = new Map<number, Array<{ startMs: number; endMs: number }>>();
    // Chunked to stay well under SQLite's bound-parameter limit.
    for (let i = 0; i < faceIds.length; i += 500) {
      const chunk = faceIds.slice(i, i + 500);
      const rows = await this.db.all<{ faceId: number; startMs: number; endMs: number }>(
        `SELECT faceId, startMs, endMs FROM faceAppearances
         WHERE faceId IN (${chunk.map(() => "?").join(",")})
         ORDER BY faceId, startMs`,
        ...chunk,
      );
      for (const { faceId, startMs, endMs } of rows) {
        const list = result.get(faceId) ?? [];
        list.push({ startMs, endMs });
        result.set(faceId, list);
      }
    }
    return result;
  }

  /**
   * A handful of *other* sightings of this same clustered person, for the
   * fullscreen face-assign panel's "does this look right?" preview before
   * naming/merging an unnamed cluster. Deliberately much cheaper than
   * `getFaceClusterDetail`: no filter/count/centroid/merge-suggestion work,
   * just the top-N members by `clusterSimilarity` (the same ranking the
   * People tab uses to pick a representative). `excludeFaceId` leaves out
   * the face the panel was opened from, so the preview shows other photos
   * rather than repeating the one already on screen.
   */
  async getClusterFacePreview(
    clusterId: string,
    options: { limit?: number; excludeFaceId?: number } = {},
  ): Promise<FaceClusterFace[]> {
    const numericId = faceClusterIdFromString(clusterId);
    if (numericId === null || numericId <= 0) return [];
    const limit = Math.max(1, Math.min(Math.trunc(options.limit ?? 6) || 6, 50));

    const params: unknown[] = [numericId];
    let excludeClause = "";
    if (
      typeof options.excludeFaceId === "number" &&
      Number.isFinite(options.excludeFaceId)
    ) {
      excludeClause = "AND faces.id != ?";
      params.push(options.excludeFaceId);
    }

    const rows = await this.db.all<{
      id: number;
      folder: string;
      fileName: string;
      boxX: number;
      boxY: number;
      boxWidth: number;
      boxHeight: number;
      frameTimeMs: number | null;
      mimeType: string | null;
      dimensionWidth: number | null;
      dimensionHeight: number | null;
      regions: string | null;
    }>(
      `SELECT
         faces.id,
         faces.folder,
         faces.fileName,
         faces.boxX,
         faces.boxY,
         faces.boxWidth,
         faces.boxHeight,
         faces.frameTimeMs,
         files.mimeType,
         files.dimensionsWidth AS dimensionWidth,
         files.dimensionsHeight AS dimensionHeight,
         files.regions
       FROM faces
       JOIN faceClusters ON faceClusters.id = faces.clusterId
       JOIN files
         ON files.folder = faces.folder AND files.fileName = faces.fileName
       WHERE faces.clusterId > 0
         AND COALESCE(faceClusters.personId, faces.clusterId) = ?
         ${excludeClause}
       ORDER BY faces.clusterSimilarity DESC, faces.id
       LIMIT ${limit}`,
      ...params,
    );

    return rows.map(faceRowToClusterFace);
  }
}
