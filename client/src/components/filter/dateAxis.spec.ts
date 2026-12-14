import { describe, expect, it } from "vitest";
import { buildTicks } from "./dateAxis";

const padding = { left: 18, right: 18 };
const at = (y: number, m: number, d = 1) => new Date(y, m, d).getTime();
const domainOf = (min: number, max: number) => ({ min, max, span: max - min });

describe("buildTicks", () => {
  it("has no ticks without a domain", () => {
    expect(buildTicks(null, "month", 640, padding)).toEqual([]);
  });

  it("puts year ticks on 1 January, stepping so they fit the width", () => {
    const ticks = buildTicks(domainOf(at(2000, 5), at(2020, 5)), "year", 400, padding);
    // 364px of chart fits four gaps: 2000, 2005 … 2020.
    expect(ticks.map((tick) => new Date(tick).getFullYear())).toEqual([
      2000, 2005, 2010, 2015, 2020,
    ]);
    for (const tick of ticks) {
      const date = new Date(tick);
      expect([date.getMonth(), date.getDate()]).toEqual([0, 1]);
    }
  });

  it("puts month ticks on the first of the month", () => {
    const ticks = buildTicks(
      domainOf(at(2024, 0, 15), at(2024, 5, 15)),
      "month",
      640,
      padding,
    );
    expect(ticks.map((tick) => new Date(tick).getMonth())).toEqual([0, 1, 2, 3, 4, 5]);
    expect(ticks.every((tick) => new Date(tick).getDate() === 1)).toBe(true);
  });

  it("steps days so a narrow chart doesn't crowd", () => {
    const ticks = buildTicks(
      domainOf(at(2024, 0, 1), at(2024, 0, 31)),
      "day",
      200,
      padding,
    );
    expect(ticks.length).toBeLessThanOrEqual(2 * Math.ceil(31 / 21));
    expect(ticks[0]).toBe(at(2024, 0, 1));
  });
});
