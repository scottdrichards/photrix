import { describe, expect, it, jest } from "@jest/globals";
import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { DATABASE_TEST_TIMEOUT_MS, withTempDb } from "../indexDatabase/withTempDb.fixture.ts";
import type { IndexDatabase } from "../indexDatabase/indexDatabase.ts";
import { fileSystemScanFolder } from "./fileSystemScanFolder.ts";
import { processFileHashes } from "./processFileHashes.ts";
import { processFileInfoMetadata } from "./processFileInfo.ts";

jest.setTimeout(DATABASE_TEST_TIMEOUT_MS);

type HashRow = {
  fileName: string;
  quickHash: string | null;
  fullHash: string | null;
  hashedSize: number | null;
  hashErrorAt: number | null;
};

describe("processFileHashes", () => {
  it("stores quick and full hashes, and a re-sync clears them", async () => {
    await withTempDb(async (db, sqlite) => {
      const bytes = Buffer.from("a photo's bytes");
      await mkdir(path.join(db.storagePath, "trip"), { recursive: true });
      await writeFile(path.join(db.storagePath, "trip", "a.jpg"), bytes);
      await db.files.addOrUpdateFileData("trip/a.jpg", {
        mimeType: "image/jpeg",
        sizeInBytes: bytes.length,
        infoProcessedAt: new Date().toISOString(),
      });
      // Indexed and info-processed, but gone from disk: marked failed, not retried.
      await db.files.addOrUpdateFileData("trip/gone.jpg", {
        mimeType: "image/jpeg",
        sizeInBytes: 10,
        infoProcessedAt: new Date().toISOString(),
      });
      // Not through the info pass yet: left for later.
      await db.files.addPaths(["trip/new.jpg"]);

      await processFileHashes(db).onComplete();

      const rows = () =>
        sqlite.all<HashRow>(
          "SELECT fileName, quickHash, fullHash, hashedSize, hashErrorAt FROM files ORDER BY fileName",
        );
      const [a, gone, fresh] = await rows();
      expect(a).toMatchObject({
        fileName: "a.jpg",
        quickHash: createHash("sha256").update(`${bytes.length}:`).update(bytes).digest("hex"),
        fullHash: createHash("sha256").update(bytes).digest("hex"),
        hashedSize: bytes.length,
        hashErrorAt: null,
      });
      expect(gone).toMatchObject({ fileName: "gone.jpg", quickHash: null });
      expect(gone.hashErrorAt).not.toBeNull();
      expect(fresh).toMatchObject({ fileName: "new.jpg", quickHash: null, hashErrorAt: null });

      await db.files.markFileForResync("trip/a.jpg");
      expect((await rows())[0]).toMatchObject({ quickHash: null, fullHash: null, hashedSize: null });
    });
  });

  describe("edits of a file dropped from the index", () => {
    const PHOTO = Buffer.alloc(300 * 1024, 5);
    const put = async (db: IndexDatabase, relativePath: string, bytes = PHOTO) => {
      await mkdir(path.dirname(path.join(db.storagePath, relativePath)), { recursive: true });
      await writeFile(path.join(db.storagePath, relativePath), bytes);
    };
    const index = async (db: IndexDatabase) => {
      await fileSystemScanFolder(db).onComplete();
      await processFileInfoMetadata(db).onComplete();
      await processFileHashes(db).onComplete();
    };

    it("come back when the same bytes turn up again", async () => {
      await withTempDb(async (db) => {
        // Another photo, so a scan without a.jpg doesn't read as an unmounted share.
        await put(db, "other.jpg", Buffer.alloc(1000, 9));
        await put(db, "a.jpg");
        await index(db);
        await db.files.updateUserMetadata("a.jpg", { rating: 4, tags: ["kept"] });

        // Gone from the library for a while: the scan drops it.
        await rm(path.join(db.storagePath, "a.jpg"));
        await index(db);
        expect(await db.files.getFileRecord("a.jpg")).toBeUndefined();

        await put(db, "back/later.jpg");
        await index(db);
        expect(await db.files.getFileRecord("back/later.jpg")).toMatchObject({
          rating: 4,
          tags: ["kept"],
        });
      });
    });

    it("stay put when two files with those bytes turn up", async () => {
      await withTempDb(async (db) => {
        // Another photo, so a scan without a.jpg doesn't read as an unmounted share.
        await put(db, "other.jpg", Buffer.alloc(1000, 9));
        await put(db, "a.jpg");
        await index(db);
        await db.files.updateUserMetadata("a.jpg", { rating: 4 });
        await rm(path.join(db.storagePath, "a.jpg"));
        await index(db);

        await put(db, "one/x.jpg");
        await put(db, "two/y.jpg");
        await index(db);
        expect((await db.files.getFileRecord("one/x.jpg"))?.rating).toBeUndefined();
        expect((await db.files.getFileRecord("two/y.jpg"))?.rating).toBeUndefined();
      });
    });
  });
});
