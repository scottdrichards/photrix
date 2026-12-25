import { describe, expect, it, jest } from "@jest/globals";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AsyncSqlite } from "../common/asyncSqlite.ts";
import type { IndexDatabase } from "../indexDatabase/indexDatabase.ts";
import { DATABASE_TEST_TIMEOUT_MS, withTempDb } from "../indexDatabase/withTempDb.fixture.ts";
import { fileSystemScanFolder } from "./fileSystemScanFolder.ts";
import { processFileHashes } from "./processFileHashes.ts";
import { processFileInfoMetadata } from "./processFileInfo.ts";

jest.setTimeout(DATABASE_TEST_TIMEOUT_MS);

const PHOTO = Buffer.alloc(300 * 1024, 3);

const put = async (db: IndexDatabase, relativePath: string, bytes = PHOTO) => {
  await mkdir(path.dirname(path.join(db.storagePath, relativePath)), { recursive: true });
  await writeFile(path.join(db.storagePath, relativePath), bytes);
};
const move = async (db: IndexDatabase, from: string, to: string) => {
  await mkdir(path.dirname(path.join(db.storagePath, to)), { recursive: true });
  await rename(path.join(db.storagePath, from), path.join(db.storagePath, to));
};
const scan = (db: IndexDatabase) => fileSystemScanFolder(db).onComplete();

/** Indexes, rates and fingerprints /old/a.jpg, with one face on it. */
const indexRatedPhoto = async (db: IndexDatabase, sqlite: AsyncSqlite) => {
  await put(db, "old/a.jpg");
  await scan(db);
  await processFileInfoMetadata(db).onComplete();
  await processFileHashes(db).onComplete();
  await db.files.updateUserMetadata("old/a.jpg", { rating: 5 });
  await sqlite.run("INSERT INTO faces (folder, fileName, clusterId) VALUES (?, ?, ?)", [
    "/old/",
    "a.jpg",
    7,
  ]);
};

const paths = (sqlite: AsyncSqlite, table: string) =>
  sqlite
    .all<{ folder: string; fileName: string }>(`SELECT folder, fileName FROM ${table} ORDER BY 1, 2`)
    .then((rows) => rows.map(({ folder, fileName }) => folder + fileName));

describe("reconcileMovedFiles", () => {
  it("keeps the rating and faces of a file moved behind photrix's back", async () => {
    await withTempDb(async (db, sqlite) => {
      await indexRatedPhoto(db, sqlite);
      await move(db, "old/a.jpg", "new/renamed.jpg");

      await scan(db);

      expect(await paths(sqlite, "files")).toEqual(["/new/renamed.jpg"]);
      expect((await db.files.getFileRecord("new/renamed.jpg"))?.rating).toBe(5);
      expect(await paths(sqlite, "faces")).toEqual(["/new/renamed.jpg"]);
    });
  });

  it("hands a deleted file's rows to an unedited copy with the same bytes", async () => {
    await withTempDb(async (db, sqlite) => {
      await indexRatedPhoto(db, sqlite);
      await put(db, "backup/a-copy.jpg");
      await scan(db);
      await processFileInfoMetadata(db).onComplete();
      await processFileHashes(db).onComplete();

      await rm(path.join(db.storagePath, "old/a.jpg"));
      await scan(db);

      expect((await db.files.getFileRecord("backup/a-copy.jpg"))?.rating).toBe(5);
      expect(await paths(sqlite, "faces")).toEqual(["/backup/a-copy.jpg"]);
    });
  });

  it("matches on the file name alone only while the full hash is missing", async () => {
    await withTempDb(async (db, sqlite) => {
      await indexRatedPhoto(db, sqlite);
      await sqlite.run("UPDATE files SET fullHash = NULL");
      await move(db, "old/a.jpg", "new/a.jpg");
      await scan(db);
      expect((await db.files.getFileRecord("new/a.jpg"))?.rating).toBe(5);

      // Same bytes under another name, and no full hash to prove it: pruned.
      await sqlite.run("UPDATE files SET fullHash = NULL");
      await move(db, "new/a.jpg", "other/b.jpg");
      await scan(db);
      expect(await paths(sqlite, "files")).toEqual(["/other/b.jpg"]);
      expect((await db.files.getFileRecord("other/b.jpg"))?.rating).toBeUndefined();
    });
  });

  it("matches none of several identical files when their names don't decide", async () => {
    await withTempDb(async (db, sqlite) => {
      await indexRatedPhoto(db, sqlite);
      await move(db, "old/a.jpg", "new/b.jpg");
      await put(db, "new/c.jpg");

      await scan(db);

      expect(await paths(sqlite, "files")).toEqual(["/new/b.jpg", "/new/c.jpg"]);
      expect(await paths(sqlite, "faces")).toEqual([]);
    });
  });

  it("leaves a file whose bytes differ to be pruned", async () => {
    await withTempDb(async (db, sqlite) => {
      await indexRatedPhoto(db, sqlite);
      await move(db, "old/a.jpg", "new/a.jpg");
      await put(db, "new/a.jpg", Buffer.alloc(300 * 1024, 4));

      await scan(db);

      expect(await paths(sqlite, "files")).toEqual(["/new/a.jpg"]);
      expect((await db.files.getFileRecord("new/a.jpg"))?.rating).toBeUndefined();
    });
  });
});
