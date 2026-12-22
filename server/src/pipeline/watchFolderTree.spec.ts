import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import * as realFs from "node:fs";
import os from "node:os";
import path from "node:path";

type Listener = (eventType: string, fileName: string) => void;
type OpenWatch = { folder: string; notify: Listener };

// The disk is real but the events are sent by hand, so each test decides what
// the disk looks like by the time an event is handled.
let openWatches: OpenWatch[] = [];
const fakeWatch = (folder: string, listener: Listener) => {
  const entry = { folder, notify: listener };
  // Like the real one, it can't watch what isn't there.
  realFs.statSync(folder);
  openWatches.push(entry);
  return {
    on: () => undefined,
    close: () => (openWatches = openWatches.filter((other) => other !== entry)),
  };
};
jest.unstable_mockModule("node:fs", () => ({ ...realFs, watch: fakeWatch }));
const { watchFolderTree } = await import("./watchFolderTree.ts");

(process.platform === "linux" ? describe : describe.skip)("watchFolderTree", () => {
  let root: string;
  let events: string[];
  const errors: Error[] = [];

  const at = (...parts: string[]) => path.join(root, ...parts);
  const watchesOn = (...parts: string[]) =>
    openWatches.filter(({ folder }) => folder === at(...parts));
  const start = () =>
    watchFolderTree(root, {
      onEvent: (relativePath) => events.push(relativePath),
      onError: (error) => errors.push(error),
    });
  const reported = async (count: number) => {
    while (events.length < count) await new Promise((r) => setTimeout(r, 5));
  };

  beforeEach(() => {
    root = realFs.mkdtempSync(path.join(os.tmpdir(), "photrix-watch-"));
    events = [];
    openWatches = [];
  });

  afterEach(() => {
    realFs.rmSync(root, { recursive: true, force: true });
    expect(errors.splice(0)).toEqual([]);
  });

  it("replaces the watch of a folder made again with the same inode number", async () => {
    realFs.mkdirSync(at("album", "inner"), { recursive: true });
    await start();
    const [stale] = watchesOn("album");
    const [staleInner] = watchesOn("album", "inner");

    // Deleted and made again before the first event is handled. The folder is
    // left alone, which is exactly what a reused inode number looks like.
    const [{ notify }] = watchesOn();
    notify("rename", "album");
    notify("rename", "album");
    await reported(2);

    expect(watchesOn("album")).toHaveLength(1);
    expect(watchesOn("album")).not.toContain(stale);
    expect(watchesOn("album", "inner")).toHaveLength(1);
    expect(watchesOn("album", "inner")).not.toContain(staleInner);
  });

  it("keeps the new watch when the folder comes back during its delete event", async () => {
    realFs.mkdirSync(at("album"));
    await start();
    const [{ notify }] = watchesOn();

    realFs.rmdirSync(at("album"));
    notify("rename", "album");
    // The delete is dealt with there and then, not after the folder is back.
    expect(watchesOn("album")).toHaveLength(0);

    realFs.mkdirSync(at("album"));
    notify("rename", "album");
    await reported(2);
    expect(watchesOn("album")).toHaveLength(1);
  });

  it("keeps a nested folder's new watch when its whole parent is made again", async () => {
    realFs.mkdirSync(at("trip", "day"), { recursive: true });
    await start();
    const [{ notify }] = watchesOn();
    const [trip] = watchesOn("trip");

    realFs.rmSync(at("trip"), { recursive: true });
    trip.notify("rename", "day");
    notify("rename", "trip");
    realFs.mkdirSync(at("trip", "day"), { recursive: true });
    // Only "trip" has an event: "day" was there before "trip" was watched again.
    notify("rename", "trip");

    await reported(3);
    expect(watchesOn("trip")).toHaveLength(1);
    expect(watchesOn("trip", "day")).toHaveLength(1);
  });

  it("drops the watches of a folder replaced by a file", async () => {
    realFs.mkdirSync(at("album", "inner"), { recursive: true });
    await start();
    const [{ notify }] = watchesOn();

    realFs.rmSync(at("album"), { recursive: true });
    realFs.writeFileSync(at("album"), "a file now");
    notify("rename", "album");

    await reported(1);
    expect(openWatches.map(({ folder }) => folder)).toEqual([root]);
  });
});
