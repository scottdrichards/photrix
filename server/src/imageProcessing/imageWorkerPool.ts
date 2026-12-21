import { spawn } from "child_process";
import { dirname, resolve } from "path";
import { fileURLToPath } from "url";
import { getLogger } from "../observability/logger.ts";
import { logFailure } from "../common/logFailure.ts";

const scriptPath = resolve(dirname(fileURLToPath(import.meta.url)), "process_image.py");

const log = getLogger("convertImage");

// ---------------------------------------------------------------------------
// Persistent conversion worker pool.
//
// Every conversion used to spawn a fresh Python process, which re-imports PIL
// and pillow_heif (a native lib) before touching a single pixel — ~0.5–1s of
// pure startup tax per image. A burst of uncached grid previews queues those
// spawns behind the media-conversion concurrency cap and the tail request
// waits 10s+. Instead we keep a small pool of `process_image.py --worker`
// processes alive (newline-delimited JSON over stdio, same pattern as the ML
// workers) so repeat conversions only pay for decode+encode.
//
// The pool sizes itself to observed demand: the scheduler admits at most
// PHOTRIX_MEDIA_CONVERSION_CONCURRENCY jobs at once, and each job briefly
// claims (or spawns) its own worker, so the pool never exceeds that cap.
// Idle workers are reaped after a TTL to give their RAM back.
// ---------------------------------------------------------------------------

const WORKER_READY_TIMEOUT_MS = 30_000;
const WORKER_IDLE_TTL_MS = 60_000;
const STDERR_TAIL_LIMIT = 4_000;

/** The worker opened the file and could not decode its content; the worker itself is fine. */
export class UndecodableImageError extends Error {}

export type PoolWorker = {
  child: ReturnType<typeof spawn>;
  ready: Promise<void>;
  busy: boolean;
  dead: boolean;
  stderrTail: string;
  exitCode: number | null;
  currentId: number;
  pending: { id: number; resolve: () => void; reject: (error: Error) => void } | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
};

const pool: PoolWorker[] = [];

export const destroyWorker = (worker: PoolWorker, error: Error): void => {
  if (worker.dead) return;
  worker.dead = true;
  if (worker.idleTimer) clearTimeout(worker.idleTimer);
  worker.idleTimer = null;
  const index = pool.indexOf(worker);
  if (index >= 0) pool.splice(index, 1);
  // kill() reports an exited child by returning false; it doesn't throw.
  worker.child.kill("SIGKILL");
  const pending = worker.pending;
  worker.pending = null;
  pending?.reject(error);
};

const createWorker = (command: string, baseArgs: string[]): PoolWorker => {
  const child = spawn(command, [...baseArgs, scriptPath, "--worker"], {
    windowsHide: true,
  });

  const worker: PoolWorker = {
    child,
    ready: Promise.resolve(), // replaced below
    busy: false,
    dead: false,
    stderrTail: "",
    exitCode: null,
    currentId: 0,
    pending: null,
    idleTimer: null,
  };

  worker.ready = new Promise<void>((resolve, reject) => {
    let settled = false;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(readyTimer);
      fn();
    };
    const readyTimer = setTimeout(() => {
      settle(() =>
        reject(
          new Error(
            `Image conversion worker not ready within ${WORKER_READY_TIMEOUT_MS}ms`,
          ),
        ),
      );
      destroyWorker(worker, new Error("image conversion worker startup timed out"));
    }, WORKER_READY_TIMEOUT_MS);
    readyTimer.unref?.();

    let stdoutBuffer = "";
    child.stdout?.on("data", (data: Buffer) => {
      stdoutBuffer += data.toString();
      let newline: number;
      while ((newline = stdoutBuffer.indexOf("\n")) >= 0) {
        const line = stdoutBuffer.slice(0, newline).trim();
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
        if (!line) continue;
        let message: {
          type?: string;
          id?: number | null;
          ok?: boolean;
          error?: string;
          undecodable?: boolean;
        };
        try {
          message = JSON.parse(line) as typeof message;
        } catch {
          continue;
        }
        if (message.type === "ready") {
          settle(resolve);
          continue;
        }
        const pending = worker.pending;
        if (!pending || message.id !== pending.id) continue;
        worker.pending = null;
        if (message.ok) pending.resolve();
        else {
          const detail = message.error ?? "unknown conversion error";
          pending.reject(
            message.undecodable ? new UndecodableImageError(detail) : new Error(detail),
          );
        }
      }
    });

    child.stderr?.on("data", (data: Buffer) => {
      worker.stderrTail = (worker.stderrTail + data.toString()).slice(-STDERR_TAIL_LIMIT);
    });

    // The child's stdin can emit an async 'error' (e.g. EPIPE) if the Python
    // process dies between requests; without a listener Node escalates it to an
    // uncaught exception.
    child.stdin?.on("error", (error) => {
      log.debug({ err: error }, "image conversion worker stdin error");
    });

    child.once("error", (error) => {
      settle(() =>
        reject(new Error(`Failed to start image conversion worker: ${error.message}`)),
      );
      destroyWorker(worker, error);
    });

    child.once("close", (code) => {
      worker.exitCode = code;
      const detail =
        worker.stderrTail.trim() ||
        `image conversion worker exited with code ${code ?? "unknown"}`;
      settle(() => reject(new Error(detail)));
      destroyWorker(worker, new Error(detail));
    });
  });
  // A request waiting on this worker gets the failure itself; this records a
  // worker that died with nothing waiting (it then just leaves the pool).
  worker.ready.catch(logFailure(log, "Image conversion worker failed"));

  return worker;
};

export const acquireWorker = (command: string, baseArgs: string[]): PoolWorker => {
  const idle = pool.find((worker) => !worker.busy && !worker.dead);
  if (idle) {
    idle.busy = true;
    if (idle.idleTimer) clearTimeout(idle.idleTimer);
    idle.idleTimer = null;
    return idle;
  }
  const worker = createWorker(command, baseArgs);
  worker.busy = true;
  pool.push(worker);
  return worker;
};

export const releaseWorker = (worker: PoolWorker): void => {
  if (worker.dead) return;
  worker.busy = false;
  worker.idleTimer = setTimeout(() => {
    destroyWorker(worker, new Error("image conversion worker reaped after idle"));
  }, WORKER_IDLE_TTL_MS);
  worker.idleTimer.unref?.();
};

/**
 * Kill every pooled conversion worker. Called from the server's graceful
 * shutdown so a restart doesn't orphan them (they hold no VRAM, but each keeps
 * ~100MB of RSS alive forever otherwise).
 */
export const shutdownImageConversionWorkers = (): void => {
  for (const worker of [...pool]) {
    destroyWorker(worker, new Error("server shutting down"));
  }
};
