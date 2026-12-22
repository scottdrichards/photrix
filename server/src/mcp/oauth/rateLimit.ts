// Fixed-window request budgets per client address for the unauthenticated
// OAuth endpoints. Photrix's own login throttle still bounds password guesses
// per account; this keeps one address from flooding the endpoints themselves.

type Window = { startedAt: number; count: number };

const MAX_TRACKED = 10_000;

export const createRateLimit = (limit: number, windowMs: number) => {
  const windows = new Map<string, Window>();
  /** Counts one request; returns the seconds to wait when over budget, else 0. */
  return (key: string, now = Date.now()): number => {
    let window = windows.get(key);
    if (!window || now - window.startedAt >= windowMs) {
      if (windows.size >= MAX_TRACKED) {
        for (const [k, w] of windows) {
          if (now - w.startedAt >= windowMs) windows.delete(k);
        }
        // Still full of live windows: drop the oldest rather than grow.
        if (windows.size >= MAX_TRACKED) {
          const oldest = windows.keys().next().value;
          if (oldest !== undefined) windows.delete(oldest);
        }
      }
      window = { startedAt: now, count: 0 };
      windows.set(key, window);
    }
    window.count++;
    if (window.count <= limit) return 0;
    return Math.max(1, Math.ceil((window.startedAt + windowMs - now) / 1000));
  };
};
