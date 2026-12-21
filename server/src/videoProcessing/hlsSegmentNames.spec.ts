import { describe, expect, it } from "@jest/globals";
import path from "node:path";
import { getVariantSegmentPath } from "./hlsLayout.ts";
import { isVariantName, parseSegmentIndex, segmentFileName } from "./hlsSegmentNames.ts";

describe("HLS segment names", () => {
  it.each([0, 7, 42, 999, 1000, 12345])("round-trips segment %d", (index) => {
    expect(parseSegmentIndex(segmentFileName(index))).toBe(index);
  });

  it.each([
    "",
    "playlist.m3u8",
    "segment_.ts",
    "segment_000.ts.bak",
    "segment_000.ts\n",
    "segment_0.ts",
    "segment_0000.ts",
    "segment_99999999999999999999999.ts",
    "a/segment_000.ts",
    "../segment_000.ts",
    "..%2Fsegment_000.ts",
    "/segment_000.ts",
  ])("rejects %j", (name) => {
    expect(parseSegmentIndex(name)).toBeNull();
  });

  it("accepts only digits as a variant", () => {
    expect(isVariantName("720")).toBe(true);
    for (const name of ["", "720p", "-1", "7.2", " 720", "720/..", "../720"]) {
      expect(isVariantName(name)).toBe(false);
    }
  });
});

describe("getVariantSegmentPath", () => {
  const hlsDir = path.resolve("hls");

  it("places a segment directly inside its variant directory", () => {
    expect(getVariantSegmentPath(hlsDir, 720, "segment_000.ts")).toBe(
      path.join(hlsDir, "720p", "segment_000.ts"),
    );
  });

  it.each(["", ".", "..", "../segment_000.ts", "a/segment_000.ts", "/segment_000.ts"])(
    "throws on %j",
    (name) => {
      expect(() => getVariantSegmentPath(hlsDir, 720, name)).toThrow();
    },
  );
});
