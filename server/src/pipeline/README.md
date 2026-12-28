# pipeline

The indexing stages that turn files on disk into index rows. Each one is a
background task that `main.ts` registers with the task runner: it reads the
next batch of work from `IndexDatabase`, does it, and writes the result back.
They hold no state of their own between batches.

| File | What it owns |
| --- | --- |
| `fileSystemScanFolder.ts` | walks the media root, adds new paths, re-syncs indexed files whose size or date changed, and prunes missing ones (refuses to prune when the root looks unmounted) |
| `fileSystemMonitorFolder.ts` | turns disk events into index changes: creates, deletes, moves and in-place edits. The first scan waits for it to be ready |
| `folderWatcher.ts`, `watchFolderTree.ts` | the events themselves: one watch per folder, set up in a worker thread so a slow share never blocks requests, and retried when the root is missing |
| `reconcileMovedFiles.ts` | before a scan prunes a missing path, finds the same file at a new path (or an unedited copy) by quick hash, confirmed by full hash or, with no full hash yet, the same name, and moves its rows there instead |
| `resyncChangedFiles.ts` | re-syncs a file that changed on disk after it was indexed, keeping its rating, tags, caption and face fixes. A file with only a new date is compared by hash first, and just gets the date when its bytes are the same |
| `fileSystemRescanRecent.ts` | the periodic rescan of changed and newly appeared folders and the media root's own files, for writes the watcher never sees (another client on the share), plus a daily full walk for copies that put a folder's old date back. Each pass also looks again at recently written files, so one read mid-copy is re-read once the copy is done |
| `processFileInfo.ts` | file-level facts: size, created, modified |
| `processFileHashes.ts` | content fingerprints (`fileHandling/fileFingerprint.ts`): a quick hash of three 64 KB samples for every file, then a full SHA-256 in the background, so a file can be recognised after a move |
| `processExifMetadata.ts` | EXIF/XMP/probe output mapped onto `files` columns (the mapping is `fileHandling/fileUtils.ts`) |
| `processPlaceNames.ts` | GPS to the place words search matches on (`places/placeNames.ts`) |
| `processFaceClustering.ts` | drains the unclustered-face backlog into people (`people/store/faceClusterEdits.ts`) |
| `processMomentClustering.ts` | burst and near-duplicate stacks (`indexDatabase/momentClusterEngine.ts`) |

- Stages talk to the database only through `IndexDatabase` and its stores;
  none of them runs SQL.
- Stages that need an ML worker, a transcoder or a GPU live in their feature
  module instead: `imageAnalysis/`, `videoFaceAnalysis/`, `audioProcessing/`,
  `imageProcessing/` (thumbnails). They follow the same shape.
- Which stage runs when, and how they share the machine, is
  `taskOrchestrator/` and `backgroundTasks/`.
- Ordering lives in the queries, not here: `getFilesNeedingMetadataUpdate`
  in `indexDatabase/`, for example, only offers a photo to face detection
  once its EXIF is in.
