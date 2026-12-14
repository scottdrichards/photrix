import { access } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { getLogger } from "../observability/logger.ts";
import { buildPythonProcessEnv, resolvePythonCommand } from "./pythonRuntime.ts";
import {
  registerComputeWorker,
  computeWorkerSpawned,
  acquireGpuInitSlot,
  createSuspensionAwareTimeout,
  consumeDeliberateKill,
  killAndAwaitExit,
  markWorkerEvictedError,
} from "../taskOrchestrator/computeWorkers.ts";
import { config } from "../config/config.ts";

type Logger = ReturnType<typeof getLogger>;

/** The worker's first line: it has loaded and will take requests. */
export type ReadyMessage = { type: "ready" } & Record<string, unknown>;

/** A failed request, as the worker reports it. */
export type FailureMessage = { id: number | null; error: string } & Record<string, unknown>;

/** Context logged with a request (operation, path) when it is slow, fails or times out. */
type RequestContext = Record<string, unknown>;

export type PythonWorkerOptions = {
  /** The id the task orchestrator knows this worker by. */
  workerId: string;
  /** Names the worker in logs and errors, e.g. "CLAP worker". */
  name: string;
  log: Logger;
  /** File name of the script in server/python. */
  script: string;
  args?: () => string[];
  readyTimeoutMs: () => number;
  /** Throws to refuse a start: a kill switch, or a box that is busy. */
  beforeStart?: () => void;
  /** False when the worker loads on the CPU and needs no GPU init slot. */
  usesGpu?: () => boolean;
  /** Right after spawn, before the worker reports ready. */
  onSpawn?: (child: ChildProcessWithoutNullStreams) => void;
  /** Extra fields for the "ready" log line. */
  onReady?: (message: ReadyMessage) => Record<string, unknown> | void;
  /** After the process exits and pending requests are rejected. */
  onExit?: (exit: {
    code: number | null;
    signal: NodeJS.Signals | null;
    evicted: boolean;
    pendingCount: number;
  }) => void;
  /** When a request leaves the queue with an answer, or fails to dispatch. */
  onRequestDone?: () => void;
  /** When a request times out, before the worker is killed. */
  onTimeout?: (request: { id: number; elapsedMs: number; context: RequestContext }) => void;
  /** The error a failed request rejects with. */
  requestError?: (message: FailureMessage) => Error;
  /** Log each failed request as a warning. Off where failures are routine, like unreadable images. */
  warnOnFailure?: boolean;
};

/** A request that takes this long is logged when it finishes. */
const SLOW_REQUEST_MS = 5 * 60 * 1_000;

