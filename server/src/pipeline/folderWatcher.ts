import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { getLogger } from "../observability/logger.ts";

const log = getLogger("folderWatcher");

export type FolderWatcherMessage =
  | { type: "ready" }
  | { type: "event"; relativePath: string }
  | { type: "error"; error: Error };

// Compiled, the worker is plain JavaScript; under tsx or jest it needs the shim
// that registers the TypeScript loader (as asyncSqlite.ts does).
const workerPath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  import.meta.url.endsWith(".js")
    ? "folderWatcherWorker.js"
    : "folderWatcherWorkerEntry.mjs",
);

const DEFAULT_RETRY_MS = 60_000;

type FolderWatcherOptions = {
  onEvent: (relativePath: string) => void;
  /** Watching again after a failure: anything may have changed in between. */
  onRecovered: () => void;
  /** How long after a failure to try again. */
  retryMs?: number;
};

/**
 * Watches a folder tree from a worker thread. Setting up the watches reads every
 * folder, which takes seconds on a network share and far longer when the share
 * is slow or gone; on the main thread that stopped every request.
 *
 * `ready` settles once the tree is watched or the first attempt has failed. It
 * never rejects.
 */
export const startFolderWatcher = (
  root: string,
  { onEvent, onRecovered, retryMs = DEFAULT_RETRY_MS }: FolderWatcherOptions,
): { ready: Promise<void>; stop: () => void } => {
  let stopped = false;
  let hasFailed = false;
  let worker: Worker;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let settleReady: () => void = () => undefined;
  const ready = new Promise<void>((resolve) => (settleReady = resolve));

  const start = () => {
    worker = new Worker(workerPath, { workerData: { root } });
    worker.on("message", (message: FolderWatcherMessage) => {
      if (stopped) return;
      if (message.type === "event") {
        onEvent(message.relativePath);
      } else if (message.type === "error") {
        log.warn({ err: message.error }, "Part of the media root can't be watched");
      } else {
        log.info("Watching the media root for changes");
        settleReady();
        if (hasFailed) onRecovered();
      }
    });
    worker.on("error", (err) => {
      log.warn({ err, retryMs }, "Can't watch the media root; trying again later");
    });
    // Always follows "error", and also covers a worker that ends without one.
    worker.on("exit", () => {
      settleReady();
      if (stopped) return;
      hasFailed = true;
      retryTimer = setTimeout(start, retryMs);
      retryTimer.unref();
    });
  };
  start();

  return {
    ready,
    stop: () => {
      stopped = true;
      clearTimeout(retryTimer);
      void worker.terminate();
    },
  };
};
