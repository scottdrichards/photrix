import { describe, expect, it, jest } from "@jest/globals";
import { ExifBackfills, LIBHEIF_HEIF_BACKFILL_VERSION } from "./exifBackfills.ts";
import { DATABASE_TEST_TIMEOUT_MS, withTempDb } from "./withTempDb.fixture.ts";

jest.setTimeout(DATABASE_TEST_TIMEOUT_MS);

type Row = {
  fileName: string;
  mimeType: string;
  cameraMake?: string;
  latitude?: number;
  edited?: boolean;
};

const rows: Row[] = [
  { fileName: "bare.heic", mimeType: "image/heic" },
  { fileName: "bare.heif", mimeType: "image/heif" },
  { fileName: "camera.heic", mimeType: "image/heic", cameraMake: "Apple" },
  { fileName: "located.heic", mimeType: "image/heic", latitude: 44.46 },
  { fileName: "edited.heic", mimeType: "image/heic", edited: true },
  { fileName: "bare.jpg", mimeType: "image/jpeg" },
];

describe("ExifBackfills.requeueLibheifHeif", () => {
  it("re-queues HEIF files with no camera and no location, once", async () => {
    await withTempDb(async (_db, sqlite) => {
      for (const row of rows) {
        await sqlite.run(
          `INSERT INTO files (folder, fileName, mimeType, cameraMake, locationLatitude, exifProcessedAt, userMetadataDirtyAt)
           VALUES ('/2026/', ?, ?, ?, ?, 1000, ?)`,
          row.fileName,
          row.mimeType,
          row.cameraMake ?? null,
          row.latitude ?? null,
          row.edited ? 1000 : null,
        );
      }
      await sqlite.exec(`PRAGMA user_version = ${LIBHEIF_HEIF_BACKFILL_VERSION - 1}`);

      const backfills = new ExifBackfills(sqlite, () => {});
      await backfills.requeueLibheifHeif();

      const requeued = async () =>
        (
          await sqlite.all<{ fileName: string }>(
            "SELECT fileName FROM files WHERE exifProcessedAt IS NULL ORDER BY fileName",
          )
        ).map((r) => r.fileName);
      expect(await requeued()).toEqual(["bare.heic", "bare.heif"]);
      expect(
        (await sqlite.get<{ user_version: number }>("PRAGMA user_version"))?.user_version,
      ).toBe(LIBHEIF_HEIF_BACKFILL_VERSION);

      await sqlite.run("UPDATE files SET exifProcessedAt = 2000");
      await backfills.requeueLibheifHeif();
      expect(await requeued()).toEqual([]);
    });
  });
});
