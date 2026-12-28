import { AsyncSqlite } from "../../common/asyncSqlite.ts";
import { splitPath } from "../../indexDatabase/utils/pathUtils.ts";
import { encodeEmbedding } from "../../indexDatabase/embeddingCodec.ts";
import { FaceClusterEngine, UNCLUSTERABLE_CLUSTER_ID } from "./faceClusterEngine.ts";
import { getLogger } from "../../observability/logger.ts";
import { FACE_ATTRIBUTE_VERSION } from "../../faceDetection/faceAttributes.ts";
import type { FaceAttributes } from "../../faceDetection/faceDetector.type.ts";
import {
  computePhotoQualityScore,
  faceAttributesToQualityInputs,
} from "../../faceDetection/photoQuality.ts";
import { clamp01 } from "../../common/clamp01.ts";
import { NamedPeopleQueries } from "./namedPeopleQueries.ts";
import { FileFacesQueries } from "./fileFacesQueries.ts";
import { FaceAttributeQueries } from "./faceAttributeQueries.ts";
import { deleteFacesStatements } from "./deleteFacesStatements.ts";
import { matchRedetectedFaces } from "./matchRedetectedFaces.ts";

const log = getLogger("faces");


const personIdFromName = (name: string) => {
  const normalized = name.trim().toLowerCase();
  if (!normalized) {
    return null;
  }

  let hash = 2166136261;
  for (let i = 0; i < normalized.length; i += 1) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }

  return hash >>> 1 || 1;
};

const toCenterBoxFromTopLeft = (box: {
  x: number;
  y: number;
  width: number;
  height: number;
}) => {
  const width = clamp01(box.width);
  const height = clamp01(box.height);
  const x = clamp01(box.x + width / 2);
  const y = clamp01(box.y + height / 2);
  return { x, y, width, height };
};

const normalizeCenterArea = (area: {
  x: number;
  y: number;
  width: number;
  height: number;
}) => {
  const width = clamp01(area.width);
  const height = clamp01(area.height);
  const x = clamp01(area.x);
  const y = clamp01(area.y);
  return { x, y, width, height };
};

/** Stores when a video face is on screen. */
const appearanceStatements = (
  faceId: number,
  appearances: ReadonlyArray<{ startMs: number; endMs: number }> = [],
): Array<{ sql: string; params: unknown[] }> =>
  appearances.map(({ startMs, endMs }) => ({
    sql: "INSERT OR REPLACE INTO faceAppearances (faceId, startMs, endMs) VALUES (?, ?, ?)",
    params: [faceId, Math.round(startMs), Math.round(endMs)],
  }));

// Face rows are stored per file; cluster ids are exposed to the client as
// opaque strings. Keep the "person-" prefix stable — it's part of the API.

/** Faces as found in each file: detections, "photo ready" attributes, and the names on them. */
export class FaceStore {
  constructor(
    private readonly db: AsyncSqlite,
    private readonly faceClusters: FaceClusterEngine,
    private readonly invalidateStatusCountsCache: () => void,
    /** Faces changed, so the People-tab layout computed from them is stale. */
    private readonly invalidateFaceClusterPCACache: () => void,
  ) {
    this.named = new NamedPeopleQueries(db);
    this.fileFaces = new FileFacesQueries(db);
    this.attributes = new FaceAttributeQueries(db);
  }

  private readonly named: NamedPeopleQueries;
  private readonly fileFaces: FileFacesQueries;
  private readonly attributes: FaceAttributeQueries;

