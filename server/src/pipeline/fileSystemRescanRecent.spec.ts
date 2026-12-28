import { describe, expect, it, jest } from "@jest/globals";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { overrideConfig } from "../config/config.fixture.ts";
import { DATABASE_TEST_TIMEOUT_MS } from "../indexDatabase/withTempDb.fixture.ts";
import { IndexDatabase } from "../indexDatabase/indexDatabase.ts";
import { openIndexSqlite } from "../indexDatabase/openIndexSqlite.ts";
import { fileSystemScanFolder } from "./fileSystemScanFolder.ts";
import { createRescanner } from "./fileSystemRescanRecent.ts";
import { processFileInfoMetadata } from "./processFileInfo.ts";

jest.setTimeout(DATABASE_TEST_TIMEOUT_MS);

// A date long before the test runs, like the one a copy tool puts back on a
// folder it copied.
const longAgo = new Date("2015-06-01T12:00:00Z");

const setOldDate = (target: string) => fs.utimes(target, longAgo, longAgo);

// The rescan skips folders that changed in the same millisecond as its last
// pass, so let the clock move on before changing anything.
const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

const withLibrary = async (
  run: (rootDir: string, db: IndexDatabase) => Promise<void>,
): Promise<void> => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "photrix-rescan-root-"));
  overrideConfig({
    INDEX_DB_LOCATION: await fs.mkdtemp(path.join(os.tmpdir(), "photrix-rescan-db-")),
    FILE_SYSTEM_FULL_RESCAN_INTERVAL_MS: "0",
  });
  let db: IndexDatabase | undefined;
  try {
    await fs.mkdir(path.join(rootDir, "2024"));
    await fs.writeFile(path.join(rootDir, "2024", "old.jpg"), "x");
    db = new IndexDatabase(rootDir, await openIndexSqlite());
    await db.init();
    // What a restart does before the periodic rescan starts.
    await fileSystemScanFolder(db).onComplete();
    await run(rootDir, db);
  } finally {
    await db?.close();
    await fs.rm(rootDir, { recursive: true, force: true });
  }
};

describe("createRescanner", () => {
  it("indexes a newly copied folder that kept its old date", async () => {
    await withLibrary(async (rootDir, db) => {
      const { runRescan } = createRescanner(db);
      await runRescan(); // learns the folder list
      await tick();

      const copied = path.join(rootDir, "2024", "Trip");
      await fs.mkdir(copied);
      await fs.writeFile(path.join(copied, "beach.jpg"), "x");
      await setOldDate(copied);
      await setOldDate(path.join(rootDir, "2024"));
      await runRescan();

      expect(await db.files.getFileRecord("2024/Trip/beach.jpg")).toBeDefined();
    });
  });

  it("indexes a new top-level folder and loose files in the media root", async () => {
    await withLibrary(async (rootDir, db) => {
      const onChange = jest.fn();
      const { runRescan } = createRescanner(db, onChange);
      await runRescan();
      await tick();

      const copied = path.join(rootDir, "From the camera");
      await fs.mkdir(copied);
      await fs.writeFile(path.join(copied, "IMG_0001.jpg"), "x");
      await setOldDate(copied);
      await fs.writeFile(path.join(rootDir, "loose.jpg"), "x");
      await runRescan();

      expect(await db.files.getFileRecord("From the camera/IMG_0001.jpg")).toBeDefined();
      expect(await db.files.getFileRecord("loose.jpg")).toBeDefined();
      expect(onChange).toHaveBeenCalled();
    });
  });

  it("finds a file copied into a folder whose date was put back, on the full rescan", async () => {
    await withLibrary(async (rootDir, db) => {
      const { runRescan } = createRescanner(db);
      await runRescan();
      await tick();

      const folder = path.join(rootDir, "2024");
      await fs.writeFile(path.join(folder, "late.jpg"), "x");
      await setOldDate(folder);
      await runRescan();
      // A folder-only pass can't see it: nothing it checks changed.
      expect(await db.files.getFileRecord("2024/late.jpg")).toBeUndefined();

      overrideConfig({ FILE_SYSTEM_FULL_RESCAN_INTERVAL_MS: "1" });
      await tick();
      await runRescan();

      expect(await db.files.getFileRecord("2024/late.jpg")).toBeDefined();
      expect(await db.files.getFileRecord("2024/old.jpg")).toBeDefined();
    });
  });

  it("re-reads a file indexed mid-copy once the copy is done, and not before", async () => {
    await withLibrary(async (rootDir, db) => {
      const onChange = jest.fn();
      const { runRescan } = createRescanner(db, onChange);
      await runRescan();
      await tick();

      const clip = path.join(rootDir, "2024", "clip.mp4");
      await fs.writeFile(clip, "first part");
      await runRescan();
      await processFileInfoMetadata(db).onComplete();
      expect((await db.files.getFileRecord("2024/clip.mp4"))?.sizeInBytes).toBe(10);
      await tick();
      onChange.mockClear();

      // Still being written: the folder doesn't change, only the file grows.
      await fs.appendFile(clip, ", second part");
      await runRescan();
      expect((await db.files.getFileRecord("2024/clip.mp4"))?.infoProcessedAt).toBeDefined();
      expect(onChange).not.toHaveBeenCalled();

      // Done: the copy tool puts the original date on the file.
      await setOldDate(clip);
      await runRescan();
      expect((await db.files.getFileRecord("2024/clip.mp4"))?.infoProcessedAt).toBeUndefined();
      expect(onChange).toHaveBeenCalled();
      await processFileInfoMetadata(db).onComplete();
      expect((await db.files.getFileRecord("2024/clip.mp4"))?.sizeInBytes).toBe(23);
    });
  });
});
