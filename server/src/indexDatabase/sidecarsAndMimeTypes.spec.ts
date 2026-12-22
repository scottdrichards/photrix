import { describe, expect, it, jest } from "@jest/globals";
import type { FileRecord } from "./fileRecord.type.ts";
import { splitPath } from "./utils/pathUtils.ts";
import { withTempDb } from "./withTempDb.fixture.ts";
import { DATABASE_TEST_TIMEOUT_MS } from "./withTempDb.fixture.ts";

jest.setTimeout(DATABASE_TEST_TIMEOUT_MS);

const everything = { folder: { folder: "/", recursive: true } };
const metadata: Array<keyof FileRecord> = ["mimeType"];

const record = (relativePath: string, mimeType: string | null): FileRecord => {
  const { folder, fileName } = splitPath(relativePath);
  return { folder, fileName, mimeType };
};

describe("file listing excludes sidecars", () => {
  it("lists photos, raws and documents but not .xmp/.pp3/.thm/.lrv/.DS_Store", async () => {
    await withTempDb(async (db) => {
      await db.files.addFile(record("trip/IMG_1.CR2", "image/x-canon-cr2"));
      await db.files.addFile(record("trip/IMG_2.jpg", "image/jpeg"));
      await db.files.addFile(record("trip/notes.pdf", "application/pdf"));
      for (const name of [
        "IMG_1.CR2.xmp",
        "IMG_2.XMP",
        "IMG_1.pp3",
        "MVI_3.THM",
        "GH01.LRV",
        ".DS_Store",
      ]) {
        await db.files.addFile(record(`trip/${name}`, null));
      }

      const result = await db.queryFiles({
        filter: everything,
        metadata,
        pageSize: 50,
        page: 1,
      });
      expect(result.items.map((item) => item.fileName).sort()).toEqual([
        "IMG_1.CR2",
        "IMG_2.jpg",
        "notes.pdf",
      ]);
      expect(result.total).toBe(3);
      // Page size 1 forces the total to come from the COUNT query, not the rows.
      expect(
        (await db.queryFiles({ filter: everything, metadata, pageSize: 1, page: 1 }))
          .total,
      ).toBe(3);
    });
  });
});

describe("reconcileMissingMimeTypes", () => {
  it("types a .CR2 indexed with no MIME type and puts it back on the EXIF queue", async () => {
    await withTempDb(async (db, sqlite) => {
      const stamped = Date.UTC(2026, 0, 1);
      for (const fileName of ["IMG_0001.CR2", "IMG_0001.xmp", "song.m4a_unknown"]) {
        await sqlite.run(
          "INSERT INTO files (folder, fileName, mimeType, exifProcessedAt) VALUES (?, ?, NULL, ?)",
          "/trip/",
          fileName,
          stamped,
        );
      }

      expect(await db.files.reconcileMissingMimeTypes()).toBe(1);

      const raw = await db.files.getFileRecord("/trip/IMG_0001.CR2");
      expect(raw?.mimeType).toBe("image/x-canon-cr2");
      expect(raw?.exifProcessedAt).toBeUndefined();

      const sidecar = await db.files.getFileRecord("/trip/IMG_0001.xmp");
      expect(sidecar?.mimeType).toBeNull();
      expect(sidecar?.exifProcessedAt).toBe(new Date(stamped).toISOString());

      // Idempotent: nothing left to fix on the next start.
      expect(await db.files.reconcileMissingMimeTypes()).toBe(0);
    });
  });

  it("types a Canon .HIF indexed with no MIME type as HEIF", async () => {
    await withTempDb(async (db, sqlite) => {
      await sqlite.run(
        "INSERT INTO files (folder, fileName, mimeType, exifProcessedAt) VALUES ('/trip/', 'IMG_0002.HIF', NULL, ?)",
        Date.UTC(2026, 0, 1),
      );

      expect(await db.files.reconcileMissingMimeTypes()).toBe(1);

      const heif = await db.files.getFileRecord("/trip/IMG_0002.HIF");
      expect(heif?.mimeType).toBe("image/heif");
      expect(heif?.exifProcessedAt).toBeUndefined();
    });
  });
});
