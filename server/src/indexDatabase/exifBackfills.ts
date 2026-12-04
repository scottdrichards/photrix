import type { AsyncSqlite } from "../common/asyncSqlite.ts";
import {
  IOS_WHOLE_SECOND_NAME_PATTERN,
  SCREEN_CAPTURE_NAME_PATTERN,
} from "../fileHandling/screenCapture.ts";
import { getLogger } from "../observability/logger.ts";

const log = getLogger("IndexDatabase");

// PRAGMA user_version marking that the one-time EXIF re-extraction pass for the
// new human-authored `description` column has been queued. Bumps the monotonic
// scheme above MERGED_SIMILARITY_RESCORE_VERSION. Clears exifProcessedAt on
// already-processed images so processExifMetadata re-reads their headers and
// fills in `description` (and any other fields added since they were scanned).
const EXIF_DESCRIPTION_BACKFILL_VERSION = 3;

// PRAGMA user_version marking that HEIC/HEIF files have been re-queued for
// EXIF re-scan so the new embeddedVideoLength column (Samsung motion photos)
// gets populated for existing files.
const HEIC_EMBEDDED_VIDEO_BACKFILL_VERSION = 5;

// PRAGMA user_version marking that all images have been re-queued for EXIF
// re-scan so the `tags` column (XMP dc:subject / IPTC Keywords /
// lr:hierarchicalSubject — human-authored keyword/person tags, e.g. "Jeffrey
// Goodsell; Timothy Goodsell") gets backfilled. The `tags` field mapping in
// fileUtils.ts's exifFieldMapping has existed since before
// EXIF_DESCRIPTION_BACKFILL_VERSION (3) ran, but as of 2026-08-31 zero of
// ~195k indexed files had a non-null `tags` value even though exifr
// correctly extracts it from real library files on demand — the one full
// library re-scan that would have populated it (v3, for `description`) ran
// before the extraction path worked end-to-end (and separately, IPTC segment
// parsing was never enabled — see the `iptc: true` fix alongside this
// migration). Re-queuing is required, not just fixing the extractor, because
// nothing else invalidates exifProcessedAt on ordinary code changes.
const TAGS_BACKFILL_VERSION = 6;

// PRAGMA user_version marking that the `isScreenCapture` column has been
// filled for files indexed before it existed (see flagScreenCaptures).
export const SCREEN_CAPTURE_BACKFILL_VERSION = 7;

// PRAGMA user_version marking that files were re-queued for the fuller capture
// metadata read (see requeueCaptureMetadata). 9, not 8: open PR #199's
// MODERN_CAMERA_FORMATS_BACKFILL_VERSION already claims 8, and has to land
// first or its migration is skipped.
export const CAPTURE_METADATA_BACKFILL_VERSION = 9;

/**
 * One-time re-queues of already-processed files for EXIF re-scan, each gated by
 * PRAGMA user_version. They only clear `exifProcessedAt`; nothing is re-read
 * here. `invalidateStatusCounts` drops the cached "missing metadata" count.
 */
export class ExifBackfills {
  constructor(
    private readonly db: AsyncSqlite,
    private readonly invalidateStatusCounts: () => void,
  ) {}

  /**
   * One-time migration (gated by PRAGMA user_version) that re-queues images for
   * EXIF extraction so the newly-added human-authored `description` column is
   * backfilled from their file headers. Images scanned before the column existed
   * carry a non-null exifProcessedAt, so processExifMetadata would otherwise skip
   * them forever. Clearing exifProcessedAt (only for already-processed images)
   * puts them back on the "needs EXIF" queue; the re-read is header-only and the
   * extraction is idempotent for every other field. New files are unaffected.
   */
  async backfillExifDescriptions(): Promise<void> {
    const versionRow = await this.db.get<{ user_version: number }>("PRAGMA user_version");
    if ((versionRow?.user_version ?? 0) >= EXIF_DESCRIPTION_BACKFILL_VERSION) return;

    const result = await this.db.run(
      `UPDATE files SET exifProcessedAt = NULL
       WHERE exifProcessedAt IS NOT NULL
         AND mimeType LIKE 'image/%'
         AND description IS NULL`,
    );

    await this.db.exec(`PRAGMA user_version = ${EXIF_DESCRIPTION_BACKFILL_VERSION}`);
    this.invalidateStatusCounts();
    log.info(
      { requeued: result?.changes ?? 0 },
      "Re-queued images for EXIF re-scan to backfill human descriptions",
    );
  }

  /**
   * One-time migration (gated by PRAGMA user_version) that re-queues every
   * already-processed image for EXIF re-scan so the `tags` column (see
   * TAGS_BACKFILL_VERSION above) gets backfilled from XMP dc:subject / IPTC
   * Keywords / lr:hierarchicalSubject. Scoped to `tags IS NULL` so it never
   * re-queues (and thus never clobbers) a file whose tags were already
   * extracted or user-edited in-app.
   */
  async backfillTags(): Promise<void> {
    const versionRow = await this.db.get<{ user_version: number }>("PRAGMA user_version");
    if ((versionRow?.user_version ?? 0) >= TAGS_BACKFILL_VERSION) return;

    const result = await this.db.run(
      `UPDATE files SET exifProcessedAt = NULL
       WHERE exifProcessedAt IS NOT NULL
         AND mimeType LIKE 'image/%'
         AND tags IS NULL`,
    );

    await this.db.exec(`PRAGMA user_version = ${TAGS_BACKFILL_VERSION}`);
    this.invalidateStatusCounts();
    log.info(
      { requeued: result?.changes ?? 0 },
      "Re-queued images for EXIF re-scan to backfill human-authored tags/keywords",
    );
  }

