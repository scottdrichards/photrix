import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { mkdtempSync, rmSync } from "node:fs";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { IndexDatabase } from "../indexDatabase/indexDatabase.ts";

// A new file is created empty and written a moment later. The watcher's create
// event can land between the two and the write can arrive as no event at all
// (it happened on CI: the file was never registered). The real watcher makes
// that timing rare, so these tests drive the monitor with a fake one that only
// sends the events each test hands it.
type Listener = (eventType: "rename" | "change", filename: string) => void;
let listener: Listener | undefined;
const realFs = await import("node:fs");
jest.unstable_mockModule("node:fs", () => ({
  ...realFs,
  watch: (_root: string, _options: unknown, onEvent: Listener) => {
    listener = onEvent;
    return { on: () => undefined, close: () => undefined };
  },
}));

const { fileSystemMonitorFolder } = await import("./fileSystemMonitorFolder.ts");

const waitFor = async (predicate: () => boolean, timeoutMs = 4000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
};

describe("fileSystemMonitorFolder with a file first seen empty", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  const startMonitor = () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "photrix-monitor-empty-"));
    const added: string[][] = [];
    const db = {
      storagePath: root,
      files: {
        getFileRecord: () => Promise.resolve(undefined),
        addPaths: (paths: string[]) => {
          added.push(paths);
          return Promise.resolve();
        },
      },
    } as unknown as IndexDatabase;
    const stop = fileSystemMonitorFolder(db);
    cleanups.push(() => {
      stop();
      rmSync(root, { recursive: true, force: true });
    });
    return { root, added };
  };

  it("registers the file once it has bytes, with no further event", async () => {
    const { root, added } = startMonitor();
    const file = path.join(root, "new.jpg");

    await fs.writeFile(file, "");
    listener?.("rename", "new.jpg");
    // Let the monitor see the empty file before the bytes land.
    await new Promise((r) => setTimeout(r, 50));
    await fs.writeFile(file, "image bytes");

    await waitFor(() => added.length > 0);
    expect(added).toEqual([["new.jpg"]]);
  });

  it("leaves a file that stays empty alone", async () => {
    const { root, added } = startMonitor();

    await fs.writeFile(path.join(root, "empty.txt"), "");
    listener?.("rename", "empty.txt");

    // Past the second look (500 ms) and the move window after it.
    await new Promise((r) => setTimeout(r, 1500));
    expect(added).toEqual([]);
  });
});
