import { useEffect, useRef, useState } from "react";
import {
  type BackgroundTaskStatus,
  setBackgroundTasksEnabled,
  clearHlsSessions,
  subscribeStatusStream,
  type ServerStatus,
} from "../../api";
import { ProgressItem } from "./ProgressItem";
import { describeHoldup } from "./taskHoldup";
import css from "./StatusModal.module.css";
import { StatusCoverage } from "./StatusCoverage";
import { syncDialogOpenState } from "../syncDialogOpenState";
import { FeatureFlagsPanel } from "./FeatureFlagsPanel";
import { UnreadableFilesPanel } from "./UnreadableFilesPanel";
import { logFailure } from "../../logFailure";
import { ComputeSection, SystemUtilization } from "./SystemMetrics";
import { DevTracker } from "./DevTracker";

type ActiveTab = "tasks" | "unreadable" | "devtracker" | "flags";

type StatusModalProps = {
  isOpen: boolean;
  onDismiss: () => void;
};

const clampUnit = (value: number) => Math.max(0, Math.min(1, value));

type ProgressSample = { timestamp: number; itemsProcessed: number };

const formatEta = (remainingMs: number): string => {
  if (remainingMs < 60_000) return "< 1 minute remaining";
  const totalMinutes = Math.round(remainingMs / 60_000);
  if (totalMinutes < 60)
    return `${totalMinutes} minute${totalMinutes !== 1 ? "s" : ""} remaining`;
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  if (hours < 48) {
    const hPart = `${hours} hour${hours !== 1 ? "s" : ""}`;
    if (mins === 0) return `${hPart} remaining`;
    return `${hPart} ${mins} minute${mins !== 1 ? "s" : ""} remaining`;
  }
  const days = Math.floor(hours / 24);
  const hrs = hours % 24;
  const dPart = `${days} day${days !== 1 ? "s" : ""}`;
  if (hrs === 0) return `${dPart} remaining`;
  return `${dPart} ${hrs} hour${hrs !== 1 ? "s" : ""} remaining`;
};

const computeEta = (
  history: ProgressSample[],
  total: number,
  currentItemsProcessed: number,
): string | null => {
  if (history.length < 2) return null;
  const oldest = history[0];
  const newest = history[history.length - 1];
  const elapsedMs = newest.timestamp - oldest.timestamp;
  if (elapsedMs <= 0) return null;
  const itemsDone = newest.itemsProcessed - oldest.itemsProcessed;
  if (itemsDone <= 0) return null;
  const ratePerMs = itemsDone / elapsedMs;
  const remaining = total - currentItemsProcessed;
  if (remaining <= 0) return null;
  return formatEta(remaining / ratePerMs);
};

const capitalize = (value: string) => value[0]?.toUpperCase() + value.slice(1);

const HoldupBadge = ({ task }: { task: BackgroundTaskStatus }) => {
  if (!task.holdup) return null;
  const { text, gpu } = describeHoldup(task.holdup);
  return (
    <span className={`${css.badge} ${gpu ? css.badgeHot : ""}`} data-testid="task-holdup">
      {text}
    </span>
  );
};

const toProgress = (task: BackgroundTaskStatus) => {
  if (task.total == null || task.itemsProcessed == null || task.total <= 0) {
    return null;
  }

  const percent =
    task.portionComplete != null
      ? clampUnit(task.portionComplete)
      : clampUnit(task.itemsProcessed / task.total);

  return {
    completed: task.itemsProcessed,
    total: task.total,
    percent,
  };
};

const buildTaskDetail = (task: BackgroundTaskStatus) => {
  const detailParts = [
    `Queue: ${capitalize(task.queue)}`,
    task.state !== "running" && !task.holdup ? `State: ${capitalize(task.state)}` : null,
    task.description ?? null,
  ].filter(Boolean);

  return detailParts.length > 0 ? detailParts.join(" • ") : undefined;
};