type Pending = {
  resolve: (message: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timeout: { clear: () => void };
  context: RequestContext;
  startedAt: number;
};

const fileExists = (filePath: string) =>
  access(filePath).then(
    () => true,
    () => false,
  );

/**
 * One long-lived Python process that answers JSON lines by request id.
 *
 * The client spawns it on the first request, waits for its "ready" line
 * (bounded, and with the GPU init slot held so two CUDA loads never overlap),
 * then sends `{ id, ...payload }` lines and matches answers by id. A request
 * that times out kills the process; when the process exits every pending
 * request is rejected, tagged as an eviction when the orchestrator killed it
 * on purpose, and the next request starts a fresh one.
 */
export const createPythonWorkerClient = (options: PythonWorkerOptions) => {
  const { workerId, name, log } = options;
  const scriptPath = path.resolve(process.cwd(), "python", options.script);

  let nextRequestId = 1;
  let child: ChildProcessWithoutNullStreams | null = null;
  let readyPromise: Promise<void> | null = null;
  let ready = false;
  const pending = new Map<number, Pending>();

  registerComputeWorker(workerId, () => child?.pid ?? null);

  const rejectAllPending = (error: Error) => {
    for (const { reject, timeout } of pending.values()) {
      timeout.clear();
      reject(error);
    }
    pending.clear();
  };

  /** The longest-running requests, for logs. */
  const describePending = () =>
    [...pending.entries()]
      .map(([id, request]) => ({ id, ...request.context, elapsedMs: Date.now() - request.startedAt }))
      .sort((a, b) => b.elapsedMs - a.elapsedMs)
      .slice(0, 5);

  const onAnswer = (message: { id: number } & Record<string, unknown>) => {
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    request.timeout.clear();
    options.onRequestDone?.();
    const elapsedMs = Date.now() - request.startedAt;
    if (typeof message.error === "string") {
      if (options.warnOnFailure) {
        log.warn(
          { id: message.id, ...request.context, elapsedMs, error: message.error },
          `${name} request failed`,
        );
      }
      request.reject(
        options.requestError?.(message as FailureMessage) ?? new Error(message.error),
      );
      return;
    }
    if (elapsedMs >= SLOW_REQUEST_MS) {
      log.info({ id: message.id, ...request.context, elapsedMs }, `${name} request completed slowly`);
    }
    request.resolve(message);
  };

  const start = async (): Promise<void> => {
    options.beforeStart?.();
    if (!(await fileExists(scriptPath))) {
      throw new Error(`${name} script missing at ${scriptPath}`);
    }

    const pythonCommand = await resolvePythonCommand();
    const pythonEnv = await buildPythonProcessEnv(pythonCommand);

    // Simultaneous CUDA model loads can run the card out of memory.
    const releaseGpuSlot = (options.usesGpu?.() ?? true) ? await acquireGpuInitSlot() : null;

    log.info(`Starting ${name} — may take a minute to download models on first run`);
    const process_ = spawn(pythonCommand, [scriptPath, ...(options.args?.() ?? [])], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: { ...pythonEnv, HF_HOME: path.join(config().media.cacheDir, "huggingface") },
    });
    child = process_;
    // A child born inside a user-request window is frozen at once.
    computeWorkerSpawned(workerId);
    options.onSpawn?.(process_);

    // stdin can emit an async EPIPE if the process dies between requests.
    // Unhandled, Node escalates it and takes the server down; the exit handler
    // below already rejects what was pending.
    process_.stdin.on("error", (error) => {
      log.warn({ err: error }, `${name} stdin error (worker likely exited)`);
    });

    const slowTimer = setTimeout(() => {
      log.warn(`${name} is still loading — likely downloading its model for the first time`);
    }, 15_000);

    const readyLine = new Promise<void>((resolve, reject) => {
      let settled = false;

      // Without a bound, a worker that never reports ready (a stuck import, a
      // partial download) wedges every later request, because readyPromise is
      // shared. The clock pauses while the worker is frozen for a user request.
      const readyTimeoutMs = options.readyTimeoutMs();
      const readyTimer = createSuspensionAwareTimeout(workerId, readyTimeoutMs, () => {
        rejectReady(new Error(`${name} failed to become ready within ${readyTimeoutMs}ms`));
        process_.kill("SIGKILL");
      });

      const settle = () => {
        settled = true;
        clearTimeout(slowTimer);
        readyTimer.clear();
      };

      const resolveReady = (message: ReadyMessage) => {
        if (settled) return;
        settle();
        ready = true;
        log.info(options.onReady?.(message) ?? {}, `${name} ready`);
        resolve();
      };

      const rejectReady = (error: Error) => {
        if (settled) return;
        settle();
        reject(error);
      };

      createInterface({ input: process_.stdout }).on("line", (line) => {
        let message: Record<string, unknown>;
        try {
          message = JSON.parse(line) as Record<string, unknown>;
        } catch {
          return;
        }
        if ("type" in message) {
          if (message.type === "ready") resolveReady(message as ReadyMessage);
          else if (typeof message.error === "string") {
            rejectReady(new Error(`${name} failed to initialise: ${message.error}`));
          }
          return;
        }
        if (typeof message.id === "number") onAnswer(message as { id: number });
      });

      createInterface({ input: process_.stderr }).on("line", (line) => {
        log.warn({ line }, `${name} stderr`);
      });

      process_.once("error", (error) => {
        rejectReady(new Error(`Failed to start ${name} using '${pythonCommand}': ${error.message}`));
      });

      process_.once("exit", (code, signal) => {
        const pendingCount = pending.size;
        const stillPending = describePending();
        child = null;
        readyPromise = null;
        ready = false;
        // A kill the orchestrator made on purpose (GPU reclaim, an unload) is
        // not the files' fault: the task runner leaves them pending for retry.
        const evicted = consumeDeliberateKill(process_.pid);
        const error = new Error(
          `${name} exited${signal ? ` with signal ${signal}` : ` with code ${code ?? "unknown"}`}${evicted ? " (deliberately evicted for a user request)" : ""}`,
        );
        if (evicted) markWorkerEvictedError(error);
        log.warn({ code, signal, pendingCount, evicted, pending: stillPending }, `${name} exited`);
        rejectAllPending(error);
        options.onExit?.({ code, signal, evicted, pendingCount });
        if (!settled) rejectReady(error);
      });
    });

    try {
      await readyLine;
    } catch (error) {
      // A failed init is supposed to exit the process, but a stuck CUDA call
      // can leave it alive and holding VRAM. Make sure it is gone before the
      // GPU slot goes to the next worker: overlapping loads exhausted the
      // card in the 2026-08 incidents.
      await killAndAwaitExit(process_, { label: options.script });
      throw error;
    } finally {
      releaseGpuSlot?.();
    }
  };

  /** Starts the worker if it isn't running, and waits until it reports ready. */
  const ensureReady = async (): Promise<void> => {
    readyPromise ??= start();
    try {
      await readyPromise;
    } catch (error) {
      readyPromise = null;
      child = null;
      throw error;
    }
  };

  /**
   * Sends one request and resolves with the worker's answer. A failed answer
   * rejects with `requestError`; a timeout kills the worker.
   */
  const request = async <Answer extends Record<string, unknown>>(
    payload: Record<string, unknown>,
    { timeoutMs, context = {} }: { timeoutMs: number; context?: RequestContext },
  ): Promise<Answer> => {
    await ensureReady();
    const worker = child;
    if (!worker) throw new Error(`${name} is not available`);
    const id = nextRequestId++;

    return new Promise<Answer>((resolve, reject) => {
      const startedAt = Date.now();
      const timeout = createSuspensionAwareTimeout(workerId, timeoutMs, () => {
        pending.delete(id);
        const elapsedMs = Date.now() - startedAt;
        options.onTimeout?.({ id, elapsedMs, context });
        log.warn(
          { id, pid: child?.pid, ...context, elapsedMs, timeoutMs, otherPending: describePending() },
          `${name} timed out — killing process`,
        );
        // The exit handler rejects the rest, and the next request starts fresh.
        child?.kill();
        reject(new Error(`${name} timed out for request ${id}`));
      });

      pending.set(id, {
        resolve: resolve as (message: Record<string, unknown>) => void,
        reject,
        timeout,
        context,
        startedAt,
      });

      try {
        log.debug({ id, pid: worker.pid, ...context, pendingCount: pending.size }, `Dispatching ${name} request`);
        worker.stdin.write(JSON.stringify({ id, ...payload }) + "\n");
      } catch (error) {
        timeout.clear();
        pending.delete(id);
        options.onRequestDone?.();
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  };

  return {
    ensureReady,
    request,
    pid: () => child?.pid ?? null,
    isRunning: () => child !== null,
    /** Running and past its ready line. */
    isReady: () => child !== null && ready,
    /** Starting: spawned or waiting for the GPU slot, not yet ready. */
    isStarting: () => readyPromise !== null && !ready,
    pendingCount: () => pending.size,
    /** Signals the running process, if any. */
    kill: (signal: NodeJS.Signals) => child?.kill(signal),
  };
};

export type PythonWorkerClient = ReturnType<typeof createPythonWorkerClient>;
