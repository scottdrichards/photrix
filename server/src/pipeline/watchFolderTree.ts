import { watch, type FSWatcher } from "node:fs";
import { lstat, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { attempt, isNotFound } from "../common/result.ts";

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

  // Keyed by path relative to the root. The inode tells a folder that is still
  // the same one from a new folder that took over its name.
  const watched = new Map<string, { watcher: FSWatcher; inode: bigint }>();

  const unwatch = (folder: string) => {
    if (!watched.has(folder)) return;
    for (const [candidate, { watcher }] of watched) {
      if (candidate !== folder && !candidate.startsWith(folder + path.sep)) continue;
      watcher.close();
      watched.delete(candidate);
    }
  };

  const watchFolder = async (folder: string): Promise<void> => {
    const absolutePath = path.join(root, folder);
    const { ino: inode } = await stat(absolutePath, { bigint: true });
    // No await between this check and the `set` below, so the walk and an event
    // that reach the same folder together can't both watch it.
    if (watched.get(folder)?.inode === inode) return;
    unwatch(folder);
    const watcher = watch(absolutePath, (eventType, fileName) => {
      if (fileName) void handleEvent(eventType, path.join(folder, fileName));
    });
    watcher.on("error", onError);
    watched.set(folder, { watcher, inode });

    // Listed only after the watch is on, so a subfolder made in between is seen
    // by one or the other.
    for (const entry of await readdir(absolutePath, { withFileTypes: true })) {
      if (entry.isDirectory()) await watchSubfolder(path.join(folder, entry.name));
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
      const stats = await attempt(lstat(path.join(root, relativePath)));
      if (stats.ok) {
        // Reported only once the new folder is watched: the listener scans it,
        // and a file added after that scan needs the watch to be noticed.
        if (stats.value.isDirectory()) await watchSubfolder(relativePath);
      } else if (isNotFound(stats.error)) {
        unwatch(relativePath);
      } else {
        onError(stats.error);
      }
    }
    onEvent(relativePath);
  };

  await watchFolder("");
};
