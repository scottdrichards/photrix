import { lstat, rename as fsRename } from "node:fs/promises";
import path from "node:path";
import { stripLeadingSlash } from "../common/stripLeadingSlash.ts";
import { getMirroredCacheBaseDirectory } from "../common/cacheUtils.ts";
import { clearMirroredCacheForFile } from "../fileHandling/clearMirroredCacheForFile.ts";
import { fileSystemScanFolder } from "./fileSystemScanFolder.ts";
import { startFolderWatcher } from "./folderWatcher.ts";
import { IndexDatabase } from "../indexDatabase/indexDatabase.ts";
import { getLogger } from "../observability/logger.ts";
import { attempt, isNotFound } from "../common/result.ts";

const log = getLogger("fileSystemMonitor");

// A rename on disk surfaces as a delete of the old path and a create of the new
// one, and `fs.watch` does not guarantee their order (on Linux the create is
// often delivered first). Buffer both sides for this window and pair them by
// content fingerprint, so a move is recognised regardless of arrival order and
// preserves the file's derived metadata instead of degrading to add + remove.
const MOVE_WINDOW_MS = 500;

// A single save often streams many `change` events as bytes are written. Wait
// this long after the last one before re-syncing, so we act on the settled file
// rather than reprocessing a half-written one repeatedly.
const DEFAULT_CHANGE_SETTLE_MS = 2000;

type PendingEntry = {
  sizeInBytes: number;
  modifiedMs: number;
  timer: ReturnType<typeof setTimeout>;
};

type FileSystemMonitorOptions = {
  /**
   * Called after the index gains new work (a new file appears, or a changed
   * file is queued for re-sync), so drained background processors can be
   * re-triggered.
   */
  onChange?: () => void;
  /**
   * How long to wait after the last `change` event on a file before re-syncing
   * it, to coalesce a save's write burst. Defaults to {@link DEFAULT_CHANGE_SETTLE_MS}.
   */
  changeSettleMs?: number;
  /** How long to wait before watching again after the media root couldn't be. */
  retryMs?: number;
};

/**
 * Keeps the index in step with changes on disk. `ready` settles once the tree is
 * watched (or can't be for now); a scan started after that misses nothing, since
 * every later change has an event.
 */
