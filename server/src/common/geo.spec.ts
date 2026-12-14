import { describe, expect, it } from "@jest/globals";
import { haversineKm } from "./geo.ts";

describe("haversineKm", () => {
  it("measures a known distance", () => {
    // Seattle to Paris, ~7900 km.
    expect(haversineKm(47.6, -122.33, 48.85, 2.35)).toBeGreaterThan(7800);
    expect(haversineKm(47.6, -122.33, 48.85, 2.35)).toBeLessThan(8100);
  });

  it("is zero for the same point, and half the globe for antipodes", () => {
    expect(haversineKm(10, 20, 10, 20)).toBe(0);
    expect(haversineKm(0, 0, 0, 180)).toBeCloseTo(Math.PI * 6371, 0);
  });
});
