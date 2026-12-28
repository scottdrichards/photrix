import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { fileSystemScanFolder } from "./fileSystemScanFolder.ts";
import { reconcileMovedFiles } from "./reconcileMovedFiles.ts";
import { matchesDisk, resyncChangedFiles } from "./resyncChangedFiles.ts";
import { IndexDatabase } from "../indexDatabase/indexDatabase.ts";
import { getLogger } from "../observability/logger.ts";
import { batch } from "../common/batch.ts";
import { attempt, isNotFound } from "../common/result.ts";
import { config } from "../config/config.ts";

const log = getLogger("fileSystemRescanRecent");

// How far back a pass looks for files read mid-write: longer than any one file
// takes to copy, short enough that the list stays small. The daily full rescan
// catches the rest.
const MID_WRITE_WINDOW_MS = 6 * 60 * 60_000;
// A file modified more recently than this is probably still being written.
const SETTLED_AFTER_MS = 30_000;
const STAT_PARALLELISM = 32;

const noPause = () => Promise.resolve();

/**
 * Recursively collects every directory (absolute path) under `dir` that
 * changed since the last check: its own mtime is at or after `cutoffMs` (a
 * file was added, removed or renamed directly in it), or it wasn't there on
 * the last walk. The second test matters because copy tools such as
 * `rsync -a`, `robocopy /DCOPY:T` and Finder put a copied folder's original
 * date back, so a new folder can carry an mtime from years ago. A
 * directory's mtime does not bubble up to its ancestors, so every directory
 * still has to be visited; this only costs a `readdir` + `stat` per
 * directory, not per file, so it scales with folder count, not photo count.
 * Every directory visited goes into `seen`, for the next walk to compare.
 */
const collectChangedDirs = async (
  dir: string,
  cutoffMs: number,
  previouslySeen: ReadonlySet<string> | undefined,
  seen: Set<string>,
  changed: string[],
): Promise<void> => {
  // A directory that vanished mid-walk (moved or deleted concurrently) has
  // nothing to scope a scan to; the watcher or the next full scan reconciles
  // it. Any other failure is reported and the directory skipped.
  const listed = await attempt(Promise.all([readdir(dir, { withFileTypes: true }), stat(dir)]));
  if (!listed.ok) {
    if (!isNotFound(listed.error)) log.warn({ err: listed.error }, "Could not read a directory while rescanning");
    return;
  }
  const [entries, stats] = listed.value;
  seen.add(dir);
  const isNew = previouslySeen !== undefined && !previouslySeen.has(dir);
  if (stats.mtimeMs >= cutoffMs || isNew) {
    changed.push(dir);
  }

  for (const entry of entries) {
    if (entry.isDirectory()) {
      await collectChangedDirs(path.join(dir, entry.name), cutoffMs, previouslySeen, seen, changed);
    }
  }
};

/**
 * Indexes files sitting directly in the media root, and re-syncs changed ones. A scoped scan of the root
 * would walk the whole library, so the rescan never scans it; this adds just
 * its own new files. A file removed from the root is left to the watcher or
 * the next full scan.
 */
const addRootFiles = async (database: IndexDatabase): Promise<number> => {
  const listed = await attempt(readdir(database.storagePath, { withFileTypes: true }));
  if (!listed.ok) {
    log.warn({ err: listed.error }, "Could not read the media root while rescanning");
    return 0;
  }
  const names = await Promise.all(
    listed.value
      .filter((entry) => entry.isFile())
      .map(async (entry) => {
        const stats = await attempt(stat(path.join(database.storagePath, entry.name)));
        return stats.ok && stats.value.size > 0 ? entry.name : null;
      }),
  );
  const files = names.filter((name) => name !== null);
  await database.files.addPaths(files);
  await resyncChangedFiles(database, files, noPause);
  return files.length;
};

/**
 * Re-syncs files that were indexed while another computer was still copying
 * them to the share. Their folder doesn't change when the copy finishes, only
 * the file does, so the folder walk below can't see it. One still being written
 * is left for a later pass, so a long copy isn't read again on every pass.
 * Costs one `stat` per recently written file. Returns how many were re-synced.
 */
const resyncFilesReadMidWrite = async (database: IndexDatabase): Promise<number> => {
  const suspects = await database.files.getFilesPossiblyReadMidWrite(
    Date.now() - MID_WRITE_WINDOW_MS,
  );
  const finished: string[] = [];
  for (const chunk of batch(suspects, STAT_PARALLELISM)) {
    await Promise.all(
      chunk.map(async (file) => {
        const stats = await attempt(stat(path.join(database.storagePath, file.relativePath)));
        if (!stats.ok) {
          // A file that is gone is the watcher's or the next scan's to prune.
          if (!isNotFound(stats.error)) {
            log.warn({ err: stats.error, path: file.relativePath }, "Could not re-check a recent file");
          }
          return;
        }
        const settled = Math.abs(Date.now() - stats.value.mtimeMs) >= SETTLED_AFTER_MS;
        if (settled && !matchesDisk(file, stats.value)) finished.push(file.relativePath);
      }),
    );
  }
  return resyncChangedFiles(database, finished, noPause);
};

