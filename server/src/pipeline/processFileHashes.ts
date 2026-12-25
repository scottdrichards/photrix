import { stat } from "node:fs/promises";
import path from "node:path";
import { batch } from "../common/batch.ts";
import { attempt, isNotFound } from "../common/result.ts";
import { stripLeadingSlash } from "../common/stripLeadingSlash.ts";
import { fullFileHash, quickFileHash } from "../fileHandling/fileFingerprint.ts";
import type { IndexDatabase } from "../indexDatabase/indexDatabase.ts";
import { getLogger } from "../observability/logger.ts";
import { createTaskController } from "../taskOrchestrator/taskController.ts";
import type { TaskRunner } from "../taskOrchestrator/taskTypes.ts";

const log = getLogger("processFileHashes");

// A quick hash is three small reads, so over the NAS it waits on round trips,
// not bandwidth: several at once keep the link busy. A full hash is bandwidth
// bound, so one at a time.
const QUICK_BATCH = 200;
const QUICK_PARALLELISM = 8;
const FULL_BATCH = 20;

type Entry = Awaited<ReturnType<IndexDatabase["tasks"]["getFilesNeedingHash"]>>[number];

/**
 * Fingerprints every file so it can be recognised after a move: a quick hash
 * for all of them first (about half an hour for the whole library over the
 * NAS), then a full hash of every byte in the background, rated and edited
 * files first. Reads files only; never writes to them. A file that is gone,
 * unreadable or changes while it is read is marked failed and skipped until it
 * is re-synced.
 */
export const processFileHashes = (database: IndexDatabase): TaskRunner => {
  const ctrl = createTaskController("File fingerprinting cancelled");
  const resumed = async () => {
    ctrl.checkCancelled();
    await ctrl.waitUntilResumed();
    ctrl.checkCancelled();
  };

  const hashOne = async ({ relativePath, quickHash, hashedSize, hashedModified }: Entry, kind: "quick" | "full") => {
    const fullPath = path.join(database.storagePath, stripLeadingSlash(relativePath));
    const result = await attempt(
      (async () => {
        const before = await stat(fullPath);
        const size = Number(before.size);
        const modified = Math.trunc(before.mtimeMs);
        // The quick hash is only reused when the bytes it describes haven't changed.
        const quick =
          kind === "full" && quickHash && hashedSize === size && hashedModified === modified
            ? quickHash
            : await quickFileHash(fullPath, size);
        const full = kind === "full" ? await fullFileHash(fullPath, size, resumed) : null;
        const after = await stat(fullPath);
        if (Number(after.size) !== size || Math.trunc(after.mtimeMs) !== modified) {
          throw new Error("The file changed while it was hashed");
        }
        await database.files.setFileHashes(relativePath, {
          quickHash: quick,
          fullHash: full,
          hashedSize: size,
          hashedModified: modified,
        });
        // A file dropped from the index with edits may have come back here.
        await database.files.restoreRemovedEdits(relativePath);
      })(),
    );
    if (result.ok) return;
    if (ctrl.state === "cancelled") throw result.error;
    if (!isNotFound(result.error)) {
      log.warn({ err: result.error, path: relativePath, kind }, "Could not fingerprint a file");
    }
    await database.files.markFileHashFailed(relativePath);
  };

  const completion: Promise<void> = (async () => {
    let quickCount = 0;
    let fullCount = 0;
    while (true) {
      await resumed();
      const entries = await database.tasks.getFilesNeedingHash("quick", QUICK_BATCH);
      if (entries.length === 0) break;
      for (const chunk of batch(entries, QUICK_PARALLELISM)) {
        await resumed();
        await Promise.all(chunk.map((entry) => hashOne(entry, "quick")));
      }
      quickCount += entries.length;
    }
    while (true) {
      await resumed();
      const entries = await database.tasks.getFilesNeedingHash("full", FULL_BATCH);
      if (entries.length === 0) break;
      for (const entry of entries) {
        await resumed();
        await hashOne(entry, "full");
      }
      fullCount += entries.length;
    }
    if (quickCount + fullCount > 0) log.info({ quickCount, fullCount }, "Files fingerprinted");
    ctrl.markComplete();
  })();

  return {
    pause: ctrl.pause,
    resume: ctrl.resume,
    cancel: ctrl.cancel,
    getStatus: async () => {
      const { hashed, pending } = await database.tasks.getFileHashProgress();
      const total = hashed + pending;
      return {
        state: ctrl.state,
        itemsProcessed: hashed,
        total,
        portionComplete: total > 0 ? hashed / total : undefined,
      };
    },
    onComplete: () => completion,
  };
};