  /**
   * Persists face detection results for a single file: replaces any existing
   * face rows for that file with the supplied list (possibly empty) and stamps
   * `facesProcessedAt` on the files row so the orchestrator knows the image has
   * been processed.
   *
   * Storing an empty list is intentional — it represents "scanned, no faces".
   * `facesProcessedAt IS NULL` still represents "not yet scanned".
   */
  async saveFaceDetectionResult(
    relativePath: string,
    faces: Array<{
      box: { x: number; y: number; width: number; height: number };
      confidence: number;
      embedding: Float64Array;
      attributes?: FaceAttributes;
      /** Video faces only — see `faces.frameTimeMs`. */
      frameTimeMs?: number;
      /** Video faces only — see the `faceAppearances` table. */
      appearances?: ReadonlyArray<{ startMs: number; endMs: number }>;
    }>,
    detectedAt: Date = new Date(),
  ): Promise<void> {
    const { folder, fileName } = splitPath(relativePath);
    const detectedAtMs = detectedAt.getTime();

    // A face found again (in a photo in the same place, in a video as the same
    // person) keeps its row, so its verdicts and its (possibly manual) cluster
    // assignment survive.
    const stored = await this.db.all<{
      id: number;
      boxX: number;
      boxY: number;
      boxWidth: number;
      boxHeight: number;
      frameTimeMs: number | null;
      embedding: Buffer | null;
    }>(
      `SELECT f.id, f.boxX, f.boxY, f.boxWidth, f.boxHeight, f.frameTimeMs, fe.embedding
       FROM faces f LEFT JOIN faceEmbeddings fe ON fe.faceId = f.id
       WHERE f.folder = ? AND f.fileName = ?`,
      folder,
      fileName,
    );
    const kept = matchRedetectedFaces(
      stored.map((face) => ({
        id: face.id,
        box: { x: face.boxX, y: face.boxY, width: face.boxWidth, height: face.boxHeight },
        frameTimeMs: face.frameTimeMs,
        embedding: face.embedding,
      })),
      faces.map((face) => ({ ...face, box: toCenterBoxFromTopLeft(face.box) })),
    );
    const keptIds = [...kept.values()];
    const notKept = keptIds.length ? ` AND id NOT IN (${keptIds.map(() => "?").join(", ")})` : "";
    const replaced = { where: `folder = ? AND fileName = ?${notKept}`, params: [folder, fileName, ...keptIds] };

    // Re-detection replaces this file's other face rows; subtract them from
    // their clusters' running means so the replacements don't count twice.
    await this.withdrawFaceClusterAssignments(replaced);

    const statements: Array<{ sql: string; params: unknown[] }> = [
      ...deleteFacesStatements(replaced.where, replaced.params),
    ];

    const added = faces.filter((_, index) => !kept.has(index));
    faces.forEach((face, index) => {
      const keptId = kept.get(index);
      if (keptId === undefined) return;
      const box = toCenterBoxFromTopLeft(face.box);
      const attributes = face.attributes;
      statements.push({
        sql: `UPDATE faces SET boxX = ?, boxY = ?, boxWidth = ?, boxHeight = ?, confidence = ?,
                detectedAt = ?, smileScore = ?, eyesOpenScore = ?, focusScore = ?,
                exposureScore = ?, faceAttrVersion = ?, frameTimeMs = ?
              WHERE id = ?`,
        params: [
          box.x,
          box.y,
          box.width,
          box.height,
          face.confidence,
          detectedAtMs,
          attributes?.smile ?? null,
          attributes?.eyesOpen ?? null,
          attributes?.focus ?? null,
          attributes?.exposure ?? null,
          attributes ? FACE_ATTRIBUTE_VERSION : null,
          face.frameTimeMs ?? null,
          keptId,
        ],
      });
      statements.push(
        { sql: "DELETE FROM faceAppearances WHERE faceId = ?", params: [keptId] },
        ...appearanceStatements(keptId, face.appearances),
      );
    });

    for (const face of added) {
      const centeredBox = toCenterBoxFromTopLeft(face.box);
      // The detection pass derives attributes from landmarks it already ran and
      // from the image it already decoded, so they arrive with the detection and
      // never need the backfill. Stamp the version whenever attributes were
      // computed at all — even an all-unknown result is a completed attempt.
      const attributes = face.attributes;
      statements.push({
        sql: `INSERT INTO faces
                (folder, fileName, boxX, boxY, boxWidth, boxHeight, confidence, detectedAt,
                 smileScore, eyesOpenScore, focusScore, exposureScore, faceAttrVersion,
                 frameTimeMs)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [
          folder,
          fileName,
          centeredBox.x,
          centeredBox.y,
          centeredBox.width,
          centeredBox.height,
          face.confidence,
          detectedAtMs,
          attributes?.smile ?? null,
          attributes?.eyesOpen ?? null,
          attributes?.focus ?? null,
          attributes?.exposure ?? null,
          attributes ? FACE_ATTRIBUTE_VERSION : null,
          face.frameTimeMs ?? null,
        ],
      });
    }

    statements.push({
      sql: "UPDATE files SET facesProcessedAt = ?, facesLastErrorAt = NULL WHERE folder = ? AND fileName = ?",
      params: [detectedAtMs, folder, fileName],
    });

    // Detection replaced this file's whole face set, so its quality aggregate
    // is recomputed from the same in-memory list rather than re-reading it
    // back from the rows just written — no need to defer to the backfill or
    // pay an extra round trip. An empty/no-attribute detection correctly
    // resolves to NULL (see computePhotoQualityScore).
    statements.push({
      sql: "UPDATE files SET photoQualityScore = ? WHERE folder = ? AND fileName = ?",
      params: [
        computePhotoQualityScore(
          faces.map((face) => faceAttributesToQualityInputs(face.attributes)),
        ),
        folder,
        fileName,
      ],
    });

    await this.db.transaction(statements);

    // `faces.id` is a rowid, so the embeddings can only be written once the
    // rows exist. Every row for this file other than the kept ones was just
    // created in `added` order, so reading those ids back ordered by id pairs
    // them with `added` positionally.
    const insertedIds = await this.db.all<{ id: number }>(
      `SELECT id FROM faces WHERE ${replaced.where} ORDER BY id`,
      ...replaced.params,
    );
    if (insertedIds.length === added.length) {
      const perFaceStatements: Array<{ sql: string; params: unknown[] }> = [];
      added.forEach((face, index) => {
        perFaceStatements.push(...appearanceStatements(insertedIds[index].id, face.appearances));
        const encoded = encodeEmbedding(face.embedding);
        if (encoded) {
          perFaceStatements.push({
            sql: "INSERT INTO faceEmbeddings (faceId, embedding) VALUES (?, ?)",
            params: [insertedIds[index].id, encoded],
          });
        } else {
          // No usable vector: stamp the sentinel so the clustering backfill
          // (which now selects purely on `clusterId IS NULL`) skips it forever.
          perFaceStatements.push({
            sql: "UPDATE faces SET clusterId = ? WHERE id = ?",
            params: [UNCLUSTERABLE_CLUSTER_ID, insertedIds[index].id],
          });
        }
      });
      if (perFaceStatements.length > 0) {
        await this.db.transaction(perFaceStatements);
      }
    } else {
      log.warn(
        { path: relativePath, inserted: insertedIds.length, expected: added.length },
        "Face row count did not match detection count; skipping embedding and appearance write",
      );
    }

    this.invalidateFaceClusterPCACache();
    this.invalidateStatusCountsCache();

    // Assign the fresh faces to clusters right away so the People tab reflects
    // new detections without waiting for the backfill task. Best-effort: on
    // failure the rows stay clusterId NULL and the backfill picks them up.
    try {
      const inserted = await this.db.all<{
        id: number;
        embedding: Buffer;
        confidence: number | null;
      }>(
        `SELECT f.id, fe.embedding, f.confidence
         FROM faces f
         JOIN faceEmbeddings fe ON fe.faceId = f.id
         WHERE f.folder = ? AND f.fileName = ?${notKept.replace("id NOT IN", "f.id NOT IN")}`,
        ...replaced.params,
      );
      await this.faceClusters.assignFaces(inserted);
    } catch (error) {
      log.warn(
        { err: error, path: relativePath },
        "Inline face cluster assignment failed; backfill will retry",
      );
    }
  }

  async countFacesTotal(): Promise<number> {
    const row = await this.db.get<{ total: number }>(
      "SELECT COUNT(*) AS total FROM faces",
    );
    return row?.total ?? 0;
  }

  /**
   * Subtracts a file's clustered faces from their clusters ahead of deleting
   * the face rows. Best-effort: a missed withdrawal only leaves ghost weight in
   * a centroid (displayed counts always come from live rows).
   */
  private async withdrawFaceClusterAssignments(faces: {
    where: string;
    params: unknown[];
  }): Promise<void> {
    try {
      const assigned = await this.db.all<{ clusterId: number; embedding: Buffer }>(
        `SELECT f.clusterId, fe.embedding FROM faces f
         JOIN faceEmbeddings fe ON fe.faceId = f.id
         WHERE f.id IN (SELECT id FROM faces WHERE ${faces.where}) AND f.clusterId IS NOT NULL`,
        ...faces.params,
      );
      await this.faceClusters.removeFaces(assigned);
    } catch (error) {
      log.warn(
        { err: error },
        "Face cluster withdrawal failed; centroids keep ghost weight",
      );
    }
  }

  async saveFacesFromMetadataRegions(
    relativePath: string,
    regions: Array<{
      name?: string;
      area?: { x: number; y: number; width: number; height: number };
    }>,
    detectedAt: Date = new Date(),
  ): Promise<void> {
    const faces = regions
      .filter(
        (
          region,
        ): region is {
          name?: string;
          area: { x: number; y: number; width: number; height: number };
        } =>
          Boolean(region?.area) &&
          typeof region.area?.x === "number" &&
          typeof region.area?.y === "number" &&
          typeof region.area?.width === "number" &&
          typeof region.area?.height === "number" &&
          region.area.width > 0 &&
          region.area.height > 0,
      )
      .map((region) => ({
        box: normalizeCenterArea(region.area),
        personId: typeof region.name === "string" ? personIdFromName(region.name) : null,
      }));

    if (!faces.length) {
      return;
    }

    const { folder, fileName } = splitPath(relativePath);
    const detectedAtMs = detectedAt.getTime();

    await this.withdrawFaceClusterAssignments({
      where: "folder = ? AND fileName = ?",
      params: [folder, fileName],
    });

    const statements: Array<{ sql: string; params: unknown[] }> = [
      ...deleteFacesStatements("folder = ? AND fileName = ?", [folder, fileName]),
      ...faces.map((face) => ({
        // Faces named by EXIF regions carry no recognition vector, so they get
        // no faceEmbeddings row. UNCLUSTERABLE is what keeps the clustering
        // backfill — which now selects on clusterId alone — from picking them up
        // forever; the old `LENGTH(embedding) > 0` filter used to do that job.
        sql: `INSERT INTO faces
                (folder, fileName, boxX, boxY, boxWidth, boxHeight, confidence, personId, detectedAt, clusterId)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [
          folder,
          fileName,
          face.box.x,
          face.box.y,
          face.box.width,
          face.box.height,
          1,
          face.personId,
          detectedAtMs,
          UNCLUSTERABLE_CLUSTER_ID,
        ],
      })),
      {
        sql: "UPDATE files SET facesProcessedAt = ? WHERE folder = ? AND fileName = ?",
        params: [detectedAtMs, folder, fileName],
      },
    ];

