import { describe, it, expect, jest } from "@jest/globals";
import { ExifBackfills, SCREEN_CAPTURE_BACKFILL_VERSION } from "./exifBackfills.ts";
import { withTempDb } from "./withTempDb.fixture.ts";
import { DATABASE_TEST_TIMEOUT_MS } from "./withTempDb.fixture.ts";

jest.setTimeout(DATABASE_TEST_TIMEOUT_MS);

type Row = {
  fileName: string;
  mimeType: string;
  cameraMake?: string;
  userMetadataDirtyAt?: number;
};

const rows: Row[] = [
  { fileName: "Screenshot_20260412-081530_Maps.jpg", mimeType: "image/jpeg" },
  { fileName: "Screen_Recording_20260412-081530.mp4", mimeType: "video/mp4" },
  { fileName: "20261201_145135000_iOS.jpg", mimeType: "image/jpeg" },
  { fileName: "20261201_145135000_iOS.png", mimeType: "image/png" },
  // not captures by name:
  { fileName: "20261101_212551221_iOS.jpg", mimeType: "image/jpeg" },
  { fileName: "20261101_212551000_iOS.heic", mimeType: "image/heic", cameraMake: "Apple" },
  { fileName: "20261101_212552000_iOS.jpg", mimeType: "image/jpeg", cameraMake: "Apple" },
  { fileName: "Portrait_Grade3_Fall.jpg", mimeType: "image/jpeg" },
  { fileName: "frame_000123.png", mimeType: "image/png" },
  { fileName: "edited_000124.png", mimeType: "image/png", userMetadataDirtyAt: 1 },
  { fileName: "IMG_4411.JPG", mimeType: "image/jpeg", cameraMake: "Canon" },
];

describe("ExifBackfills.flagScreenCaptures", () => {
  it("flags captures by name, re-queues only possible marker-only captures, and runs once", async () => {
    await withTempDb(async (_db, sqlite) => {
      for (const row of rows) {
        await sqlite.run(
          `INSERT INTO files (folder, fileName, mimeType, cameraMake, userMetadataDirtyAt, exifProcessedAt)
           VALUES ('/2026/', ?, ?, ?, ?, 1000)`,
          row.fileName,
          row.mimeType,
          row.cameraMake ?? null,
          row.userMetadataDirtyAt ?? null,
        );
      }
      await sqlite.exec("PRAGMA user_version = 6");

      const backfills = new ExifBackfills(sqlite, () => {});
      await backfills.flagScreenCaptures();

      const state = async () =>
        Object.fromEntries(
          (
            await sqlite.all<{ fileName: string; isScreenCapture: number | null; exifProcessedAt: number | null }>(
              "SELECT fileName, isScreenCapture, exifProcessedAt FROM files",
            )
          ).map((r) => [r.fileName, { flag: r.isScreenCapture, requeued: r.exifProcessedAt === null }]),
        );

      expect(await state()).toEqual({
        "Screenshot_20260412-081530_Maps.jpg": { flag: 1, requeued: false },
        "Screen_Recording_20260412-081530.mp4": { flag: 1, requeued: false },
        "20261201_145135000_iOS.jpg": { flag: 1, requeued: false },
        "20261201_145135000_iOS.png": { flag: 1, requeued: false },
        // _iOS JPEG with no make: could carry the marker, so it is re-read
        "20261101_212551221_iOS.jpg": { flag: null, requeued: true },
        "20261101_212551000_iOS.heic": { flag: null, requeued: false },
        "20261101_212552000_iOS.jpg": { flag: null, requeued: false },
        "Portrait_Grade3_Fall.jpg": { flag: null, requeued: false },
        // no-make PNG: re-read
        "frame_000123.png": { flag: null, requeued: true },
        // edited in-app: never re-read
        "edited_000124.png": { flag: null, requeued: false },
        "IMG_4411.JPG": { flag: null, requeued: false },
      });

      const version = await sqlite.get<{ user_version: number }>("PRAGMA user_version");
      expect(version?.user_version).toBe(SCREEN_CAPTURE_BACKFILL_VERSION);

      // Gated: a second run changes nothing.
      await sqlite.run("UPDATE files SET exifProcessedAt = 2000 WHERE exifProcessedAt IS NULL");
      const before = await state();
      await backfills.flagScreenCaptures();
      expect(await state()).toEqual(before);
    });
  });
});
