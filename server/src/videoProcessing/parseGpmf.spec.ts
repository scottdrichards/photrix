import { describe, expect, it } from "@jest/globals";
import { parseGpmf, type GpmfScan } from "./parseGpmf.ts";
import { gps5Payload, ints, klv, nest, str } from "./gpmf.fixture.ts";

// Coordinates are landmarks only (the Golden Gate Bridge, the Sydney Opera House).
const fresh = (): GpmfScan => ({ payloads: 0, consumed: 0 });

describe("parseGpmf", () => {
  it("skips payloads without a fix and takes the first good GPS5 sample", () => {
    const buf = Buffer.concat([
      gps5Payload(0, 9999, 1, 1),
      gps5Payload(3, 650, 2, 2),
      gps5Payload(3, 150, 37.8199, -122.4783),
    ]);
    const scan = parseGpmf(buf, fresh());
    expect(scan.deviceName).toBe("HERO9 Black");
    expect(scan.fix?.latitude).toBeCloseTo(37.8199, 6);
    expect(scan.fix?.longitude).toBeCloseTo(-122.4783, 6);
    expect(scan.fix?.altitude).toBeCloseTo(67, 6);
    expect(scan.fix?.utc?.toISOString()).toBe("2024-07-04T19:34:56.500Z");
    expect(scan.fix?.secondsIntoRecording).toBe(2);
  });

  it("finds no fix when every payload lacks one", () => {
    const scan = parseGpmf(
      Buffer.concat([gps5Payload(0, 9999, 1, 1), gps5Payload(2, 9999, 1, 1)]),
      fresh(),
    );
    expect(scan.fix).toBeUndefined();
    expect(scan.payloads).toBe(2);
  });

  it("reads GPS9 per-sample fix, precision and time", () => {
    const sample = (lat: number, lon: number, dop: number, fix: number) => {
      const b = Buffer.alloc(32);
      [lat * 1e7, lon * 1e7, 25_000, 0, 0, 8951, 70_496_000].forEach((v, i) =>
        b.writeInt32BE(Math.round(v), i * 4),
      );
      b.writeUInt16BE(dop, 28);
      b.writeUInt16BE(fix, 30);
      return b;
    };
    const buf = nest(
      "DEVC",
      str("DVNM", "HERO11 Black"),
      nest(
        "STRM",
        ints("SCAL", "l", [10_000_000, 10_000_000, 1000, 1000, 100, 1, 1000, 100, 1], 1),
        str("TYPE", "lllllllSS"),
        klv(
          "GPS9",
          "?",
          32,
          2,
          Buffer.concat([sample(0, 0, 9999, 0), sample(-33.8568, 151.2153, 120, 3)]),
        ),
      ),
    );
    const scan = parseGpmf(buf, fresh());
    expect(scan.deviceName).toBe("HERO11 Black");
    expect(scan.fix?.latitude).toBeCloseTo(-33.8568, 6);
    expect(scan.fix?.longitude).toBeCloseTo(151.2153, 6);
    expect(scan.fix?.altitude).toBeCloseTo(25, 6);
    // 8951 days after 2000-01-01 is 2024-07-04; 70496 s is 19:34:56.
    expect(scan.fix?.utc?.toISOString()).toBe("2024-07-04T19:34:56.000Z");
  });

  it("resumes across a payload split between reads", () => {
    const whole = Buffer.concat([
      gps5Payload(0, 9999, 1, 1),
      gps5Payload(3, 150, 37.8199, -122.4783),
    ]);
    const scan = fresh();
    parseGpmf(whole.subarray(0, whole.length - 10), scan);
    expect(scan.payloads).toBe(1);
    expect(scan.fix).toBeUndefined();
    parseGpmf(whole, scan);
    expect(scan.payloads).toBe(2);
    expect(scan.fix?.latitude).toBeCloseTo(37.8199, 6);
  });
});
