import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileSystemScanFolder } from "./fileSystemScanFolder.ts";
import { IndexDatabase } from "../indexDatabase/indexDatabase.ts";
import { openIndexSqlite } from "../indexDatabase/openIndexSqlite.ts";
import { createDeferred } from "../common/createDeferred.fixture.ts";
import { overrideConfig } from "../config/config.fixture.ts";
import { DATABASE_TEST_TIMEOUT_MS } from "../indexDatabase/withTempDb.fixture.ts";

jest.setTimeout(DATABASE_TEST_TIMEOUT_MS);

const mkTempDir = async (prefix: string): Promise<string> =>
  fs.mkdtemp(path.join(os.tmpdir(), prefix));

describe("discoverFiles", () => {
  beforeEach(() => {});

  it("adds discovered files to the database", async () => {
    const rootDir = await mkTempDir("photrix-discover-root-");
    const dbDir = await mkTempDir("photrix-discover-db-");
    overrideConfig({ INDEX_DB_LOCATION: dbDir });

    let db: IndexDatabase | undefined;
    try {
      await fs.mkdir(path.join(rootDir, "nested"), { recursive: true });
      await fs.writeFile(path.join(rootDir, "a.jpg"), "a");
      await fs.writeFile(path.join(rootDir, "nested", "b.mp4"), "b");

      db = new IndexDatabase(rootDir, await openIndexSqlite());
      await db.init();
      await fileSystemScanFolder(db).onComplete();

      const a = await db.files.getFileRecord("a.jpg");
      const b = await db.files.getFileRecord("nested/b.mp4");

      expect(a?.mimeType).toBe("image/jpeg");
      expect(b?.mimeType).toBe("video/mp4");
      expect(await db.stats.countAllEntries()).toBe(2);
    } finally {
      await db?.close();
      await fs.rm(rootDir, { recursive: true, force: true });
    }
  });

  it("prunes index entries for files no longer on disk", async () => {
    const rootDir = await mkTempDir("photrix-prune-root-");
    const dbDir = await mkTempDir("photrix-prune-db-");
    overrideConfig({ INDEX_DB_LOCATION: dbDir });

    let db: IndexDatabase | undefined;
    try {
      await fs.mkdir(path.join(rootDir, "nested"), { recursive: true });
      await fs.writeFile(path.join(rootDir, "keep.jpg"), "k");
      await fs.writeFile(path.join(rootDir, "nested", "gone.jpg"), "g");

      db = new IndexDatabase(rootDir, await openIndexSqlite());
      await db.init();
      await fileSystemScanFolder(db).onComplete();
      expect(await db.stats.countAllEntries()).toBe(2);

      // Simulate a file being moved/deleted off disk between scans.
      await fs.rm(path.join(rootDir, "nested", "gone.jpg"));
      await fileSystemScanFolder(db).onComplete();

      expect(await db.files.getFileRecord("keep.jpg")).toBeDefined();
      expect(await db.files.getFileRecord("nested/gone.jpg")).toBeUndefined();
      expect(await db.stats.countAllEntries()).toBe(1);
    } finally {
      await db?.close();
      await fs.rm(rootDir, { recursive: true, force: true });
    }
  });

  it("ignores zero-byte files during discovery", async () => {
    const rootDir = await mkTempDir("photrix-zero-byte-root-");
    const dbDir = await mkTempDir("photrix-zero-byte-db-");
    overrideConfig({ INDEX_DB_LOCATION: dbDir });

    let db: IndexDatabase | undefined;
    try {
      await fs.writeFile(path.join(rootDir, "ready.jpg"), "x");
      await fs.writeFile(path.join(rootDir, "copying.jpg"), Buffer.alloc(0));

      db = new IndexDatabase(rootDir, await openIndexSqlite());
      await db.init();
      await fileSystemScanFolder(db).onComplete();

      expect(await db.files.getFileRecord("ready.jpg")).toBeDefined();
      expect(await db.files.getFileRecord("copying.jpg")).toBeUndefined();
      expect(await db.stats.countAllEntries()).toBe(1);
    } finally {
      await db?.close();
      await fs.rm(rootDir, { recursive: true, force: true });
    }
  });

  it("pauses and resumes a scan in-flight", async () => {
    const rootDir = await mkTempDir("photrix-scan-controls-root-");

    try {
      const files = Array.from({ length: 501 }, (_unused, index) =>
        path.join(rootDir, `f-${index}.jpg`),
      );
      await Promise.all(files.map((filePath) => fs.writeFile(filePath, "x")));

      const firstBatchEntered = createDeferred();
      const releaseFirstBatch = createDeferred();
      let addPathsCalls = 0;

      const addPaths = jest.fn(async (_relativePaths: string[]) => {
        addPathsCalls += 1;
        if (addPathsCalls === 1) {
          firstBatchEntered.resolve();
          await releaseFirstBatch.promise;
        }
      });

      const runner = fileSystemScanFolder({
        storagePath: rootDir,
        files: { addPaths, getIndexedFiles: async () => [], getIndexedPaths: async () => [], removePaths: async () => {} },
      } as unknown as IndexDatabase);

      await firstBatchEntered.promise;
      runner.pause?.();
      releaseFirstBatch.resolve();

      await Promise.resolve();
      await Promise.resolve();
      expect(addPathsCalls).toBe(1);

      await runner.resume?.();
      await runner.onComplete();
      expect(addPathsCalls).toBe(2);
    } finally {
      await fs.rm(rootDir, { recursive: true, force: true });
    }
  });

  it("cancels a scan in-flight", async () => {
    const rootDir = await mkTempDir("photrix-scan-cancel-root-");

    try {
      const files = Array.from({ length: 501 }, (_unused, index) =>
        path.join(rootDir, `c-${index}.jpg`),
      );
      await Promise.all(files.map((filePath) => fs.writeFile(filePath, "x")));

      const firstBatchEntered = createDeferred();
      const releaseFirstBatch = createDeferred();
      let addPathsCalls = 0;

      const addPaths = jest.fn(async (_relativePaths: string[]) => {
        addPathsCalls += 1;
        if (addPathsCalls === 1) {
          firstBatchEntered.resolve();
          await releaseFirstBatch.promise;
        }
      });

      const runner = fileSystemScanFolder({
        storagePath: rootDir,
        files: { addPaths, getIndexedFiles: async () => [], getIndexedPaths: async () => [] },
      } as unknown as IndexDatabase);

      await firstBatchEntered.promise;
      runner.cancel?.();
      releaseFirstBatch.resolve();

      await expect(runner.onComplete()).rejects.toThrow("cancelled");
      expect(addPathsCalls).toBe(1);
    } finally {
      await fs.rm(rootDir, { recursive: true, force: true });
    }
  });
});
