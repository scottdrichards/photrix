import path from "node:path";
import { stripLeadingSlash } from "../common/stripLeadingSlash.ts";
import {
  getExifMetadataFromFile,
  getFastMediaDimensions,
} from "../fileHandling/fileUtils.ts";
import { classifyScreenCapture } from "../fileHandling/screenCapture.ts";
import { getLogger } from "../observability/logger.ts";
import { batch } from "../common/batch.ts";
import { IndexDatabase } from "../indexDatabase/indexDatabase.ts";
import type { TaskRunner } from "../taskOrchestrator/taskTypes.ts";
import { createTaskController } from "../taskOrchestrator/taskController.ts";

const log = getLogger("processExifMetadata");

const dbBatchSize = 200;
const parallelism = 4;

type TaskCtrl = ReturnType<typeof createTaskController>;

const fillMissingDimensions = async (ctrl: TaskCtrl, database: IndexDatabase) => {
  const attemptedPaths = new Set<string>();

  while (true) {
    ctrl.checkCancelled();
    await ctrl.waitUntilResumed();
    ctrl.checkCancelled();

    const items = (await database.tasks.getImagesMissingDimensions(dbBatchSize)).filter(
      ({ relativePath }) => !attemptedPaths.has(relativePath),
    );
    if (!items.length) return;

    for (const { relativePath } of items) {
      attemptedPaths.add(relativePath);
    }

    for (const chunk of batch(items, parallelism)) {
      ctrl.checkCancelled();
      await ctrl.waitUntilResumed();
      ctrl.checkCancelled();

      await Promise.all(
        chunk.map(async ({ relativePath }) => {
          const fullPath = path.join(
            database.storagePath,
            stripLeadingSlash(relativePath),
          );
          try {
            const dims = await getFastMediaDimensions(fullPath);
            if (dims.dimensionWidth !== undefined && dims.dimensionHeight !== undefined) {
              await database.files.addOrUpdateFileData(relativePath, dims);
            }
          } catch (err) {
            log.warn({ err, path: relativePath }, "Dimension fill-in failed");
          }
        }),
      );
    }
  }
};

export const processExifMetadata = (database: IndexDatabase): TaskRunner => {
  const ctrl = createTaskController("EXIF metadata processing cancelled");

  const completion: Promise<void> = (async () => {
    while (true) {
      ctrl.checkCancelled();

      const items = await database.tasks.getFilesNeedingMetadataUpdate(
        "exif",
        dbBatchSize,
      );
      if (!items.length) {
        // All EXIF processing done. Fill in dimensions for images that were
        // processed before sharp was available and have null dimensionsWidth.
        await fillMissingDimensions(ctrl, database);
        ctrl.markComplete();
        return;
      }

      for (const chunk of batch(items, parallelism)) {
        ctrl.checkCancelled();
        await ctrl.waitUntilResumed();
        ctrl.checkCancelled();

        await Promise.all(
          chunk.map(async (entry) => {
            const { relativePath } = entry;
            if (entry.sizeInBytes === 0) {
              await database.files.removeFile(relativePath);
              return;
            }
            const fullPath = path.join(
              database.storagePath,
              stripLeadingSlash(relativePath),
            );
            const now = new Date();
            try {
              const read = await getExifMetadataFromFile(fullPath);
              // The rating, tags and caption are seeded from the file once; after
              // an edit in photrix, the edit wins over whatever the file says, or
              // a re-sync (any change to the file's bytes) would undo it.
              const { rating: _rating, tags: _tags, description: _description, ...fromFile } = read;
              const exif = entry.hasUserEdits ? fromFile : read;
              const hasRegions = Array.isArray(exif.regions) && exif.regions.length > 0;
              // Re-saving region faces deletes and re-inserts the file's face
              // rows, so a re-read (a metadata backfill) that finds the same
              // regions leaves them alone rather than churn their ids.
              const previousRegions = hasRegions
                ? (await database.files.getFileRecord(relativePath))?.regions
                : undefined;
              await database.files.addOrUpdateFileData(entry.relativePath, {
                ...exif,
                exifProcessedAt: now.toISOString(),
              });
              if (
                hasRegions &&
                exif.regions &&
                JSON.stringify(previousRegions) !== JSON.stringify(exif.regions)
              ) {
                await database.faces.saveFacesFromMetadataRegions(
                  entry.relativePath,
                  exif.regions,
                  now,
                );
              }
            } catch (err) {
              log.warn({ err, path: relativePath }, "EXIF extraction failed");
              const errorDate = new Date();
              // The header could not be read, but a capture's file name still
              // identifies it.
              await database.files.addOrUpdateFileData(entry.relativePath, {
                exifProcessedAt: errorDate.toISOString(),
                isScreenCapture: classifyScreenCapture({
                  fileName: path.basename(relativePath),
                  mimeType: entry.mimeType ?? undefined,
                }),
              });
            }
          }),
        );
      }
    }
  })();

  return {
    pause: ctrl.pause,
    resume: ctrl.resume,
    cancel: ctrl.cancel,
    getStatus: async () => {
      const counts = await database.stats.getStatusCounts();
      const totalEligible = counts.imageEntries + counts.videoEntries;
      const done = Math.max(0, totalEligible - counts.missingMediaMetadata);
      return {
        state: ctrl.state,
        itemsProcessed: done,
        total: totalEligible,
        portionComplete: totalEligible > 0 ? done / totalEligible : undefined,
      };
    },
    onComplete: () => completion,
  };
};