// Drop any changed directory that's a descendant of another changed directory
// already in the list — fileSystemScanFolder walks its subFolder recursively,
// so scanning the ancestor already covers the descendant and re-scanning both
// would just do the same work twice.
const dropNestedDuplicates = (dirs: string[]): string[] => {
  const sorted = [...dirs].sort((a, b) => a.length - b.length);
  const kept: string[] = [];
  for (const dir of sorted) {
    const isNested = kept.some(
      (ancestor) => dir === ancestor || dir.startsWith(ancestor + path.sep),
    );
    if (!isNested) kept.push(dir);
  }
  return kept;
};

/**
 * Complements the recursive `fs.watch` in `fileSystemMonitorFolder`, which
 * only sees changes made through the local filesystem's inotify layer — a
 * write made directly to the NAS over CIFS from another client never surfaces
 * an inotify event on this host, so files can land on disk and sit unindexed
 * until something else (a restart's full scan) notices them.
 *
 * Each pass walks the directory tree checking only directory mtimes and which
 * directories are new (not a full recursive file scan), then runs the
 * existing `fileSystemScanFolder` scoped to just those directories, plus the
 * media root's own files when the root changed. A copy into an existing
 * folder by a tool that then puts that folder's old date back changes nothing
 * this can see, so every `fullRescanIntervalMs` a pass walks the whole
 * library instead. Last, it looks again at files that may have been read while
 * they were still being copied.
 */
export const createRescanner = (database: IndexDatabase, onChange?: () => void) => {
  let lastScanMs = Date.now();
  // The startup scan just walked everything, so the first full rescan is due
  // one interval from now.
  let lastFullScanMs = Date.now();
  // Unknown until the first pass, which only seeds it.
  let previouslySeen: Set<string> | undefined;
  let rescanInProgress = false;

  const runFullScan = async (scanStartedAt: number) => {
    log.info("Periodic full rescan of the library");
    await fileSystemScanFolder(database).onComplete();
    lastFullScanMs = scanStartedAt;
    onChange?.();
  };

  const runScopedScan = async (cutoffMs: number) => {
    const changedDirs: string[] = [];
    const seen = new Set<string>();
    await collectChangedDirs(database.storagePath, cutoffMs, previouslySeen, seen, changedDirs);
    const rootChanged = changedDirs.includes(database.storagePath);
    const scoped = dropNestedDuplicates(
      changedDirs.filter((dir) => dir !== database.storagePath),
    );

    const rootFiles = rootChanged ? await addRootFiles(database) : 0;
    if (scoped.length) {
      log.info({ count: scoped.length }, "Periodic rescan found changed folders, scanning");
      // A file moved from one changed folder to another is missing from one
      // scan and new in the other, so match across all of them before pruning.
      const missingPaths: string[] = [];
      const newPaths: string[] = [];
      for (const absoluteDir of scoped) {
        const relativeDir = path.relative(database.storagePath, absoluteDir);
        await fileSystemScanFolder(database, relativeDir, undefined, (missing, added) => {
          missingPaths.push(...missing);
          newPaths.push(...added);
        }).onComplete();
      }
      if (missingPaths.length) {
        const unmatched = await reconcileMovedFiles(database, missingPaths, newPaths);
        if (unmatched.length) await database.files.removePaths(unmatched);
      }
    }
    if (scoped.length || rootFiles) onChange?.();
    previouslySeen = seen;
  };

  const runRescan = async () => {
    if (rescanInProgress) return;
    rescanInProgress = true;
    const cutoffMs = lastScanMs;
    const scanStartedAt = Date.now();
    try {
      const fullIntervalMs = config().media.fullRescanIntervalMs;
      if (fullIntervalMs > 0 && scanStartedAt - lastFullScanMs >= fullIntervalMs) {
        await runFullScan(scanStartedAt);
        // The full scan covered every folder, so the next scoped pass starts
        // from here and learns the folder list afresh.
        previouslySeen = undefined;
      }
      await runScopedScan(cutoffMs);
      if (await resyncFilesReadMidWrite(database)) onChange?.();
      // Only advance the watermark once the scans above have committed, so a
      // directory that changes again mid-run isn't skipped next cycle.
      lastScanMs = scanStartedAt;
    } catch (err) {
      log.warn({ err }, "Periodic rescan failed (will retry next interval)");
    } finally {
      rescanInProgress = false;
    }
  };

  return { runRescan };
};

/** Runs `createRescanner`'s pass every `rescanIntervalMs`. Returns a stop function. */
export const startPeriodicRescan = (
  database: IndexDatabase,
  onChange?: () => void,
): (() => void) => {
  const { runRescan } = createRescanner(database, onChange);
  const timer = setInterval(() => void runRescan(), config().media.rescanIntervalMs);
  timer.unref();
  return () => clearInterval(timer);
};
