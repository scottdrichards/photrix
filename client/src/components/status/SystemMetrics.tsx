import type { ServerStatus } from "../../api";
import css from "./StatusModal.module.css";

const formatBytes = (bytes: number) => {
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return `${gb.toFixed(1)} GB`;
  const mb = bytes / (1024 * 1024);
  return `${mb.toFixed(0)} MB`;
};

const formatMB = (mb: number) => {
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
  return `${mb.toFixed(0)} MB`;
};

type UtilizationBarProps = {
  label: string;
  percent: number;
  detail?: string;
};

const UtilizationBar = ({ label, percent, detail }: UtilizationBarProps) => {
  const pct = Math.max(0, Math.min(100, percent));
  const severity = pct >= 90 ? "high" : pct >= 70 ? "med" : "low";
  return (
    <div className={css.metricRow}>
      <div className={css.metricHeader}>
        <span className={css.metricLabel}>{label}</span>
        <span className={css.metricValue}>{pct}%</span>
      </div>
      <div className={css.metricBar}>
        <div
          className={`${css.metricBarFill} ${css[`severity-${severity}`]}`}
          style={{ width: `${pct}%` }}
        />
      </div>
      {detail ? <small className={css.metricDetail}>{detail}</small> : null}
    </div>
  );
};

type WorkerMetric = NonNullable<ServerStatus["system"]["workers"]>[number];
type GpuProc = NonNullable<
  NonNullable<ServerStatus["system"]["gpu"]>["processes"]
>[number];
type Arbitration = NonNullable<ServerStatus["arbitration"]>;

const ROLE_LABEL: Record<string, string> = {
  image: "Image analysis",
  clap: "Audio embedding (CLAP)",
  whisper: "Transcription (Whisper)",
  other: "Transcode / other",
};

// Driver/context overhead makes a small used-vs-processes gap normal; only
// call out external VRAM once it's big enough to matter for transcode headroom.
const EXTERNAL_VRAM_NOTEWORTHY_MB = 512;

const roleLabel = (role: string) => ROLE_LABEL[role] ?? role;

// A stacked bar of total VRAM split per GPU process, so it's obvious at a glance
// who is holding the card. Answers "why can't a video transcode get the GPU?".
// VRAM held by pids we can't see (host / sibling containers sharing the GPU)
// gets its own segment — without it that usage would masquerade as free space.
const VramBar = ({
  processes,
  totalMB,
  unaccountedMB = 0,
}: {
  processes: GpuProc[];
  totalMB: number;
  unaccountedMB?: number;
}) => {
  const usedMB = processes.reduce((sum, p) => sum + p.vramMB, 0) + unaccountedMB;
  const freeMB = Math.max(0, totalMB - usedMB);
  return (
    <div className={css.vramBar}>
      {unaccountedMB > 0 && (
        <div
          className={`${css.vramSegment} ${css["role-external"]}`}
          style={{ width: `${(unaccountedMB / totalMB) * 100}%` }}
          title={`Outside this container (host / other containers): ${formatMB(unaccountedMB)}`}
        />
      )}
      {processes.map((p) => (
        <div
          key={p.pid}
          className={`${css.vramSegment} ${css[`role-${p.role}`] ?? ""}`}
          style={{ width: `${(p.vramMB / totalMB) * 100}%` }}
          title={`${roleLabel(p.role)} (pid ${p.pid}): ${formatMB(p.vramMB)}`}
        />
      ))}
      <div className={css.vramFree} style={{ width: `${(freeMB / totalMB) * 100}%` }} />
    </div>
  );
};

