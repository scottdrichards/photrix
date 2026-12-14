import type { BackgroundTaskStatus } from "@photrix/filter-contract";
import { attempt } from "../common/result.ts";
import type { QueueType, RunningTask } from "./taskTypes.ts";

const normalizeProgressValue = (value: number | undefined) => {
  if (value == null || !Number.isFinite(value)) {
    return undefined;
  }
  return Math.max(0, Math.min(1, value));
};

// A task's getStatus() may query the DB or a worker; cap how long a single
// status poll will wait on it so one slow/stuck task can't freeze every poller.
// On timeout the orchestrator reuses the task's last known status instead of
// surfacing an error (see read, below).
const STATUS_TIMEOUT_MS = 2_000;

// Sentinel: this poll's read didn't finish in time (or failed); fall back to the
// last known status rather than blocking or showing an error.
const STATUS_NOT_READY = Symbol("status-not-ready");

const bareRunningStatus = (task: RunningTask): BackgroundTaskStatus => ({
  id: `${task.queue}:${task.name}`,
  name: task.name,
  queue: task.queue as Extract<QueueType, "background" | "implied">,
  state: "running",
});

/**
 * Reads running tasks' own progress for the status view without letting one
 * slow task stall the poll: a slow or failed read falls back to the last
 * status that task reported.
 */
export const createTaskStatusCache = () => {
  // Last status we successfully read for each active task, keyed by status id.
  // A task's getStatus() can momentarily be slow (the DB is busy indexing), and
  // we'd rather show its most recent real progress than a transient error, so a
  // slow/failed read falls back to this instead of surfacing a timeout.
  const lastKnownStatus = new Map<string, BackgroundTaskStatus>();
  // getStatus() calls still in flight, keyed by status id. A slow read is reused
  // across polls instead of launching another (so they can't pile up), and when
  // it eventually resolves it refreshes lastKnownStatus for the next poll.
  const statusInflight = new Map<string, Promise<BackgroundTaskStatus>>();

  // Read one active task's status without ever blocking the whole payload or
  // surfacing a transient error. A getStatus() call still running from an
  // earlier poll is reused rather than duplicated; whenever one resolves it
  // refreshes lastKnownStatus. If the read is slower than STATUS_TIMEOUT_MS (or
  // fails), we return the last value we have instead of a timeout.
  const read = async (task: RunningTask): Promise<BackgroundTaskStatus> => {
    const { name, queue, runner } = task;
    const id = `${queue}:${name}`;

    if (!runner.getStatus) {
      const bare = bareRunningStatus(task);
      lastKnownStatus.set(id, bare);
      return bare;
    }

    let inflight = statusInflight.get(id);
    if (!inflight) {
      const getStatus = runner.getStatus;
      inflight = (async () => {
        const status = (await getStatus()) ?? {};
        const portionComplete = normalizeProgressValue(status.portionComplete);
        const built = {
          id,
          name,
          queue,
          state: status.state ?? "running",
          ...(status.itemsProcessed != null
            ? { itemsProcessed: status.itemsProcessed }
            : {}),
          ...(status.total != null ? { total: status.total } : {}),
          ...(portionComplete != null ? { portionComplete } : {}),
          ...(status.description ? { description: status.description } : {}),
          ...(status.etaMs != null && Number.isFinite(status.etaMs)
            ? { etaMs: Math.max(0, status.etaMs) }
            : {}),
        } as BackgroundTaskStatus;
        lastKnownStatus.set(id, built);
        return built;
      })();
      const tracked = inflight;
      statusInflight.set(id, tracked);
      // Keep the entry until it settles so later polls reuse it. Callers await
      // `tracked` and get its error; this bookkeeping only needs to know it settled.
      void attempt(tracked).then(() => {
        if (statusInflight.get(id) === tracked) statusInflight.delete(id);
      });
    }

    const raced = await Promise.race([
      inflight.then(
        (value) => value,
        () => STATUS_NOT_READY,
      ),
      new Promise<typeof STATUS_NOT_READY>((resolve) => {
        const timer = setTimeout(() => resolve(STATUS_NOT_READY), STATUS_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);

    if (typeof raced !== "symbol") return raced;
    return lastKnownStatus.get(id) ?? bareRunningStatus(task);
  };

  /** Drop what's kept for tasks that are no longer active, given their ids. */
  const forgetAllBut = (activeIds: Set<string>) => {
    // Drop bookkeeping for tasks that are no longer active so the maps can't
    // grow without bound across the process lifetime. (An entry still in flight
    // for an active task self-removes when it settles, so it's left alone here.)
    for (const id of lastKnownStatus.keys()) {
      if (!activeIds.has(id)) lastKnownStatus.delete(id);
    }
    for (const id of statusInflight.keys()) {
      if (!activeIds.has(id)) statusInflight.delete(id);
    }
  };

  return { read, forgetAllBut };
};
