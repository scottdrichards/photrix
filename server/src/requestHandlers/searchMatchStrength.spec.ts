import { describe, expect, it } from "@jest/globals";
import { chanceBestZ, judgeMatchStrength } from "./searchMatchStrength.ts";

const stats = { count: 1_000, mean: 0.2, std: 0.02 };

describe("chanceBestZ", () => {
  it("grows with the library, as the best of more random scores does", () => {
    expect(chanceBestZ(20)).toBeGreaterThan(1.5);
    expect(chanceBestZ(20)).toBeLessThan(2);
    expect(chanceBestZ(1_000)).toBeGreaterThan(chanceBestZ(20));
    expect(chanceBestZ(177_000)).toBeGreaterThan(4);
    expect(chanceBestZ(177_000)).toBeLessThan(5);
  });
});

describe("judgeMatchStrength", () => {
  // chanceBestZ(1000) is about 3.2, so with a margin of 1 the bar is about 4.2.
  it("calls a search weak when the best photo is no better than chance", () => {
    const result = judgeMatchStrength({
      otherHits: 0,
      clipBest: 0.26,
      clipStats: stats,
      margin: 1,
    });
    expect(result.weak).toBe(true);
    expect(result.clipBestZ).toBeCloseTo(3, 5);
  });

  it("trusts a photo that stands well clear of the library", () => {
    const result = judgeMatchStrength({
      otherHits: 0,
      clipBest: 0.3,
      clipStats: stats,
      margin: 1,
    });
    expect(result.weak).toBe(false);
  });

  it("trusts any text, tag, transcript or sound match", () => {
    expect(
      judgeMatchStrength({ otherHits: 1, clipBest: 0.21, clipStats: stats, margin: 1 })
        .weak,
    ).toBe(false);
  });

  it("does not judge without CLIP stats or with too few photos", () => {
    expect(
      judgeMatchStrength({
        otherHits: 0,
        clipBest: 0.21,
        clipStats: undefined,
        margin: 1,
      }).weak,
    ).toBe(false);
    expect(
      judgeMatchStrength({
        otherHits: 0,
        clipBest: 0.21,
        clipStats: { count: 5, mean: 0.2, std: 0.02 },
        margin: 1,
      }).weak,
    ).toBe(false);
    expect(
      judgeMatchStrength({
        otherHits: 0,
        clipBest: undefined,
        clipStats: stats,
        margin: 1,
      }).weak,
    ).toBe(false);
  });
});
