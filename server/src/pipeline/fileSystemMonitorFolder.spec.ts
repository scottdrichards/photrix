import { afterEach, describe, expect, it, jest } from "@jest/globals";
import {
  mkdtempSync,
  promises as fs,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { attemptSync } from "../common/result.ts";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import pino from "pino";
import type { FileRecord } from "../indexDatabase/fileRecord.type.ts";
import type { IndexDatabase } from "../indexDatabase/indexDatabase.ts";
import { createLogScrubber, scrubbingPinoOptions } from "../observability/logScrub.ts";
import { pathToken } from "../observability/privacy.ts";

// The real logger's scrubbing, writing to memory instead of stdout.
const logLines: string[] = [];
const memoryLogger = pino(
  { level: "debug", ...scrubbingPinoOptions(createLogScrubber(() => [])) },
  new Writable({
    write(chunk, _encoding, done) {
      logLines.push(String(chunk));
      done();
    },
  }),
);
jest.unstable_mockModule("../observability/logger.ts", () => ({
  logger: memoryLogger,
  getLogger: (name: string) => memoryLogger.child({ module: name }),
}));
const { fileSystemMonitorFolder } = await import("./fileSystemMonitorFolder.ts");

// Poll a predicate until it holds (or throws). fs.watch delivery is inherently
// asynchronous and lightly batched, so tests observe effects rather than timing.
const waitFor = async (
  predicate: () => boolean,
  { timeoutMs = 4000, intervalMs = 20 } = {},
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, intervalMs));
  }
};

/** Every inotify watch this process holds, its worker threads' included. */
const inotifyWatches = (): number =>
  readdirSync("/proc/self/fdinfo")
    .map((fd) => attemptSync(() => readFileSync(`/proc/self/fdinfo/${fd}`, "utf8")))
    .flatMap((info) => (info.ok ? info.value.split("\n") : []))
    .filter((line) => line.startsWith("inotify")).length;

type Call = { method: string; args: unknown[] };

/**
 * Minimal in-memory stand-in for IndexDatabase that records the calls the
 * monitor makes and can be pre-seeded with file fingerprints so move/delete
 * pairing and change detection have something to compare against.
 */
const createFakeDb = (storagePath: string) => {
  const calls: Call[] = [];
  const records = new Map<string, FileRecord>();
  const record = (method: string, ...args: unknown[]) => calls.push({ method, args });

  const seedFromDisk = (relativePath: string) => {
    const stats = statSync(path.join(storagePath, relativePath));
    records.set(relativePath, {
      folder: path.dirname(relativePath),
      fileName: path.basename(relativePath),
      mimeType: "text/plain",
      sizeInBytes: stats.size,
      // Mirror processFileInfo's `new Date(mtimeMs)` so the stored fingerprint
      // matches the one the monitor derives from a live stat.
      modified: new Date(stats.mtimeMs),
    });
  };

  const db = {
    storagePath,
    files: {
      getFileRecord: (relativePath: string) => {
        record("getFileRecord", relativePath);
        return Promise.resolve(records.get(relativePath));
      },
      addPaths: (paths: string[]) => {
        record("addPaths", paths);
        return Promise.resolve();
      },
      moveFile: (oldPath: string, newPath: string) => {
        record("moveFile", oldPath, newPath);
        const existing = records.get(oldPath);
        const existed = records.delete(oldPath);
        if (existing) records.set(newPath, existing);
        return Promise.resolve(existed);
      },
      removeFile: (relativePath: string) => {
        record("removeFile", relativePath);
        return Promise.resolve(records.delete(relativePath));
      },
      removeFolder: (relativePath: string) => {
        record("removeFolder", relativePath);
        return Promise.resolve();
      },
      markFileForResync: (relativePath: string) => {
        record("markFileForResync", relativePath);
        return Promise.resolve(records.has(relativePath));
      },
      getIndexedFiles: () => Promise.resolve([]),
      getIndexedPaths: () => Promise.resolve([...records.keys()]),
    },
  } as unknown as IndexDatabase;

  const callsTo = (method: string) => calls.filter((c) => c.method === method);
  return { db, calls, callsTo, seedFromDisk };
};

