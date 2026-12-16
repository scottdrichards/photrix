import { config } from "../config/config.ts";
/**
 * Limits on password login, which is unauthenticated and costs a scrypt hash.
 *
 * Three independent limits, because none is enough alone:
 *
 * - **A global cap on hashes in flight.** Each hash runs on libuv's small
 *   thread pool, which file and DNS I/O share, so a flood of logins could still
 *   stall the site after the hash left the event loop. Past the cap a login
 *   waits in a short queue; past the queue it is refused.
 * - **A failure budget per client IP.** The IP is the one the trusted proxies
 *   vouch for (see clientIpFromRequest). Behind a tunnel every outside visitor
 *   may share one address, so this budget is generous.
 * - **A failure budget per username**, whatever address the attempts come
 *   from. This is what bounds password guessing against one account: an
 *   attacker who spreads guesses over many addresses still gets only this
 *   many per window. Unknown usernames get a budget too, so the limit doesn't
 *   reveal which names exist.
 */

const FAILURE_WINDOW_MS = 15 * 60_000;

/** Usernames are attacker-chosen; a key never needs more than this. */
const MAX_ACCOUNT_KEY_LENGTH = 256;

export class LoginThrottledError extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super("Too many login attempts");
  }
}

let hashesInFlight = 0;
const waiting: Array<() => void> = [];

const acquireHashSlot = async (): Promise<void> => {
  if (hashesInFlight < config().auth.login.maxConcurrent) {
    hashesInFlight++;
    return;
  }
  if (waiting.length >= config().auth.login.maxQueued) {
    throw new LoginThrottledError(5);
  }
  // The slot is handed over directly on release, so the count stays put.
  await new Promise<void>((resolve) => waiting.push(resolve));
};

const releaseHashSlot = (): void => {
  const next = waiting.shift();
  if (next) {
    next();
  } else {
    hashesInFlight--;
  }
};

type FailureWindow = { startedAt: number; failures: number };

/** Failures per key in fixed 15-minute windows. */
const createFailureBudget = () => {
  const windows = new Map<string, FailureWindow>();

  const current = (key: string, now: number): FailureWindow | undefined => {
    const window = windows.get(key);
    if (window && now - window.startedAt >= FAILURE_WINDOW_MS) {
      windows.delete(key);
      return undefined;
    }
    return window;
  };

  return {
    /** Seconds until `key` may try again, or null when it is under `limit`. */
    retryAfter: (key: string, limit: number, now: number): number | null => {
      const window = current(key, now);
      if (!window || window.failures < limit) return null;
      return Math.ceil((window.startedAt + FAILURE_WINDOW_MS - now) / 1000);
    },
    record: (key: string, now: number): void => {
      const window = current(key, now);
      if (window) {
        window.failures++;
        return;
      }
      // Drop expired windows as new ones open, so the map stays bounded by the
      // number of keys seen in the last window.
      for (const [other, entry] of windows) {
        if (now - entry.startedAt >= FAILURE_WINDOW_MS) windows.delete(other);
      }
      windows.set(key, { startedAt: now, failures: 1 });
    },
    clear: () => windows.clear(),
  };
};

const failuresByClient = createFailureBudget();
const failuresByAccount = createFailureBudget();

const accountKey = (username: string): string =>
  username.toLowerCase().slice(0, MAX_ACCOUNT_KEY_LENGTH);

/**
 * Runs one credential check under all three limits. `check` resolves to the
 * session token, or null for wrong credentials, which counts against both the
 * client and the username.
 */
export const throttleLogin = async (
  clientIp: string | null,
  username: string,
  check: () => Promise<string | null>,
): Promise<string | null> => {
  const client = clientIp ?? "unknown";
  const account = accountKey(username);
  const { maxFailures, maxAccountFailures } = config().auth.login;
  const now = Date.now();
  const retryAfter = Math.max(
    failuresByClient.retryAfter(client, maxFailures, now) ?? 0,
    failuresByAccount.retryAfter(account, maxAccountFailures, now) ?? 0,
  );
  if (retryAfter > 0) throw new LoginThrottledError(retryAfter);

  await acquireHashSlot();
  try {
    const token = await check();
    if (token === null) {
      const failedAt = Date.now();
      failuresByClient.record(client, failedAt);
      failuresByAccount.record(account, failedAt);
    }
    return token;
  } finally {
    releaseHashSlot();
  }
};

/**
 * Runs one passkey check under the per-client failure budget that password
 * logins share. A failed passkey counts against the client address only: the
 * account isn't known until a credential checks out, and the per-username
 * budget is for password guessing (a paused password must leave passkeys
 * working). There is no hash slot to take; verifying a signature is cheap.
 */
export const throttlePasskeyLogin = async <T>(
  clientIp: string | null,
  check: () => Promise<T | null>,
): Promise<T | null> => {
  const client = clientIp ?? "unknown";
  const now = Date.now();
  const retryAfter =
    failuresByClient.retryAfter(client, config().auth.login.maxFailures, now) ?? 0;
  if (retryAfter > 0) throw new LoginThrottledError(retryAfter);
  const result = await check();
  if (result === null) failuresByClient.record(client, Date.now());
  return result;
};

/** For tests. */
export const resetLoginThrottle = (): void => {
  failuresByClient.clear();
  failuresByAccount.clear();
};
