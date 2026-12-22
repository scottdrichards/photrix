import { describe, it, expect, jest } from "@jest/globals";
import { CAPTURE_METADATA_BACKFILL_VERSION, ExifBackfills } from "./exifBackfills.ts";
import { withTempDb } from "./withTempDb.fixture.ts";
import { DATABASE_TEST_TIMEOUT_MS } from "./withTempDb.fixture.ts";

jest.setTimeout(DATABASE_TEST_TIMEOUT_MS);

const rows = [
  { fileName: "IMG_0001.MOV", mimeType: "video/quicktime", dirty: null, processed: 1000 },
  { fileName: "GX010001.MP4", mimeType: "video/mp4", dirty: null, processed: 1000 },
  { fileName: "edited.mp4", mimeType: "video/mp4", dirty: 5, processed: 1000 },
  { fileName: "IMG_0002.HEIC", mimeType: "image/heic", dirty: null, processed: 1000 },
  { fileName: "edited.jpg", mimeType: "image/jpeg", dirty: 5, processed: 1000 },
  { fileName: "pending.jpg", mimeType: "image/jpeg", dirty: null, processed: null },
  { fileName: "notes.pdf", mimeType: "application/pdf", dirty: null, processed: 1000 },
];

describe("ExifBackfills.requeueCaptureMetadata", () => {
  it("re-queues every video and every unedited image, once", async () => {
    await withTempDb(async (_db, sqlite) => {
      for (const row of rows) {
        await sqlite.run(
          `INSERT INTO files (folder, fileName, mimeType, userMetadataDirtyAt, exifProcessedAt)
           VALUES ('/2026/', ?, ?, ?, ?)`,
          row.fileName,
          row.mimeType,
          row.dirty,
          row.processed,
        );
      }
      await sqlite.exec(`PRAGMA user_version = ${CAPTURE_METADATA_BACKFILL_VERSION - 1}`);

      const backfills = new ExifBackfills(sqlite, () => {});
      await backfills.requeueCaptureMetadata();

      const queued = async () =>
        (
          await sqlite.all<{ fileName: string }>(
            "SELECT fileName FROM files WHERE exifProcessedAt IS NULL ORDER BY fileName",
          )
        ).map((r) => r.fileName);

      expect(await queued()).toEqual([
        "GX010001.MP4",
        "IMG_0001.MOV",
        "IMG_0002.HEIC",
        "edited.mp4",
        "pending.jpg",
      ]);
      const version = await sqlite.get<{ user_version: number }>("PRAGMA user_version");
      expect(version?.user_version).toBe(CAPTURE_METADATA_BACKFILL_VERSION);

      await sqlite.run("UPDATE files SET exifProcessedAt = 2000");
      await backfills.requeueCaptureMetadata();
      expect(await queued()).toEqual([]);
    });
  });
});
