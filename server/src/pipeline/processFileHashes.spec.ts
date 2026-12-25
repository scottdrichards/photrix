import { describe, expect, it, jest } from "@jest/globals";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { DATABASE_TEST_TIMEOUT_MS, withTempDb } from "../indexDatabase/withTempDb.fixture.ts";
import { processFileHashes } from "./processFileHashes.ts";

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
});
