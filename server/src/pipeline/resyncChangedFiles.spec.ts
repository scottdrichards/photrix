import { describe, expect, it, jest } from "@jest/globals";
import { appendFile, mkdir, stat, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AsyncSqlite } from "../common/asyncSqlite.ts";
import type { IndexDatabase } from "../indexDatabase/indexDatabase.ts";
import {
  DATABASE_TEST_TIMEOUT_MS,
  withTempDb,
} from "../indexDatabase/withTempDb.fixture.ts";
import { fileSystemScanFolder } from "./fileSystemScanFolder.ts";
import { processFileHashes } from "./processFileHashes.ts";
import { processFileInfoMetadata } from "./processFileInfo.ts";

jest.setTimeout(DATABASE_TEST_TIMEOUT_MS);

const FILE = "2026/clip.mp4";
const BYTES = Buffer.alloc(300 * 1024, 3);
const longAgo = new Date("2015-06-01T12:00:00Z");

const absolute = (db: IndexDatabase) => path.join(db.storagePath, FILE);
const scan = (db: IndexDatabase) => fileSystemScanFolder(db).onComplete();

/** Puts a file on disk and takes it through the scan and the file info pass. */
const indexFile = async (db: IndexDatabase, bytes: Buffer) => {
  await mkdir(path.dirname(absolute(db)), { recursive: true });
  await writeFile(absolute(db), bytes);
  await scan(db);
  await processFileInfoMetadata(db).onComplete();
};

const row = (sqlite: AsyncSqlite) =>
  sqlite.get<{
    sizeInBytes: number;
    modified: number;
    infoProcessedAt: number | null;
    quickHash: string | null;
    fullHash: string | null;
    hashedModified: number | null;
    hashErrorAt: number | null;
    facesProcessedAt: number | null;
    audioTranscribedAt: number | null;
    rating: number | null;
  }>("SELECT * FROM files WHERE fileName = 'clip.mp4'");

describe("scanning files that changed since they were indexed", () => {
  it("reads a file indexed mid-copy again in full, and keeps its rating", async () => {
    await withTempDb(async (db, sqlite) => {
      await indexFile(db, BYTES.subarray(0, 100 * 1024));
      await db.files.markFileHashFailed(FILE);
      await db.files.updateUserMetadata(FILE, { rating: 4 });
      await sqlite.run("UPDATE files SET facesProcessedAt = 1, audioTranscribedAt = 1");

      // The copy finishes, and the tool puts the original date on it.
      await appendFile(absolute(db), BYTES.subarray(100 * 1024));
      await utimes(absolute(db), longAgo, longAgo);
      await scan(db);
      expect(await row(sqlite)).toMatchObject({
        infoProcessedAt: null,
        facesProcessedAt: null,
        audioTranscribedAt: null,
        hashErrorAt: null,
        rating: 4,
      });

      await processFileInfoMetadata(db).onComplete();
      await processFileHashes(db).onComplete();
      const after = await row(sqlite);
      expect(after).toMatchObject({
        sizeInBytes: BYTES.length,
        modified: longAgo.getTime(),
        hashErrorAt: null,
      });
      expect(after?.fullHash).not.toBeNull();
    });
  });

  it("leaves files that haven't changed alone", async () => {
    await withTempDb(async (db, sqlite) => {
      await indexFile(db, BYTES);
      const before = await row(sqlite);
      await scan(db);
      expect(before?.infoProcessedAt).not.toBeNull();
      expect(await row(sqlite)).toEqual(before);
    });
  });

  it("only takes the new date of a file whose bytes are the same", async () => {
    await withTempDb(async (db, sqlite) => {
      await indexFile(db, BYTES);
      await processFileHashes(db).onComplete();
      const before = await row(sqlite);

      await utimes(absolute(db), longAgo, longAgo);
      await scan(db);

      expect(await row(sqlite)).toEqual({
        ...before,
        modified: longAgo.getTime(),
        hashedModified: longAgo.getTime(),
      });
    });
  });

  it("re-syncs a file with new bytes of the same size", async () => {
    await withTempDb(async (db, sqlite) => {
      await indexFile(db, BYTES);
      await processFileHashes(db).onComplete();

      // One byte the quick hash doesn't sample, so only the full hash tells.
      const edited = Buffer.from(BYTES);
      edited[80 * 1024] = 9;
      await writeFile(absolute(db), edited);
      await utimes(absolute(db), longAgo, longAgo);
      await scan(db);

      expect(await row(sqlite)).toMatchObject({ infoProcessedAt: null, quickHash: null });
    });
  });

  it("re-syncs a file with a new date when no hash can prove its bytes", async () => {
    await withTempDb(async (db, sqlite) => {
      await indexFile(db, BYTES);
      await utimes(absolute(db), longAgo, longAgo);
      await scan(db);
      expect(await row(sqlite)).toMatchObject({ infoProcessedAt: null });
    });
  });

  it("never writes to the file", async () => {
    await withTempDb(async (db) => {
      await indexFile(db, BYTES);
      await processFileHashes(db).onComplete();
      await appendFile(absolute(db), "more");
      await utimes(absolute(db), longAgo, longAgo);
      const before = await stat(absolute(db));
      await scan(db);
      const after = await stat(absolute(db));
      expect([after.size, after.mtimeMs, after.ctimeMs]).toEqual([
        before.size,
        before.mtimeMs,
        before.ctimeMs,
      ]);
    });
  });
});
