import { getLogger } from "../observability/logger.ts";
import { recordServerDiagnosticEvent } from "../observability/diagnosticsStore.ts";
import { config } from "../config/config.ts";

const log = getLogger("TaskOrchestrator");

// After a user request, background/implied work treats the user as "active" for
// this long and yields via the duty cycle so the request is served promptly.
const ACTIVITY_COOLDOWN_MS = 2_000;

// Hard ceiling on how long a single user-activity lease can hold background work
// in a full stop without being refreshed. A lease whose release never runs (a
// response whose finish/close never fired, a lifecycle hook that never ended) used
// to pin a bare counter above zero forever, silently freezing all indexing: new
// and moved files sat unprocessed for 37h before anyone noticed. Past this age the
// lease is dropped and logged loudly by label so the leaking caller can be found.
// Well above the HTTP server's 5-minute requestTimeout; long-lived holders (HLS
// playback) refresh their lease while in use. PHOTRIX_USER_LEASE_MAX_MS.

// One holder of user activity (an in-flight request, a playback session, the
// startup warmup). release() is idempotent; refresh() pushes out the expiry for
// holders that legitimately outlive PHOTRIX_USER_LEASE_MAX_MS.
export type UserActivityLease = {
  release: () => void;
  refresh: () => void;
};

type LeaseState = { label: string; startedAt: number; expiresAt: number };

/**
 * Whether the user is using the app right now: true while any request lease is
 * held, and for a short cooldown after the last one or after a one-off note.
 * `onChange` runs after every change so the orchestrator can re-derive its
 * backoff.
 */
export const createUserActivity = ({
  now,
  onChange,
}: {
  now: () => number;
  onChange: () => void;
}) => {
  let activeUntil = 0;
  // Activity leases currently held. While any are live the box belongs to the
  // user, so background work stays fully stopped regardless of the cooldown
  // clock; the cooldown only adds a trailing grace period after the last one.
  const activeLeases = new Set<LeaseState>();

  const expireStaleLeases = () => {
    if (activeLeases.size === 0) return;
    const t = now();
    for (const lease of activeLeases) {
      if (t < lease.expiresAt) continue;
      activeLeases.delete(lease);
      log.warn(
        { label: lease.label, ageMs: t - lease.startedAt },
        "User-activity lease expired without release; dropping it so background work can resume",
      );
      recordServerDiagnosticEvent({
        level: "warn",
        event: "task.userLease.expired",
        message: `User-activity lease expired: ${lease.label}`,
        data: { label: lease.label, ageMs: t - lease.startedAt },
      });
    }
  };

  const extendCooldown = () => {
    activeUntil = now() + ACTIVITY_COOLDOWN_MS;
  };

  return {
    isActive: () => {
      expireStaleLeases();
      return activeLeases.size > 0 || now() < activeUntil;
    },
    note: () => {
      extendCooldown();
      onChange();
    },
    begin: (label: string): UserActivityLease => {
      const startedAt = now();
      const lease: LeaseState = {
        label,
        startedAt,
        expiresAt: startedAt + config().background.userLeaseMaxMs,
      };
      activeLeases.add(lease);
      // Extend the cooldown immediately too, so even a request that ends before
      // the next reconcile still leaves a trailing grace window.
      extendCooldown();
      onChange();
      return {
        release: () => {
          if (!activeLeases.delete(lease)) return; // already released or expired
          extendCooldown();
          onChange();
        },
        refresh: () => {
          if (activeLeases.has(lease))
            lease.expiresAt = now() + config().background.userLeaseMaxMs;
        },
      };
    },
    leaseCount: () => activeLeases.size,
    leases: () =>
      [...activeLeases].map(({ label, startedAt }) => ({
        label,
        ageMs: now() - startedAt,
      })),
  };
};
