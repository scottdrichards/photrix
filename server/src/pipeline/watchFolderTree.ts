import { lstatSync, watch, type FSWatcher } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { attempt, attemptSync, isNotFound } from "../common/result.ts";

type WatchFolderTreeHandlers = {
  /** A path relative to the root was created, removed, renamed or written. */
  onEvent: (relativePath: string) => void;
  /** Part of the tree can't be watched; the rest still is. */
  onError: (error: Error) => void;
};

/**
 * Watches every folder under `root`. Resolves once the whole tree is watched,
 * and rejects when the root itself can't be.
 *
 * On Linux, Node's own `recursive` option walks the tree synchronously and puts
 * a watch on every *file*. Linux already reports a change to a file through the
 * folder that holds it, so this watches the folders only: about a hundredth of
 * the watches on a real library. Windows and macOS watch a tree natively.
 *
 * Nothing here is ever closed one by one on shutdown: it runs in a worker, and
 * ending the worker ends the watches.
 */
export const watchFolderTree = async (
  root: string,
  { onEvent, onError }: WatchFolderTreeHandlers,
): Promise<void> => {
  if (process.platform !== "linux") {
    watch(root, { recursive: true }, (_eventType, fileName) => {
      if (fileName) onEvent(fileName);
    }).on("error", onError);
    return;
  }

  // Keyed by path relative to the root.
  const watched = new Map<string, FSWatcher>();

  const unwatch = (folder: string) => {
    if (!watched.has(folder)) return;
    for (const [candidate, watcher] of watched) {
      if (candidate !== folder && !candidate.startsWith(folder + path.sep)) continue;
      watcher.close();
      watched.delete(candidate);
    }
  };

  /** Watches `folder` and everything under it, replacing any watches it had. */
  const watchFolder = async (folder: string): Promise<void> => {
    const absolutePath = path.join(root, folder);
    const watcher = watch(absolutePath, (eventType, fileName) => {
      if (fileName) void handleEvent(eventType, path.join(folder, fileName));
    });
    watcher.on("error", onError);
    // The old watch goes only once the new one is on. If both are on the same
    // folder they share one kernel watch, and no event is dropped in between.
    unwatch(folder);
    watched.set(folder, watcher);

    // Listed only after the watch is on, so a subfolder made in between is seen
    // by one or the other. One that is watched already was seen by its event.
    for (const entry of await readdir(absolutePath, { withFileTypes: true })) {
      const subfolder = path.join(folder, entry.name);
      if (entry.isDirectory() && !watched.has(subfolder)) await watchSubfolder(subfolder);
    }
  };

  const watchSubfolder = async (folder: string): Promise<void> => {
    const outcome = await attempt(watchFolder(folder));
    // Gone since it was listed: its removal has its own event.
    if (!outcome.ok && !isNotFound(outcome.error)) onError(outcome.error);
  };

  const handleEvent = async (eventType: string, relativePath: string): Promise<void> => {
    // Only a "rename" can add or remove a folder.
    if (eventType === "rename") {
      // Synchronous, so that looking at the path and changing its watch are one
      // step. Awaiting here let a slow answer about a deleted folder arrive after
      // the folder was made again, and take down the new folder's watch. This is
      // a worker thread, so nothing else waits for the disk.
      const stats = attemptSync(() =>
        lstatSync(path.join(root, relativePath), { throwIfNoEntry: false }),
      );
      if (!stats.ok) {
        onError(stats.error);
      } else if (stats.value?.isDirectory()) {
        // Always a fresh watch. One held already may belong to a deleted folder
        // that had this name, and nothing shows that: Linux often gives the new
        // folder the old one's inode number.
        //
        // Reported only once the new folder is watched: the listener scans it,
        // and a file added after that scan needs the watch to be noticed.
        await watchSubfolder(relativePath);
      } else {
        // Gone, or no longer a folder.
        unwatch(relativePath);
      }
    }
    onEvent(relativePath);
  };

  await watchFolder("");
};