export const ComputeSection = ({
  workers,
  processes,
  totalVramMB,
  unaccountedVramMB,
  arbitration,
  facesOnCpu,
  onClearTranscodes,
  clearTranscodesLabel,
}: {
  workers: WorkerMetric[];
  processes: GpuProc[];
  totalVramMB: number | undefined;
  unaccountedVramMB: number | undefined;
  arbitration: Arbitration | undefined;
  facesOnCpu: boolean;
  onClearTranscodes: () => void;
  clearTranscodesLabel: string;
}) => {
  // VRAM held outside this container (host / sibling containers) shows up as
  // unaccounted with no visible worker or process. Still render so that usage —
  // and the resulting transcode headroom loss — is visible instead of silently
  // vanishing the whole section.
  const hasUnaccounted = (unaccountedVramMB ?? 0) > 0;
  if (workers.length === 0 && processes.length === 0 && !hasUnaccounted) return null;

  // GPU processes with no registered worker (e.g. an ffmpeg NVENC transcode).
  const workerPids = new Set(workers.map((w) => w.pid));
  const otherProcs = processes.filter((p) => !workerPids.has(p.pid));

  return (
    <div className={css.metricsList}>
      <span className={css.label}>Compute workers / VRAM</span>

      {arbitration && (
        <div className={css.arbLine}>
          {arbitration.userActive && <span className={css.badge}>User active</span>}
          {arbitration.workersSuspended && (
            <span className={css.badge}>Background frozen</span>
          )}
          {arbitration.gpuReclaimed && (
            <span className={`${css.badge} ${css.badgeHot}`}>
              GPU reclaimed for playback
            </span>
          )}
          {facesOnCpu && (
            <span className={`${css.badge} ${css.badgeHot}`}>GPU full: faces on CPU</span>
          )}
          {!arbitration.userActive &&
            !arbitration.workersSuspended &&
            !arbitration.gpuReclaimed &&
            !facesOnCpu && (
              <span className={css.emptyText}>
                Idle — background work may use the GPU
              </span>
            )}
        </div>
      )}

      {totalVramMB && (processes.length > 0 || (unaccountedVramMB ?? 0) > 0) && (
        <VramBar
          processes={processes}
          totalMB={totalVramMB}
          unaccountedMB={unaccountedVramMB}
        />
      )}

      {workers.map((w) => (
        <div className={css.workerRow} key={w.pid}>
          <span className={`${css.roleDot} ${css[`role-${w.role}`] ?? ""}`} />
          <span className={css.workerLabel}>{roleLabel(w.role)}</span>
          <span className={css.workerStat}>
            {w.vramMB > 0 ? `${formatMB(w.vramMB)} VRAM` : "no VRAM"} •{" "}
            {formatMB(w.rssMB)} RAM
          </span>
          {w.suspended && <span className={css.badge}>frozen</span>}
          {w.leases > 0 && <span className={css.badge}>in use</span>}
        </div>
      ))}

      {otherProcs.map((p) => (
        <div className={css.workerRow} key={p.pid}>
          <span className={`${css.roleDot} ${css[`role-${p.role}`] ?? ""}`} />
          <span className={css.workerLabel}>{roleLabel(p.role)}</span>
          <span className={css.workerStat}>{formatMB(p.vramMB)} VRAM</span>
        </div>
      ))}

      {(unaccountedVramMB ?? 0) >= EXTERNAL_VRAM_NOTEWORTHY_MB && (
        <div className={css.workerRow}>
          <span className={`${css.roleDot} ${css["role-external"]}`} />
          <span className={css.workerLabel}>Outside this container</span>
          <span className={css.workerStat}>{formatMB(unaccountedVramMB!)} VRAM</span>
        </div>
      )}

      <div>
        <button
          className={`btn btn-ghost ${css.tabBtn}`}
          onClick={onClearTranscodes}
          disabled={clearTranscodesLabel === "Clearing..."}
        >
          {clearTranscodesLabel}
        </button>
      </div>
    </div>
  );
};

type SystemUtilizationProps = {
  system: NonNullable<ServerStatus["system"]>;
};

/** CPU, memory, disk and GPU load bars. */
export const SystemUtilization = ({ system }: SystemUtilizationProps) => (
  <div className={css.metricsList}>
    <span className={css.label}>System utilization</span>
    <UtilizationBar
      label={`CPU (${system.cpu.cores} cores)`}
      percent={system.cpu.usage}
    />
    <UtilizationBar
      label="Memory"
      percent={system.memory.usage}
      detail={`${formatBytes(system.memory.used)} / ${formatBytes(system.memory.total)}`}
    />
    {system.disk && (
      <UtilizationBar
        label="Disk"
        percent={system.disk.utilization ?? 0}
        detail={
          [
            system.disk.iopsRead != null ? `${system.disk.iopsRead} r/s` : null,
            system.disk.iopsWrite != null ? `${system.disk.iopsWrite} w/s` : null,
            system.disk.readLatencyMs != null
              ? `read ${system.disk.readLatencyMs}ms`
              : null,
            system.disk.writeLatencyMs != null
              ? `write ${system.disk.writeLatencyMs}ms`
              : null,
          ]
            .filter(Boolean)
            .join(" • ") || undefined
        }
      />
    )}
    {system.gpu && (
      <UtilizationBar
        label="GPU"
        percent={system.gpu.usage}
        detail={
          system.gpu.memory
            ? `${formatMB(system.gpu.memory.used)} / ${formatMB(system.gpu.memory.total)}`
            : undefined
        }
      />
    )}
  </div>
);