export const StatusModal = ({ isOpen, onDismiss }: StatusModalProps) => {
  const [status, setStatus] = useState<ServerStatus | undefined>(undefined);
  const [isTogglingBackgroundTasks, setIsTogglingBackgroundTasks] = useState(false);
  const [toggleError, setToggleError] = useState<string | null>(null);
  const [clearTranscodesLabel, setClearTranscodesLabel] = useState("Clear transcodes");
  const [activeTab, setActiveTab] = useState<ActiveTab>("tasks");
  const dialogRef = useRef<HTMLDialogElement>(null);
  const progressHistoryRef = useRef<Map<string, ProgressSample[]>>(new Map());

  const backgroundTasksEnabled = status?.maintenance.backgroundTasksEnabled ?? true;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }

    syncDialogOpenState(dialog, isOpen);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    const progressHistory = progressHistoryRef.current;
    const unsubscribe = subscribeStatusStream(
      (data) => {
        const now = Date.now();
        for (const task of data.backgroundTasks) {
          if (task.itemsProcessed == null) continue;
          const history = progressHistory.get(task.id) ?? [];
          const lastSample = history[history.length - 1];
          if (lastSample?.itemsProcessed === task.itemsProcessed) continue;
          const updated = [
            ...history,
            { timestamp: now, itemsProcessed: task.itemsProcessed },
          ];
          progressHistory.set(task.id, updated.slice(-20));
        }
        setStatus(data);
      },
      // The stream reconnects by itself; the failure is recorded, not hidden.
      logFailure("status.stream.failed", "The server status stream dropped"),
    );

    return () => {
      unsubscribe();
      progressHistory.clear();
      setStatus(undefined);
      setIsTogglingBackgroundTasks(false);
      setToggleError(null);
    };
  }, [isOpen]);

  const onToggleBackgroundTasks = async (enabled: boolean) => {
    setIsTogglingBackgroundTasks(true);
    setToggleError(null);

    try {
      const response = await setBackgroundTasksEnabled(enabled);
      setStatus((prev) =>
        prev
          ? { ...prev, maintenance: { backgroundTasksEnabled: response.enabled } }
          : prev,
      );
    } catch (error) {
      setToggleError(
        error instanceof Error
          ? error.message
          : "Failed to update background task setting",
      );
    } finally {
      setIsTogglingBackgroundTasks(false);
    }
  };

  const onClearTranscodes = async () => {
    setClearTranscodesLabel("Clearing...");
    try {
      await clearHlsSessions();
      setClearTranscodesLabel("Cleared");
    } catch {
      setClearTranscodesLabel("Error — retry?");
    } finally {
      setTimeout(() => setClearTranscodesLabel("Clear transcodes"), 3000);
    }
  };

  return (
    <dialog ref={dialogRef} onClose={onDismiss} className={css.dialog}>
      <div className={css.dialogBody}>
        <div className={css.tabBar}>
          <h2>Server Status</h2>
          <div className={css.tabButtons}>
            <button
              className={`btn ${activeTab === "tasks" ? "btn-primary" : "btn-ghost"} ${css.tabBtn}`}
              onClick={() => setActiveTab("tasks")}
            >
              Background tasks
            </button>
            <button
              className={`btn ${activeTab === "unreadable" ? "btn-primary" : "btn-ghost"} ${css.tabBtn}`}
              onClick={() => setActiveTab("unreadable")}
            >
              Unreadable files
            </button>
            <button
              className={`btn ${activeTab === "devtracker" ? "btn-primary" : "btn-ghost"} ${css.tabBtn}`}
              onClick={() => setActiveTab("devtracker")}
            >
              Dev tracker
            </button>
            <button
              className={`btn ${activeTab === "flags" ? "btn-primary" : "btn-ghost"} ${css.tabBtn}`}
              onClick={() => setActiveTab("flags")}
            >
              Feature flags
            </button>
          </div>
        </div>

        {isOpen && activeTab === "unreadable" && <UnreadableFilesPanel />}
        {activeTab === "devtracker" && <DevTracker />}
        {activeTab === "flags" && <FeatureFlagsPanel />}

        {activeTab === "tasks" && !status && <progress />}
        {activeTab === "tasks" && status && (
          <div className={css.container}>
            {status.system && <SystemUtilization system={status.system} />}

            {status.system && (
              <ComputeSection
                workers={status.system.workers ?? []}
                processes={status.system.gpu?.processes ?? []}
                totalVramMB={status.system.gpu?.memory?.total}
                unaccountedVramMB={status.system.gpu?.unaccountedMB}
                arbitration={status.arbitration}
                facesOnCpu={status.backgroundTasks.some(
                  (task) => task.holdup?.reason === "faces-on-cpu",
                )}
                onClearTranscodes={onClearTranscodes}
                clearTranscodesLabel={clearTranscodesLabel}
              />
            )}

            <div className={css.toggleRow}>
              <label className="switch-label">
                <input
                  type="checkbox"
                  role="switch"
                  className="switch-track"
                  aria-label="Enable background tasks"
                  checked={backgroundTasksEnabled}
                  disabled={isTogglingBackgroundTasks}
                  onChange={(e) => onToggleBackgroundTasks(e.target.checked)}
                />
                <span>Enable background tasks</span>
              </label>
              <small>When disabled, the server only runs user-blocking work.</small>
              {toggleError ? <span className={css.errorText}>{toggleError}</span> : null}
            </div>

            <div className={css.taskList}>
              <span className={css.label}>Background tasks</span>
              {status.backgroundTasks.length === 0 ? (
                <span className={css.emptyText}>
                  No background tasks running or queued.
                </span>
              ) : (
                status.backgroundTasks.map((task) => {
                  const progress = toProgress(task);
                  const detail = buildTaskDetail(task);
                  // A task that prices its own remaining work knows better
                  // than items-per-second, when its items differ in cost.
                  const eta =
                    task.etaMs != null
                      ? task.etaMs > 0
                        ? formatEta(task.etaMs)
                        : null
                      : progress && task.total != null && task.itemsProcessed != null
                        ? computeEta(
                            progressHistoryRef.current.get(task.id) ?? [],
                            task.total,
                            task.itemsProcessed,
                          )
                        : null;

                  if (progress) {
                    return (
                      <ProgressItem
                        key={task.id}
                        label={task.name}
                        progress={progress}
                        detail={detail}
                        eta={eta}
                        badge={<HoldupBadge task={task} />}
                        summaryLabel="items"
                      />
                    );
                  }

                  return (
                    <div className={css.taskRow} key={task.id}>
                      <span className={css.value}>{task.name}</span>
                      {detail ? <small>{detail}</small> : null}
                      <HoldupBadge task={task} />
                    </div>
                  );
                })
              )}
            </div>

            <StatusCoverage coverage={status.coverage} tasks={status.backgroundTasks} />
          </div>
        )}
        <div className={css.dialogActions}>
          <button className="btn btn-primary" onClick={onDismiss}>
            Close
          </button>
        </div>
      </div>
    </dialog>
  );
};
