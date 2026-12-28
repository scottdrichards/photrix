import { stat } from "node:fs/promises";
import path from "node:path";
import { attempt, isNotFound } from "../common/result.ts";
import { clearMirroredCacheForFile } from "../fileHandling/clearMirroredCacheForFile.ts";
import { fullFileHash, quickFileHash } from "../fileHandling/fileFingerprint.ts";
import type { IndexedFile } from "../indexDatabase/fileRecord.type.ts";
import type { IndexDatabase } from "../indexDatabase/indexDatabase.ts";
import { getLogger } from "../observability/logger.ts";

const log = getLogger("resyncChangedFiles");

type DiskStats = { size: number; mtimeMs: number };

// Stored times are whole milliseconds and a file's own can be finer, so a
// millisecond either way is rounding, not a change.
const sameTime = (a: number, b: number) => Math.abs(a - b) <= 1;

/** Whether a file still has the size and modified time it was indexed with. */
export const matchesDisk = (
  { sizeInBytes, modified }: Pick<IndexedFile, "sizeInBytes" | "modified">,
  { size, mtimeMs }: DiskStats,
): boolean =>
  sizeInBytes === size && modified !== null && sameTime(modified, Math.trunc(mtimeMs));

/**
 * Puts a file whose bytes changed back on every stage's queue, and drops the
 * cached derivatives made from its old bytes. Its rating, tags, caption and
 * face fixes stay (see `markFileForResync`). Returns whether it was indexed.
 */
export const resyncFile = async (
  database: IndexDatabase,
  relativePath: string,
): Promise<boolean> => {
  if (!(await database.files.markFileForResync(relativePath))) return false;
  await clearMirroredCacheForFile(path.join(database.storagePath, relativePath));
  log.info({ path: relativePath }, "Change detected, re-syncing");
  return true;
};

/**
 * Whether a file whose size is unchanged also holds the bytes it was indexed
 * with, by its stored hashes. Needs the full hash, taken of the same version of
 * the file the other stages read; without one the bytes count as changed.
 */
const hasIndexedBytes = async (
  database: IndexDatabase,
  { relativePath, modified }: Pick<IndexedFile, "relativePath" | "modified">,
  { size }: DiskStats,
  beforeRead: () => Promise<void>,
): Promise<boolean> => {
  const [stored] = await database.files.getFingerprints([relativePath]);
  if (!stored?.fullHash || stored.hashedSize !== size) return false;
  if (modified === null || stored.hashedModified === null) return false;
  if (!sameTime(stored.hashedModified, modified)) return false;
  const fullPath = path.join(database.storagePath, relativePath);
  return (
    (await quickFileHash(fullPath, size)) === stored.quickHash &&
    (await fullFileHash(fullPath, size, beforeRead)) === stored.fullHash
  );
};

/**
 * Re-syncs the given files whose size or modified time is no longer what the
 * index holds: one edited by another computer on the share, or read while it
 * was still being copied there. Each is checked again here, since the caller's
 * list can be minutes old. A file with only a new date is compared by hash
 * first and just gets the new date when its bytes are the same: a restored
 * backup or a remounted share can change every date in the library, and
 * reading each file once is far cheaper than finding its faces again. Reads the
 * files only; never writes to them. Returns how many were re-synced.
 */
export const resyncChangedFiles = async (
  database: IndexDatabase,
  relativePaths: string[],
  /** Runs before each file and each large read, so a scan can pause or cancel. */
  beforeRead: () => Promise<void>,
): Promise<number> => {
  let resynced = 0;
  let redated = 0;
  for (const relativePath of relativePaths) {
    await beforeRead();
    const stats = await attempt(stat(path.join(database.storagePath, relativePath)));
    if (!stats.ok) {
      if (!isNotFound(stats.error)) {
        log.warn(
          { err: stats.error, path: relativePath },
          "Could not re-check a changed file",
        );
      }
      continue;
    }
    // Emptied files are the scan's to prune.
    if (!stats.value.isFile() || stats.value.size === 0) continue;

    const record = await database.files.getFileRecord(relativePath);
    // Not indexed, or already waiting to be read.
    if (!record?.infoProcessedAt) continue;
    const indexed = {
      relativePath,
      sizeInBytes: record.sizeInBytes ?? null,
      modified: record.modified?.getTime() ?? null,
    };
    if (matchesDisk(indexed, stats.value)) continue;

    if (indexed.sizeInBytes === stats.value.size) {
      const unchanged = await attempt(
        hasIndexedBytes(database, indexed, stats.value, beforeRead),
      );
      // A cancelled scan stops here rather than re-syncing the file it was reading.
      await beforeRead();
      if (!unchanged.ok) {
        log.warn(
          { err: unchanged.error, path: relativePath },
          "Could not compare a changed file",
        );
      } else if (unchanged.value) {
        await database.files.setModified(relativePath, Math.trunc(stats.value.mtimeMs));
        redated += 1;
        continue;
      }
    }
    if (await resyncFile(database, relativePath)) resynced += 1;
  }
  if (resynced || redated)
    log.info({ resynced, redated }, "Files changed since they were indexed");
  return resynced;
};