  /**
   * One-time migration (gated by PRAGMA user_version) for the `isScreenCapture`
   * column. Two steps:
   *
   * 1. Flags, in SQL, every file the name rules of classifyScreenCapture catch:
   *    `Screenshot_…` / `Screen Recording …` names, and iOS whole-second
   *    `…000_iOS.png|jpg` names with no camera make.
   * 2. Re-queues for EXIF re-read only the small set that could still carry
   *    iOS's "Screenshot" marker without a matching name: PNGs, and `_iOS`
   *    JPEGs, with no camera make. Rows edited in-app are skipped, since a
   *    re-read would overwrite their description/rating/tags with the file's.
   *    The re-read writes isScreenCapture for every row it touches.
   *
   * Rows left NULL are read as "not a capture" by every consumer.
   */
  async flagScreenCaptures(): Promise<void> {
    const versionRow = await this.db.get<{ user_version: number }>("PRAGMA user_version");
    if ((versionRow?.user_version ?? 0) >= SCREEN_CAPTURE_BACKFILL_VERSION) return;

    const flagged = await this.db.run(
      `UPDATE files SET isScreenCapture = 1
       WHERE COALESCE(isScreenCapture, 0) = 0
         AND (lower(fileName) REGEXP ?
           OR (mimeType LIKE 'image/%'
               AND COALESCE(trim(cameraMake), '') = ''
               AND lower(fileName) REGEXP ?))`,
      SCREEN_CAPTURE_NAME_PATTERN,
      IOS_WHOLE_SECOND_NAME_PATTERN,
    );

    const requeued = await this.db.run(
      `UPDATE files SET exifProcessedAt = NULL
       WHERE exifProcessedAt IS NOT NULL
         AND isScreenCapture IS NULL
         AND userMetadataDirtyAt IS NULL
         AND COALESCE(trim(cameraMake), '') = ''
         AND (mimeType = 'image/png'
           OR (mimeType = 'image/jpeg' AND lower(fileName) LIKE '%\\_ios.%' ESCAPE '\\'))`,
    );

    await this.db.exec(`PRAGMA user_version = ${SCREEN_CAPTURE_BACKFILL_VERSION}`);
    this.invalidateStatusCounts();
    log.info(
      { flagged: flagged?.changes ?? 0, requeued: requeued?.changes ?? 0 },
      "Flagged screen captures by name; re-queued possible iOS captures for EXIF re-read",
    );
  }

  /**
   * One-time (PRAGMA user_version 9) re-queue for the fuller capture metadata
   * read: video location, camera, software and local capture time from
   * container tags and GoPro telemetry; for photos the f-number (never read
   * before), EXIF LensModel, the UTC offset, altitude, software, and the
   * digitized date when there is no original one. Every video, and every
   * image without in-app edits (a re-read would overwrite edited
   * description/rating/tags with the file's).
   */
  async requeueCaptureMetadata(): Promise<void> {
    const versionRow = await this.db.get<{ user_version: number }>("PRAGMA user_version");
    if ((versionRow?.user_version ?? 0) >= CAPTURE_METADATA_BACKFILL_VERSION) return;

    const result = await this.db.run(
      `UPDATE files SET exifProcessedAt = NULL
       WHERE exifProcessedAt IS NOT NULL
         AND (mimeType LIKE 'video/%'
           OR (mimeType LIKE 'image/%' AND userMetadataDirtyAt IS NULL))`,
    );

    await this.db.exec(`PRAGMA user_version = ${CAPTURE_METADATA_BACKFILL_VERSION}`);
    this.invalidateStatusCounts();
    log.info(
      { requeued: result?.changes ?? 0 },
      "Re-queued videos and images for EXIF re-scan to read fuller capture metadata",
    );
  }

  async backfillHeicEmbeddedVideoDetection(): Promise<void> {
    const versionRow = await this.db.get<{ user_version: number }>("PRAGMA user_version");
    if ((versionRow?.user_version ?? 0) >= HEIC_EMBEDDED_VIDEO_BACKFILL_VERSION) return;

    const result = await this.db.run(
      `UPDATE files SET exifProcessedAt = NULL
       WHERE exifProcessedAt IS NOT NULL
         AND mimeType IN ('image/heic', 'image/heif')`,
    );

    await this.db.exec(`PRAGMA user_version = ${HEIC_EMBEDDED_VIDEO_BACKFILL_VERSION}`);
    this.invalidateStatusCounts();
    log.info(
      { requeued: result?.changes ?? 0 },
      "Re-queued HEIC/HEIF files for EXIF re-scan to detect embedded Samsung motion photos",
    );
  }
}
