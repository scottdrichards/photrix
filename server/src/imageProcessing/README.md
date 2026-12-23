# imageProcessing

Turns an original image into what the browser is sent, and a few per-image
measurements.

| File | What it owns |
| --- | --- |
| `convertImage.ts` | resizes, re-encodes and crops (sharp; Python via `process_image.py` for HEIC/RAW), cached on disk |
| `imagePythonInterpreter.ts` | finds and probes the Python that runs `process_image.py` (`PHOTRIX_PYTHON`, `.venv`, system) |
| `imageWorkerPool.ts` | the pool of long-lived `process_image.py --worker` processes, reaped when idle |
| `process_image.py` | the Pillow/pillow-heif converter; runs as a CLI or a `--worker` |
| `embeddedThumbnail.ts` | the `micro` tile from a JPEG's embedded EXIF thumbnail, read from the header only |
| `microThumbnail.ts` | which `micro` tile to serve: a cached 160 decode, the embedded thumbnail, or a fresh 160 decode |
| `thumbnailBackfill.ts` | background stage: makes grid tiles ahead of time, newest first |
| `faceCropBackfill.ts` | the People list's face crops, which each backfill pass makes first |
| `diagnoseUnreadable.ts` | whether a failed conversion is the file's own fault, and the plain reason shown to the owner |
| `sharpness.ts` | Laplacian-variance sharpness, used to rank a burst |
| `suggestRotation.ts`, `detect_horizon.py` | the editor's auto-straighten suggestion (Hough lines, confidence-gated) |

- Conversions share a small concurrency pool (`common/mediaConversionScheduler.ts`)
  with video frame grabs.
- A file that can't be decoded is remembered (`database.unreadable`) and skipped
  until its size or mtime changes. The owner sees the list under Server Status,
  Unreadable files, and can ask for another try there: do that after a decoder
  fix, since the files themselves haven't changed. Only a verdict on the
  content counts; when adding a failure path, leave it transient unless it is one.
- The Python scripts live beside the TypeScript that runs them and are found
  through `import.meta.url`, so a compiled server needs them copied into
  `dist/`: list each one in `server/scripts/copy-build-assets.mjs`. The
  interpreter comes from `python/pythonRuntime.ts`.
- Served by `requestHandlers/files/filesRequestHandler.ts` (`tryImageVariant`,
  `tryMicroThumbnail`, `tryImageCrop`). Cache eviction is
  `common/cacheEviction.ts`; grid tiles are exempt.
