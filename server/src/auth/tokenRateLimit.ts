import { createHash } from "node:crypto";
import { config } from "../config/config.ts";
import type { TokenKind } from "./authService.ts";

/**
 * Per-token request limits, checked once a token is known to be valid.
 *
 * Each token has a bucket that holds `burst` requests and refills at
 * `perSecond`, so a burst is fine and a sustained flood is not. The web client
 * is bursty by design: the grid loads a 200-tile page of thumbnails at once,
 * and a fast scroll loads several. Limits differ by kind of token; see
 * PHOTRIX_RATE_* in config.ts.
 *
 * This bounds what one valid token can cost the server. It is no defence
 * against guessing tokens, which isn't feasible anyway.
 */
type Bucket = { remaining: number; updatedAt: number };

/** Keyed by digest, so this map never holds a credential. Least recently used first. */
const buckets = new Map<string, Bucket>();

// Forgetting a bucket refills it, so the cap must be far above the number of
// tokens in use at once. The one dropped is the one idle longest.
export const MAX_TRACKED_TOKENS = 10_000;

/** Spends one request; returns the seconds to wait when the token has none left, else null. */
export const takeTokenRequest = (
  token: string,
  kind: TokenKind,
  now = Date.now(),
): number | null => {
  const { burst, perSecond } = config().auth.rateLimits[kind];
  const key = createHash("sha256").update(token).digest("base64url");
  const previous = buckets.get(key);
  // The wall clock can step back; that must not take requests away.
  const elapsedSeconds = previous ? Math.max(0, now - previous.updatedAt) / 1000 : 0;
  const available = previous
    ? Math.min(burst, previous.remaining + elapsedSeconds * perSecond)
    : burst;
  const allowed = available >= 1;

  buckets.delete(key);
  if (buckets.size >= MAX_TRACKED_TOKENS) {
    const idleLongest = buckets.keys().next().value;
    if (idleLongest !== undefined) buckets.delete(idleLongest);
  }
  buckets.set(key, { remaining: allowed ? available - 1 : available, updatedAt: now });

  return allowed ? null : Math.max(1, Math.ceil((1 - available) / perSecond));
};

/** Tests only. */
export const trackedTokenCount = () => buckets.size;
/** Tests only. */
export const resetTokenRateLimits = () => buckets.clear();