export const fileSystemMonitorFolder = (
  db: IndexDatabase,
  {
    onChange,
    changeSettleMs = DEFAULT_CHANGE_SETTLE_MS,
    retryMs,
  }: FileSystemMonitorOptions = {},
): { ready: Promise<void>; stop: () => void } => {
  const rootPath = db.storagePath;
  // Both keyed by relative path; each side is scanned by fingerprint to pair a
  // delete with a create (in either arrival order) into a single move.
  const pendingDeletes = new Map<string, PendingEntry>();
  const pendingCreates = new Map<string, PendingEntry>();
  const pendingResyncs = new Map<string, ReturnType<typeof setTimeout>>();
  // Unindexed paths last seen at 0 bytes, waiting for one more look.
  const pendingEmptyChecks = new Map<string, ReturnType<typeof setTimeout>>();
  let stopped = false;

  const toRelative = (filename: string) =>
    stripLeadingSlash(
      path.relative(rootPath, path.join(rootPath, filename)).replace(/\\/g, "/"),
    );

  // Match how processFileInfo stores mtime (`new Date(mtimeMs)`, which truncates
  // sub-millisecond precision) so the fingerprint stored in the DB and the one
  // derived from a live `stat` compare equal.
  const toModifiedMs = (mtimeMs: number) => Math.trunc(mtimeMs);

  const commitDelete = async (relativePath: string) => {
    pendingDeletes.delete(relativePath);
    clearTimeout(pendingResyncs.get(relativePath));
    pendingResyncs.delete(relativePath);
    if (!(await db.files.removeFile(relativePath))) {
      await db.files.removeFolder(relativePath);
    }
  };

  const completeMove = async (oldPath: string, newPath: string) => {
    log.info({ oldPath, newPath }, "Move detected");
    const moved = await db.files.moveFile(oldPath, newPath);
    if (moved) {
      await tryMoveCacheDir(path.join(rootPath, oldPath), path.join(rootPath, newPath));
    } else {
      // Source was not in the DB after all — just register the new path.
      await db.files.addPaths([newPath]);
    }
    onChange?.();
  };

  const tryMoveCacheDir = async (oldAbsPath: string, newAbsPath: string) => {
    const src = getMirroredCacheBaseDirectory(oldAbsPath);
    const dst = getMirroredCacheBaseDirectory(newAbsPath);
    if (src === dst) return;
    // No cache dir yet, or the destination already has one: either way the
    // cache regenerates on demand. Anything else is worth knowing about.
    const moved = await attempt(fsRename(src, dst));
    const { code } = moved.ok ? {} : (moved.error as NodeJS.ErrnoException);
    if (!moved.ok && code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") {
      log.warn({ err: moved.error }, "Could not move a cache directory after a rename");
    }
  };

  // Re-sync a file whose bytes changed in place: reset its derived index state
  // and drop its now-stale cached derivatives so the pipeline rebuilds them.
  // Debounced per path via CHANGE_SETTLE_MS to coalesce a save's write burst.
  const commitResync = async (relativePath: string) => {
    pendingResyncs.delete(relativePath);
    if (!(await db.files.markFileForResync(relativePath))) return;
    await clearMirroredCacheForFile(path.join(rootPath, relativePath));
    log.info({ path: relativePath }, "Change detected, re-syncing");
    onChange?.();
  };

  const scheduleResync = (relativePath: string) => {
    clearTimeout(pendingResyncs.get(relativePath));
    pendingResyncs.set(
      relativePath,
      setTimeout(() => void commitResync(relativePath), changeSettleMs),
    );
  };

  const scheduleEmptyCheck = (relativePath: string) => {
    if (pendingEmptyChecks.has(relativePath)) return;
    pendingEmptyChecks.set(
      relativePath,
      setTimeout(() => {
        pendingEmptyChecks.delete(relativePath);
        void (async () => {
          const stats = await attempt(lstat(path.join(rootPath, relativePath)));
          if (stopped) return;
          if (stats.ok && stats.value.isFile() && Number(stats.value.size) > 0) {
            await handleFileCreate(relativePath, stats.value);
          }
        })();
      }, MOVE_WINDOW_MS),
    );
  };

  const handleFileCreate = async (
    relativePath: string,
    stats: Awaited<ReturnType<typeof lstat>>,
  ) => {
    if (Number(stats.size) === 0) {
      // An in-place rewrite briefly truncates the file to 0 bytes, so a size-0
      // event is not proof the file is gone. If it's already indexed, treat it
      // as a change and let the debounced resync settle on the final content
      // (the info pass prunes files that really are empty).
      if (await db.files.getFileRecord(relativePath)) {
        scheduleResync(relativePath);
        return;
      }
      // A brand-new file is created empty and written a moment later, and the
      // create event often lands in between. The write's own event usually
      // follows, but the watcher can fold it into the create and send nothing
      // more, which left the file unindexed until the next full scan. Look
      // once more after the move window; a file still empty then is dropped.
      scheduleEmptyCheck(relativePath);
      return;
    }
    clearTimeout(pendingEmptyChecks.get(relativePath));
    pendingEmptyChecks.delete(relativePath);

    const sizeInBytes = Number(stats.size);
    const modifiedMs = toModifiedMs(Number(stats.mtimeMs));

    // Destination half of a move whose delete already arrived (delete-first).
    for (const [oldPath, pending] of pendingDeletes) {
      if (pending.sizeInBytes === sizeInBytes && pending.modifiedMs === modifiedMs) {
        clearTimeout(pending.timer);
        pendingDeletes.delete(oldPath);
        await completeMove(oldPath, relativePath);
        return;
      }
    }

    // Already indexed? Then this is an in-place edit (or a redundant event),
    // not a new file — INSERT OR IGNORE would silently drop it. Re-sync only if
    // the fingerprint actually moved.
    const existing = await db.files.getFileRecord(relativePath);
    if (existing) {
      if (existing.modified == null || existing.sizeInBytes == null) {
        // Not yet fingerprinted by the info pass — it's still queued for its
        // initial processing. Just make sure the pipeline is running.
        onChange?.();
        return;
      }
      const existingModifiedMs =
        existing.modified instanceof Date
          ? existing.modified.getTime()
          : Number(existing.modified);
      if (existing.sizeInBytes !== sizeInBytes || existingModifiedMs !== modifiedMs) {
        scheduleResync(relativePath);
      }
      return;
    }

    // Not indexed and unpaired: either a brand-new file, or the create half of a
    // move whose delete hasn't landed yet (create-first, the common order on
    // Linux). Buffer it; a matching delete within the window becomes a move,
    // otherwise it registers as a new file.
    clearTimeout(pendingCreates.get(relativePath)?.timer);
    pendingCreates.set(relativePath, {
      sizeInBytes,
      modifiedMs,
      timer: setTimeout(() => {
        pendingCreates.delete(relativePath);
        void (async () => {
          await db.files.addPaths([relativePath]);
          onChange?.();
        })();
      }, MOVE_WINDOW_MS),
    });
  };

  const handleDelete = async (relativePath: string) => {
    const record = await db.files.getFileRecord(relativePath);
    if (!record?.sizeInBytes || !record?.modified) {
      // No indexed metadata to fingerprint — delete immediately.
      await commitDelete(relativePath);
      return;
    }

    const modifiedMs =
      record.modified instanceof Date
        ? record.modified.getTime()
        : Number(record.modified);

    // Source half of a move whose create already arrived (create-first).
    for (const [newPath, pending] of pendingCreates) {
      if (
        pending.sizeInBytes === record.sizeInBytes &&
        pending.modifiedMs === modifiedMs
      ) {
        clearTimeout(pending.timer);
        pendingCreates.delete(newPath);
        await completeMove(relativePath, newPath);
        return;
      }
    }

    // Otherwise buffer the delete to pair with a create that may still arrive.
    pendingDeletes.set(relativePath, {
      sizeInBytes: record.sizeInBytes,
      modifiedMs,
      timer: setTimeout(() => void commitDelete(relativePath), MOVE_WINDOW_MS),
    });
  };

  const handleChange = async (filename: string) => {
    const relativePath = toRelative(filename);
    if (!relativePath) return;

    const absolutePath = path.join(rootPath, relativePath);

    try {
      const stats = await lstat(absolutePath);
      if (stats.isFile()) {
        await handleFileCreate(relativePath, stats);
      } else if (stats.isDirectory()) {
        // A new/renamed directory can drop in many files at once; scan it so they
        // are all registered, then wake the pipeline.
        await fileSystemScanFolder(db, relativePath).onComplete();
        onChange?.();
      }
    } catch (error) {
      if (isNotFound(error as Error)) {
        await handleDelete(relativePath);
      } else {
        // A share that stopped answering is not a deletion: dropping the entry
        // would lose the file's faces and names.
        log.warn(
          { err: error },
          "Could not read a changed path; leaving its index entry",
        );
      }
    }
  };

  const watcher = startFolderWatcher(rootPath, {
    onEvent: (filename) => void handleChange(filename),
    onRecovered: () =>
      void attempt(fileSystemScanFolder(db).onComplete()).then((scan) => {
        if (!scan.ok)
          log.warn({ err: scan.error }, "Scan after a watcher failure failed");
        onChange?.();
      }),
    retryMs,
  });

  const stop = () => {
    stopped = true;
    watcher.stop();
    for (const { timer } of pendingDeletes.values()) clearTimeout(timer);
    pendingDeletes.clear();
    for (const { timer } of pendingCreates.values()) clearTimeout(timer);
    pendingCreates.clear();
    for (const timer of pendingResyncs.values()) clearTimeout(timer);
    pendingResyncs.clear();
    for (const timer of pendingEmptyChecks.values()) clearTimeout(timer);
    pendingEmptyChecks.clear();
  };

  return { ready: watcher.ready, stop };
};
