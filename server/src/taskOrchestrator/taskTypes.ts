/** The shapes the orchestrator schedules: queues, resources, tasks and their runners. */

export type QueueType = "blocking" | "implied" | "background";
// cpu/gpu/disk/network are notional fractions (0–1) tracked as reservations.
// memoryMB is checked against actual OS available memory (MemAvailable on Linux)
// minus already-reserved MB, so the system never over-commits RAM.
export type Resources = "gpu" | "cpu" | "disk" | "network" | "memoryMB";

export type TaskType =
  | "videoConversion"
  | "mediaMetadata"
  | "diskInfo"
  | "imageAnalysis"
  | "audioTranscription"
  | "audioEmbedding";

export type TaskRunner = {
  onComplete: () => Promise<void>;
  pause?: () => void;
  resume?: () => Promise<void>;
  cancel?: () => void;
  getStatus?: () => Promise<
    Partial<{
      state: "running" | "paused" | "cancelled" | "complete";
      itemsProcessed: number;
      total: number;
      portionComplete: number;
      description: string;
      /** See BackgroundTaskStatus.etaMs. */
      etaMs: number;
    }>
  >;
};

// "high" priority background tasks (e.g. the filesystem scan) keep running
// under system load and only yield to in-flight user requests, never to the
// load-based backoff. Defaults to "normal".
export type TaskPriority = "high" | "normal";

export type Task = {
  name: string;
  start: () => TaskRunner;
  type?: TaskType;
  resources?: Partial<Record<Resources, number>>;
  priority?: TaskPriority;
};

export type RunningTask = {
  name: string;
  type?: TaskType;
  queue: QueueType;
  priority: TaskPriority;
  runner: TaskRunner;
  requirements: Partial<Record<Resources, number>>;
};