describe("fileSystemMonitorFolder", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  const startMonitor = async (
    options: Parameters<typeof fileSystemMonitorFolder>[1] = {},
    prepare: (root: string) => Promise<unknown> = () => Promise.resolve(),
  ) => {
    const root = mkdtempSync(path.join(os.tmpdir(), "photrix-monitor-"));
    await prepare(root);
    const fake = createFakeDb(root);
    const { ready, stop } = fileSystemMonitorFolder(fake.db, options);
    cleanups.push(() => {
      stop();
      rmSync(root, { recursive: true, force: true });
    });
    await ready;
    return { root, ...fake };
  };

  it("registers a newly created file and wakes the pipeline", async () => {
    let changes = 0;
    const { root, callsTo } = await startMonitor({ onChange: () => changes++ });

    await fs.writeFile(path.join(root, "new.txt"), "hello");

    await waitFor(() => callsTo("addPaths").length > 0);
    expect(callsTo("addPaths")[0].args[0]).toEqual(["new.txt"]);
    expect(changes).toBeGreaterThan(0);
  });

  it("re-syncs an indexed file when its content changes", async () => {
    let changes = 0;
    const monitor = await startMonitor({ onChange: () => changes++, changeSettleMs: 50 });
    const filePath = path.join(monitor.root, "photo.txt");

    // Create and index the file, then let the initial create event settle.
    await fs.writeFile(filePath, "v1");
    await waitFor(() => monitor.callsTo("addPaths").length > 0);
    monitor.seedFromDisk("photo.txt");

    // Edit in place with a newer mtime so the fingerprint differs.
    await new Promise((r) => setTimeout(r, 30));
    await fs.writeFile(filePath, "a much longer second version");

    await waitFor(() => monitor.callsTo("markFileForResync").length > 0);
    expect(monitor.callsTo("markFileForResync")[0].args[0]).toBe("photo.txt");

    await waitFor(() => logLines.some((line) => line.includes("Change detected")));
    const logged = logLines.find((line) => line.includes("Change detected"));
    expect(logged).toContain(pathToken("photo.txt"));
    expect(logged).not.toContain("photo.txt");
  });

  it("tracks a rename as a move rather than delete + add", async () => {
    const monitor = await startMonitor();
    const oldPath = path.join(monitor.root, "before.txt");

    await fs.writeFile(oldPath, "content");
    await waitFor(() => monitor.callsTo("addPaths").length > 0);
    monitor.seedFromDisk("before.txt");

    await fs.rename(oldPath, path.join(monitor.root, "after.txt"));

    await waitFor(() => monitor.callsTo("moveFile").length > 0);
    const moveCall = monitor.callsTo("moveFile")[0];
    expect(moveCall.args).toEqual(["before.txt", "after.txt"]);
    // A move must not fall through to a destructive removeFile of the source.
    expect(monitor.callsTo("removeFile")).toHaveLength(0);

    const logged = logLines.find((line) => line.includes("Move detected"));
    expect(logged).toContain(pathToken("before.txt"));
    expect(logged).toContain(pathToken("after.txt"));
    expect(logged).not.toMatch(/before\.txt|after\.txt/);
  });

  it("removes a file that is deleted from disk", async () => {
    const monitor = await startMonitor();
    const filePath = path.join(monitor.root, "gone.txt");

    await fs.writeFile(filePath, "temp");
    await waitFor(() => monitor.callsTo("addPaths").length > 0);
    monitor.seedFromDisk("gone.txt");

    await fs.rm(filePath);

    // The delete is buffered briefly to pair with a possible move; with no
    // matching create it commits as a removal.
    await waitFor(() => monitor.callsTo("removeFile").length > 0, { timeoutMs: 5000 });
    expect(monitor.callsTo("removeFile")[0].args[0]).toBe("gone.txt");
  });

  it("watches folders that appear after the start, however deep", async () => {
    const { root, callsTo } = await startMonitor();
    await fs.mkdir(path.join(root, "2026", "trip"), { recursive: true });
    await new Promise((r) => setTimeout(r, 300));

    await fs.writeFile(path.join(root, "2026", "trip", "late.txt"), "hello");

    await waitFor(() => callsTo("addPaths").length > 0);
    expect(callsTo("addPaths")[0].args[0]).toEqual([
      path.join("2026", "trip", "late.txt"),
    ]);
  });

  it("follows a renamed folder under its new name only", async () => {
    const { root, callsTo, calls } = await startMonitor({}, (dir) =>
      fs.mkdir(path.join(dir, "old", "inner"), { recursive: true }),
    );
    await fs.rename(path.join(root, "old"), path.join(root, "new"));
    // The moved folder's own watch also reports the move, as a path inside the
    // folder ("old/old"), and either one can be handled first.
    await waitFor(() => callsTo("removeFolder").some(({ args }) => args[0] === "old"));
    calls.length = 0;

    await fs.writeFile(path.join(root, "new", "inner", "photo.txt"), "hello");

    await waitFor(() => callsTo("addPaths").length > 0);
    await new Promise((r) => setTimeout(r, 200));
    const touched = calls.flatMap(({ args }) => args.flat());
    expect(touched).toContain(path.join("new", "inner", "photo.txt"));
    expect(touched).not.toContain(path.join("old", "inner", "photo.txt"));
  });

  it("watches a folder that was deleted and made again", async () => {
    const { root, callsTo } = await startMonitor({}, (dir) =>
      fs.mkdir(path.join(dir, "album")),
    );
    await fs.rm(path.join(root, "album"), { recursive: true });
    await fs.mkdir(path.join(root, "album"));
    await new Promise((r) => setTimeout(r, 300));

    await fs.writeFile(path.join(root, "album", "photo.txt"), "hello");

    await waitFor(() => callsTo("addPaths").length > 0);
    expect(callsTo("addPaths")[0].args[0]).toEqual([path.join("album", "photo.txt")]);
  });

  it("starts without the media root, then scans and watches it once it is there", async () => {
    let changes = 0;
    const { root, callsTo } = await startMonitor(
      { onChange: () => changes++, retryMs: 100 },
      (dir) => fs.rm(dir, { recursive: true }),
    );
    // `ready` settled although nothing could be watched.
    expect(changes).toBe(0);

    // Filled before it appears at the watched path, as a mounted share is.
    const share = `${root}-share`;
    await fs.mkdir(share);
    await fs.writeFile(path.join(share, "found.txt"), "hello");
    await fs.rename(share, root);

    await waitFor(() => callsTo("addPaths").length > 0, { timeoutMs: 15_000 });
    expect(callsTo("addPaths")[0].args[0]).toEqual(["found.txt"]);
    await waitFor(() => changes > 0);
  });

  (process.platform === "linux" ? it : it.skip)(
    "puts its watches on folders, not on every file",
    async () => {
      const before = inotifyWatches();
      await startMonitor({}, async (dir) => {
        await fs.mkdir(path.join(dir, "album"));
        for (let i = 0; i < 50; i++) {
          await fs.writeFile(path.join(dir, "album", `${i}.txt`), "x");
        }
      });
      expect(inotifyWatches() - before).toBe(2);
    },
  );
});
