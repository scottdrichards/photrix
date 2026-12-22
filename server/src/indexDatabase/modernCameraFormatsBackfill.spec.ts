import { describe, expect, it, jest } from "@jest/globals";
import { ExifBackfills, MODERN_CAMERA_FORMATS_BACKFILL_VERSION } from "./exifBackfills.ts";
import { withTempDb } from "./withTempDb.fixture.ts";
import { DATABASE_TEST_TIMEOUT_MS } from "./withTempDb.fixture.ts";

jest.setTimeout(DATABASE_TEST_TIMEOUT_MS);

type Row = {
  fileName: string;
  mimeType: string;
  dateTaken?: number;
  decodeError?: boolean;
  edited?: boolean;
};

const rows: Row[] = [
  { fileName: "IMG_0001.CR3", mimeType: "image/x-canon-cr3", decodeError: true },
  { fileName: "IMG_0002.CR3", mimeType: "image/x-canon-cr3", dateTaken: 1000 },
  { fileName: "IMG_0003.HIF", mimeType: "image/heif" },
  { fileName: "IMG_0004.heic", mimeType: "image/heic", dateTaken: 1000 },
  { fileName: "IMG_0005.NEF", mimeType: "image/x-nikon-nef", dateTaken: 1000, decodeError: true },
  { fileName: "IMG_0006.jpg", mimeType: "image/jpeg", decodeError: true },
  { fileName: "IMG_0007.jpg", mimeType: "image/jpeg" },
  { fileName: "IMG_0008.CR3", mimeType: "image/x-canon-cr3", edited: true },
];

describe("ExifBackfills.requeueModernCameraFormats", () => {
  it("re-queues undated CR3/HEIF for EXIF and raws for analysis, once", async () => {
    await withTempDb(async (_db, sqlite) => {
      for (const row of rows) {
        await sqlite.run(
          `INSERT INTO files (folder, fileName, mimeType, dateTaken, exifProcessedAt, analysisDecodeErrorAt, userMetadataDirtyAt)
           VALUES ('/2026/', ?, ?, ?, 1000, ?, ?)`,
          row.fileName,
          row.mimeType,
          row.dateTaken ?? null,
          row.decodeError ? 1000 : null,
          row.edited ? 1000 : null,
        );
      }
      await sqlite.exec(`PRAGMA user_version = ${MODERN_CAMERA_FORMATS_BACKFILL_VERSION - 1}`);

      const backfills = new ExifBackfills(sqlite, () => {});
      await backfills.requeueModernCameraFormats();

      const state = async () =>
        Object.fromEntries(
          (
            await sqlite.all<{
              fileName: string;
              exifProcessedAt: number | null;
              analysisDecodeErrorAt: number | null;
            }>("SELECT fileName, exifProcessedAt, analysisDecodeErrorAt FROM files")
          ).map((r) => [
            r.fileName,
            { exif: r.exifProcessedAt === null, analysis: r.analysisDecodeErrorAt === null },
          ]),
        );

      // exif/analysis: true = re-queued (or never blocked) for that stage
      expect(await state()).toEqual({
        "IMG_0001.CR3": { exif: true, analysis: true },
        "IMG_0002.CR3": { exif: false, analysis: true },
        "IMG_0003.HIF": { exif: true, analysis: true },
        "IMG_0004.heic": { exif: false, analysis: true },
        "IMG_0005.NEF": { exif: false, analysis: true },
        "IMG_0006.jpg": { exif: false, analysis: false },
        "IMG_0007.jpg": { exif: false, analysis: true },
        "IMG_0008.CR3": { exif: false, analysis: true },
      });
      expect((await sqlite.get<{ user_version: number }>("PRAGMA user_version"))?.user_version).toBe(
        MODERN_CAMERA_FORMATS_BACKFILL_VERSION,
      );

      // Runs once: a CR3 stamped again afterwards stays stamped.
      await sqlite.run("UPDATE files SET exifProcessedAt = 2000 WHERE fileName = 'IMG_0001.CR3'");
      await backfills.requeueModernCameraFormats();
      expect((await state())["IMG_0001.CR3"].exif).toBe(false);
    });
  });
});
