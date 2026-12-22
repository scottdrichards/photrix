import { parentPort, workerData } from "node:worker_threads";
import type { FolderWatcherMessage } from "./folderWatcher.ts";
import { watchFolderTree } from "./watchFolderTree.ts";

const send = (message: FolderWatcherMessage) => parentPort?.postMessage(message);

// A root that can't be watched rejects here, which ends the worker with an
// error; folderWatcher.ts starts another one later.
await watchFolderTree((workerData as { root: string }).root, {
  onEvent: (relativePath) => send({ type: "event", relativePath }),
  onError: (error) => send({ type: "error", error }),
});
send({ type: "ready" });
