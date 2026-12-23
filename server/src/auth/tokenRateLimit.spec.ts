import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import { overrideConfig, resetConfig } from "../config/config.fixture.ts";
import {
  MAX_TRACKED_TOKENS,
  resetTokenRateLimits,
  takeTokenRequest,
  trackedTokenCount,
} from "./tokenRateLimit.ts";
import type { TokenKind } from "./authService.ts";

/** How many of `count` requests at one moment get through. */
const spend = (token: string, kind: TokenKind, count: number, now: number) =>
  Array.from({ length: count }, () => takeTokenRequest(token, kind, now)).filter(
    (wait) => wait === null,
  ).length;

describe("takeTokenRequest", () => {
  beforeEach(resetTokenRateLimits);
  afterEach(resetConfig);

  it("allows a burst up to the limit, then says how long to wait", () => {
    overrideConfig({
      PHOTRIX_RATE_SHARE_BURST: "5",
      PHOTRIX_RATE_SHARE_PER_SECOND: "0.1",
    });
    expect(spend("t", "share", 5, 0)).toBe(5);
    expect(takeTokenRequest("t", "share", 0)).toBe(10);
    expect(takeTokenRequest("t", "share", 4_000)).toBe(6);
    expect(takeTokenRequest("t", "share", 10_000)).toBeNull();
  });

  it("refills at the configured rate, up to the burst and no further", () => {
    overrideConfig({ PHOTRIX_RATE_SHARE_BURST: "5", PHOTRIX_RATE_SHARE_PER_SECOND: "2" });
    spend("t", "share", 5, 0);
    expect(spend("t", "share", 10, 1_000)).toBe(2);
    expect(spend("t", "share", 10, 60_000)).toBe(5);
  });

  it("does not charge refused requests, so a client that waits is let back in", () => {
    overrideConfig({ PHOTRIX_RATE_API_BURST: "1", PHOTRIX_RATE_API_PER_SECOND: "1" });
    spend("t", "api", 100, 0);
    expect(takeTokenRequest("t", "api", 1_000)).toBeNull();
  });

  it("keeps each token's budget separate", () => {
    overrideConfig({ PHOTRIX_RATE_SHARE_BURST: "3" });
    spend("a", "share", 4, 0);
    expect(takeTokenRequest("a", "share", 0)).not.toBeNull();
    expect(takeTokenRequest("b", "share", 0)).toBeNull();
  });

  it("survives the clock stepping back", () => {
    overrideConfig({ PHOTRIX_RATE_API_BURST: "3", PHOTRIX_RATE_API_PER_SECOND: "1" });
    expect(takeTokenRequest("t", "api", 1_000_000)).toBeNull();
    expect(spend("t", "api", 5, 0)).toBe(2);
  });

  it.each([
    ["session", 2000, 100],
    ["share", 1000, 30],
    ["api", 600, 20],
  ] as const)("defaults: a %s gets %i at once, then %i a second", (kind, burst, rate) => {
    expect(spend("t", kind, burst + 50, 0)).toBe(burst);
    expect(spend("t", kind, burst, 1_000)).toBe(rate);
  });

  it("lets a fast scroll through: a 200-tile page every 2 s for a minute, signed in", () => {
    for (let page = 0; page < 30; page++) {
      expect(spend("t", "session", 201, page * 2_000)).toBe(201);
    }
  });

  it("tracks a bounded number of tokens, forgetting the one idle longest", () => {
    overrideConfig({ PHOTRIX_RATE_API_BURST: "1", PHOTRIX_RATE_API_PER_SECOND: "0.001" });
    takeTokenRequest("idle", "api", 0);
    takeTokenRequest("busy", "api", 0);
    for (let n = 0; n < MAX_TRACKED_TOKENS - 2; n++) takeTokenRequest(`t${n}`, "api", 0);
    takeTokenRequest("busy", "api", 0);
    takeTokenRequest("one more", "api", 0);
    expect(trackedTokenCount()).toBe(MAX_TRACKED_TOKENS);
    expect(takeTokenRequest("busy", "api", 0)).not.toBeNull();
    expect(takeTokenRequest("idle", "api", 0)).toBeNull();
  });
});