    await this.db.transaction(statements);
    this.invalidateFaceClusterPCACache();
    this.invalidateStatusCountsCache();
  }

  // --- one file's faces and a person's preview: see fileFacesQueries.ts
  getFacesForFile(relativePath: string) {
    return this.fileFaces.getFacesForFile(relativePath);
  }

  getPeopleFacesForFile(relativePath: string, options?: { includeUnclustered?: boolean }) {
    return this.fileFaces.getPeopleFacesForFile(relativePath, options);
  }

  getFaceAppearances(faceIds: readonly number[]) {
    return this.fileFaces.getFaceAppearances(faceIds);
  }

  getClusterFacePreview(clusterId: string, options?: { limit?: number; excludeFaceId?: number }) {
    return this.fileFaces.getClusterFacePreview(clusterId, options);
  }

  // --- named people: see namedPeopleQueries.ts
  listNamedPeople() {
    return this.named.listNamedPeople();
  }

  listMostSeenNamedPeople(limit: number) {
    return this.named.listMostSeenNamedPeople(limit);
  }

  getFaceClusterNames(clusterIds: number[]) {
    return this.named.getFaceClusterNames(clusterIds);
  }

  countNamedPeopleForFiles(files: Array<{ folder: string; fileName: string }>) {
    return this.named.countNamedPeopleForFiles(files);
  }

  // --- the "photo ready" attribute backfill: see faceAttributeQueries.ts
  getFilesNeedingFaceAttributes(limit: number) {
    return this.attributes.getFilesNeedingFaceAttributes(limit);
  }

  countFacesNeedingAttributes() {
    return this.attributes.countFacesNeedingAttributes();
  }

  getFaceBoxesForAttributes(relativePath: string) {
    return this.attributes.getFaceBoxesForAttributes(relativePath);
  }

  saveFaceAttributes(results: Array<{ id: number; attributes: FaceAttributes }>) {
    return this.attributes.saveFaceAttributes(results);
  }

  resetStaleFaceAttributes() {
    return this.attributes.resetStaleFaceAttributes();
  }
}
