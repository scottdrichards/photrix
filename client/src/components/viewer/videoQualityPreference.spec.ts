import { describe, expect, it } from "vitest";
import { pickLevelForHeight } from "./videoQualityPreference";

const levels = (...heights: number[]) => heights.map((height) => ({ height }));

describe("pickLevelForHeight", () => {
  it("picks the exact height when the ladder has it", () => {
    expect(pickLevelForHeight(levels(360, 720, 1080), 720)).toBe(1);
  });

  it("picks the tallest variant below the preference", () => {
    expect(pickLevelForHeight(levels(360, 720), 1080)).toBe(1);
  });

  it("falls back to the shortest variant when all are taller", () => {
    expect(pickLevelForHeight(levels(1080, 720, 480), 360)).toBe(2);
  });
});
