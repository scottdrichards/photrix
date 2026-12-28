import { stat } from "node:fs/promises";
import path from "node:path";
import { walkFiles } from "../fileHandling/fileUtils.ts";
import { IndexDatabase } from "../indexDatabase/indexDatabase.ts";
import { canonicalRelativePath } from "../indexDatabase/utils/pathUtils.ts";
import type { TaskRunner } from "../taskOrchestrator/taskTypes.ts";
import { createTaskController } from "../taskOrchestrator/taskController.ts";
import { attempt, isNotFound } from "../common/result.ts";
import { getLogger } from "../observability/logger.ts";
import { reconcileMovedFiles } from "./reconcileMovedFiles.ts";
import { matchesDisk, resyncChangedFiles } from "./resyncChangedFiles.ts";

const log = getLogger("fileSystemScan");

/** Groups the files under `dir` without ever blocking on the disk. */
async function* fileBatches(dir: string, batchSize: number): AsyncGenerator<string[]> {
  let files: string[] = [];
  for await (const file of walkFiles(dir)) {
    files.push(file);
    if (files.length < batchSize) continue;
    yield files;
    files = [];
  }
  if (files.length) yield files;
}

export const fileSystemScanFolder = (
  database: IndexDatabase,
  subFolder?: string,
  /** Settles when the scan may start reading the disk. */
  startAfter?: Promise<void>,
  /**
   * Hands the scan's missing and newly found paths to the caller instead of
   * reconciling and pruning them here, so a caller scanning several folders can
   * match a file moved between two of them (see fileSystemRescanRecent.ts).
   */
  deferPrune?: (missingPaths: string[], newPaths: string[]) => void,
): TaskRunner => {
  const base = path.join(database.storagePath, subFolder ?? "");
  const relativeBase = path.relative(database.storagePath, base);

  const batchSize = 500;
  let scannedFilesCount = 0;
  let currentItem = "";

  const ctrl = createTaskController("File system scan cancelled");
  // Only the root scan (no subFolder) is trusted to judge whether the whole
  // media root is mounted — a subfolder scan legitimately sees an empty
  // slice of a populated library.
  const isRootScan = !relativeBase;
  const resumed = async () => {
    ctrl.checkCancelled();
    await ctrl.waitUntilResumed();
    ctrl.checkCancelled();
  };

  const completion: Promise<void> = (async () => {
    await startAfter;
    if (isRootScan) {
      const rootStats = await attempt(stat(base));
      if (!rootStats.ok && !isNotFound(rootStats.error)) {
        log.warn({ err: rootStats.error }, "Media root is not readable");
      }
      if (!rootStats.ok || !rootStats.value.isDirectory()) {
        // The root path itself is missing (e.g. an unmounted network share
        // presenting no directory at all). Treat the index as unloaded
        // rather than walking an absent tree and pruning everything it
        // "didn't find" — see docs/host-migration.md "Incident: DB got
        // zeroed out from the earlier empty-mount workaround".
        database.setMediaRootUnavailable?.(true);
        ctrl.markComplete();
        return;
      }
    }

    // Track every path seen on disk so we can prune index entries whose files
    // were moved or deleted while the watcher wasn't running, and which ones
    // are new, so a moved file can be recognised before its old path is pruned.
    const seenPaths = new Set<string>();
    const indexedBefore = new Map(
      (await database.files.getIndexedFiles(relativeBase || undefined)).map((file) => [
        file.relativePath,
        file,
      ]),
    );
    // Indexed files whose size or modified time moved on since they were read.
    // Every file is stat'ed anyway, so finding them costs nothing on the share.
    const changedPaths: string[] = [];

    for await (const absolutePathsBatch of fileBatches(base, batchSize)) {
      await resumed();

      const discoveredPaths = await Promise.all(
        absolutePathsBatch.map(async (absolutePath) => {
          const stats = await attempt(stat(absolutePath));
          if (!stats.ok) {
            // Gone since the directory listing: genuinely missing, let it prune.
            if (isNotFound(stats.error)) return null;
            // Listed but unreadable right now (a share hiccup): keep its index
            // entry rather than prune a file that exists, with its faces and names.
            log.warn(
              { err: stats.error },
              "Could not stat a listed file; keeping its index entry",
            );
            seenPaths.add(
              canonicalRelativePath(path.relative(database.storagePath, absolutePath)),
            );
            return null;
          }
          if (!stats.value.isFile() || stats.value.size === 0) {
            return null;
          }
          const relativePath = path.relative(database.storagePath, absolutePath);
          const canonical = canonicalRelativePath(relativePath);
          const indexed = indexedBefore.get(canonical);
          if (indexed?.infoRead && !matchesDisk(indexed, stats.value)) {
            changedPaths.push(canonical);
          }
          return relativePath;
        }),
      );
      const relativePathsBatch = discoveredPaths.filter(
        (relativePath) => relativePath !== null,
      );
      if (!relativePathsBatch.length) {
        continue;
      }

      await database.files.addPaths(relativePathsBatch);
      for (const relativePath of relativePathsBatch) {
        seenPaths.add(canonicalRelativePath(relativePath));
      }
      scannedFilesCount += relativePathsBatch.length;
      currentItem = relativePathsBatch[relativePathsBatch.length - 1] ?? currentItem;
    }

    // The walk completed without cancellation (a cancel throws above), so
    // seenPaths is authoritative for the scanned scope: any indexed path not
    // in it no longer exists on disk and is removed.
    const indexedPaths = await database.files.getIndexedPaths(relativeBase || undefined);

    if (isRootScan && seenPaths.size === 0 && indexedPaths.length > 0) {
      // A root scan that found *zero* files while the index already has
      // entries almost certainly means the media root is present as a
      // directory but not actually mounted (an empty local mountpoint), not
      // that the entire library vanished. Refuse to prune — leave the index
      // as-is and mark it unloaded rather than wiping it out from under a
      // transient mount failure.
      database.setMediaRootUnavailable?.(true);
      ctrl.markComplete();
      return;
    }
    if (isRootScan) {
      database.setMediaRootUnavailable?.(false);
    }

    // Before matching moved files, which trusts the hashes of indexed ones.
    await resyncChangedFiles(database, changedPaths, resumed);

    const missingPaths = indexedPaths.filter((p) => !seenPaths.has(p));
    const newPaths = [...seenPaths].filter((p) => !indexedBefore.has(p));
    if (deferPrune) {
      deferPrune(missingPaths, newPaths);
    } else if (missingPaths.length) {
      const unmatched = await reconcileMovedFiles(database, missingPaths, newPaths);
      if (unmatched.length) await database.files.removePaths(unmatched);
    }

    ctrl.markComplete();
  })();

  return {
    pause: ctrl.pause,
    resume: ctrl.resume,
    cancel: ctrl.cancel,
    getStatus: () =>
      Promise.resolve({
        state: ctrl.state,
        itemsProcessed: scannedFilesCount,
        description: currentItem || undefined,
      }),
    onComplete: () => completion,
  };
};
