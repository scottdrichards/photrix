import type { AsyncSqlite } from "../../common/asyncSqlite.ts";
import { joinPath, splitPath } from "../../indexDatabase/utils/pathUtils.ts";
import { getLogger } from "../../observability/logger.ts";
import { FACE_ATTRIBUTE_VERSION } from "../../faceDetection/faceAttributes.ts";
import type { FaceAttributes } from "../../faceDetection/faceDetector.type.ts";
import {
  computePhotoQualityScore,
  type FaceQualityInputs,
} from "../../faceDetection/photoQuality.ts";

const log = getLogger("faces");

// PRAGMA user_version marking that stale per-face "photo ready" attributes have
// been reset for re-derivation at FACE_ATTRIBUTE_VERSION (see
// resetStaleFaceAttributes). Bump *both* this and FACE_ATTRIBUTE_VERSION when
// the derivation in python/face_attributes.py changes in a way that should
// invalidate existing scores.
const FACE_ATTRIBUTE_RESET_VERSION = 4;

/** The "photo ready" attribute backfill: which faces still need scoring, storing the scores, and each file's quality score from them. */
export class FaceAttributeQueries {
  constructor(private readonly db: AsyncSqlite) {}

  /**
   * Next files holding faces that have never been scored for "photo ready"
   * attributes, oldest-path first.
   *
   * Served entirely by the partial `needing_attributes` index, which only
   * contains outstanding faces — so this stays cheap as the backfill drains and
   * costs nothing once it is done. `DISTINCT ... LIMIT` over an index ordered by
   * (folder, fileName) stops after `limit` files instead of grouping the table.
   */
  async getFilesNeedingFaceAttributes(limit: number): Promise<string[]> {
    const rows = await this.db.all<{ folder: string; fileName: string }>(
      `SELECT DISTINCT folder, fileName FROM faces
       WHERE faceAttrVersion IS NULL
       LIMIT ?`,
      limit,
    );
    return rows.map((row) => joinPath(row.folder, row.fileName));
  }

  /** How many faces are still waiting for attribute derivation. */
  async countFacesNeedingAttributes(): Promise<number> {
    const row = await this.db.get<{ total: number }>(
      "SELECT COUNT(*) AS total FROM faces WHERE faceAttrVersion IS NULL",
    );
    return row?.total ?? 0;
  }

  /**
   * The stored faces of one file, as top-left normalized boxes — the shape the
   * attribute worker wants. Deliberately does not read `embedding`, so this is
   * an index-only read.
   */
  async getFaceBoxesForAttributes(
    relativePath: string,
  ): Promise<
    Array<{ id: number; box: { x: number; y: number; width: number; height: number } }>
  > {
    const { folder, fileName } = splitPath(relativePath);
    const rows = await this.db.all<{
      id: number;
      boxX: number;
      boxY: number;
      boxWidth: number;
      boxHeight: number;
    }>(
      `SELECT id, boxX, boxY, boxWidth, boxHeight FROM faces
       WHERE folder = ? AND fileName = ? AND faceAttrVersion IS NULL`,
      folder,
      fileName,
    );
    return rows.map((row) => ({
      id: row.id,
      // Stored boxes are centre-based; the worker (like the detector) speaks
      // top-left.
      box: {
        x: row.boxX - row.boxWidth / 2,
        y: row.boxY - row.boxHeight / 2,
        width: row.boxWidth,
        height: row.boxHeight,
      },
    }));
  }

  /**
   * Writes derived attributes onto existing face rows by id.
   *
   * Never touches clusterId/embedding, so backfilling attributes cannot disturb
   * People clustering. `faceAttrVersion` is stamped for every id passed in —
   * including faces every attribute came back unknown for — so an unjudgeable
   * face leaves the queue instead of being retried on every pass.
   */
  async saveFaceAttributes(
    results: Array<{ id: number; attributes: FaceAttributes }>,
  ): Promise<void> {
    if (results.length === 0) return;
    await this.db.transaction(
      results.map(({ id, attributes }) => ({
        sql: `UPDATE faces
              SET smileScore = ?, eyesOpenScore = ?, focusScore = ?, exposureScore = ?,
                  faceAttrVersion = ?
              WHERE id = ?`,
        params: [
          attributes.smile ?? null,
          attributes.eyesOpen ?? null,
          attributes.focus ?? null,
          attributes.exposure ?? null,
          FACE_ATTRIBUTE_VERSION,
          id,
        ],
      })),
    );

    // The backfill scores faces in id batches that may span several files
    // (unlike saveFaceDetectionResult, which already has one file's whole face
    // set in memory), so the affected files have to be looked up here instead.
    await this.recomputePhotoQualityScoreForFaces(results.map(({ id }) => id));
  }

  /**
   * Recomputes and stores `files.photoQualityScore` for every file that owns
   * any of the given face ids, from that file's currently-scored faces. Safe
   * to call after any write to the attribute columns — it always reflects
   * whatever has been scored so far, converging as the backfill drains rather
   * than needing to be "done" up front.
   */
  private async recomputePhotoQualityScoreForFaces(faceIds: number[]): Promise<void> {
    if (faceIds.length === 0) return;

    const placeholders = faceIds.map(() => "?").join(", ");
    const affectedFiles = await this.db.all<{ folder: string; fileName: string }>(
      `SELECT DISTINCT folder, fileName FROM faces WHERE id IN (${placeholders})`,
      ...faceIds,
    );

    for (const { folder, fileName } of affectedFiles) {
      // Only faces that have actually been scored (faceAttrVersion IS NOT
      // NULL) contribute — an unscored sibling face contributes no
      // information yet, same as if it weren't detected at all.
      const faceRows = await this.db.all<FaceQualityInputs>(
        `SELECT smileScore, eyesOpenScore, focusScore, exposureScore FROM faces
         WHERE folder = ? AND fileName = ? AND faceAttrVersion IS NOT NULL`,
        folder,
        fileName,
      );
      await this.db.run(
        "UPDATE files SET photoQualityScore = ? WHERE folder = ? AND fileName = ?",
        computePhotoQualityScore(faceRows),
        folder,
        fileName,
      );
    }
  }

  /**
   * One-time migration (gated by PRAGMA user_version) that returns faces scored
   * by a *superseded* attribute derivation to the backfill queue.
   *
   * Adding the attribute columns themselves needs no migration — prepareTables
   * ALTERs them in as NULL, which already reads as "never scored" and is picked
   * up incrementally by the attribute task. This step exists for the other case:
   * when `FACE_ATTRIBUTE_VERSION` is bumped because the derivation improved,
   * rows carrying the old version must go back on the queue. Clearing the
   * version (rather than the scores) leaves the old values readable until the
   * new ones land, so the filter keeps working during the re-derivation.
   *
   * On a fresh install and on the first release of the feature this matches no
   * rows and is a no-op. Idempotent: a re-run finds nothing below the current
   * version.
   */
  async resetStaleFaceAttributes(): Promise<void> {
    const versionRow = await this.db.get<{ user_version: number }>("PRAGMA user_version");
    if ((versionRow?.user_version ?? 0) >= FACE_ATTRIBUTE_RESET_VERSION) return;

    const result = await this.db.run(
      "UPDATE faces SET faceAttrVersion = NULL WHERE faceAttrVersion < ?",
      FACE_ATTRIBUTE_VERSION,
    );

    await this.db.exec(`PRAGMA user_version = ${FACE_ATTRIBUTE_RESET_VERSION}`);
    log.info(
      { requeued: result?.changes ?? 0, version: FACE_ATTRIBUTE_VERSION },
      "Re-queued faces for photo-ready attribute derivation",
    );
  }
}
