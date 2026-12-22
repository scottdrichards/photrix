import { describe, expect, it } from "@jest/globals";
import { parseIso6709 } from "./parseIso6709.ts";

// Landmark coordinates only: the Golden Gate Bridge, the Sydney Opera House,
// the Eiffel Tower.
describe("parseIso6709", () => {
  it("reads an iPhone point with altitude", () => {
    expect(parseIso6709("+37.8199-122.4783+067.000/")).toEqual({
      latitude: 37.8199,
      longitude: -122.4783,
      altitude: 67,
    });
  });

  it("reads an Android point without altitude", () => {
    expect(parseIso6709("-33.8568+151.2153/")).toEqual({
      latitude: -33.8568,
      longitude: 151.2153,
    });
  });

  it("reads degree-minute and degree-minute-second forms", () => {
    const dm = parseIso6709("+4851.505+00217.649/");
    expect(dm?.latitude).toBeCloseTo(48.8584, 4);
    expect(dm?.longitude).toBeCloseTo(2.29415, 5);
    const dms = parseIso6709("+485130.3+0021740.9/");
    expect(dms?.latitude).toBeCloseTo(48.8584, 4);
    expect(dms?.longitude).toBeCloseTo(2.2947, 4);
  });

  it("ignores a trailing CRS designator", () => {
    expect(parseIso6709("+48.8584+002.2945+035CRSWGS_84/")?.altitude).toBe(35);
  });

  it("rejects 0,0, out-of-range and malformed values", () => {
    expect(parseIso6709("+00.0000+000.0000/")).toBeUndefined();
    expect(parseIso6709("+91.0000+010.0000/")).toBeUndefined();
    expect(parseIso6709("+45.0000+181.0000/")).toBeUndefined();
    expect(parseIso6709("somewhere")).toBeUndefined();
    expect(parseIso6709("")).toBeUndefined();
    expect(parseIso6709(undefined)).toBeUndefined();
  });
});
