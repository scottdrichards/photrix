import { afterEach, describe, expect, it } from "@jest/globals";
import { resetShareLinkLimits, takeShareLinkRequest } from "./shareLinkLimit.ts";

describe("takeShareLinkRequest", () => {
  const limit = { requests: 2, windowSeconds: 60 };
  afterEach(resetShareLinkLimits);

  it("allows the budget, then refuses with the seconds left in the window", () => {
    expect(takeShareLinkRequest("a", "/r", limit, 0)).toBeNull();
    expect(takeShareLinkRequest("a", "/r", limit, 1_000)).toBeNull();
    expect(takeShareLinkRequest("a", "/r", limit, 20_000)).toBe(40);
  });

  it("starts a fresh budget once the window has passed", () => {
    takeShareLinkRequest("a", "/r", limit, 0);
    takeShareLinkRequest("a", "/r", limit, 0);
    expect(takeShareLinkRequest("a", "/r", limit, 60_000)).toBeNull();
  });

  it("keeps separate budgets per token and per route", () => {
    takeShareLinkRequest("a", "/r", limit, 0);
    takeShareLinkRequest("a", "/r", limit, 0);
    expect(takeShareLinkRequest("b", "/r", limit, 0)).toBeNull();
    expect(takeShareLinkRequest("a", "/other", limit, 0)).toBeNull();
  });
});
