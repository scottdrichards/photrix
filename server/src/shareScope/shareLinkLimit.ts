/**
 * Request budgets for share-link callers on routes that cost real work: an
 * LLM call, a video transcode, a stored feedback item, a write to the
 * diagnostics buffer.
 *
 * A share link is handed to people outside the account and may be posted
 * anywhere, so whoever holds one could otherwise loop on these routes for
 * as long as the link lives. Signed-in callers have no budget here.
 *
 * Each budget counts requests per share token and route in a fixed window.
 * The counts live in memory only, so a restart clears them.
 */

export type ShareLinkLimit = {
  /** Requests allowed per window, for one share token on one route. */
  requests: number;
  windowSeconds: number;
};

type Window = { startedAt: number; windowMs: number; count: number };

const windows = new Map<string, Window>();

/** Drop expired windows once the map grows, so it stays bounded by live links. */
const PRUNE_ABOVE = 1_000;

const prune = (now: number) => {
  for (const [key, window] of windows) {
    if (now - window.startedAt >= window.windowMs) windows.delete(key);
  }
};

/**
 * Counts one request against `limit` for this token and route.
 * Returns null when it is within budget, or the seconds until the window
 * resets when it is not.
 */
export const takeShareLinkRequest = (
  token: string,
  routeKey: string,
  limit: ShareLinkLimit,
  now = Date.now(),
): number | null => {
  const key = `${routeKey}\u0000${token}`;
  const windowMs = limit.windowSeconds * 1000;
  let window = windows.get(key);
  if (!window || now - window.startedAt >= windowMs) {
    if (windows.size >= PRUNE_ABOVE) prune(now);
    window = { startedAt: now, windowMs, count: 0 };
    windows.set(key, window);
  }
  if (window.count >= limit.requests) {
    return Math.max(1, Math.ceil((window.startedAt + windowMs - now) / 1000));
  }
  window.count++;
  return null;
};

/** Tests only. */
export const resetShareLinkLimits = () => windows.clear();
