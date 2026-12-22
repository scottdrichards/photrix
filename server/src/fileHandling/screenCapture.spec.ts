import { describe, it, expect } from "@jest/globals";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { getExifMetadataFromFile } from "./fileUtils.ts";
import { classifyScreenCapture, type ScreenCaptureInput } from "./screenCapture.ts";

// "UNICODE\0" / "ASCII\0\0\0" + text: the raw EXIF UserComment layout.
const userCommentBytes = (charset: string, text: string): Uint8Array =>
  Uint8Array.from([
    ...Buffer.from(charset.padEnd(8, "\0"), "latin1"),
    ...Buffer.from(text, charset === "UNICODE" ? "utf16le" : "latin1"),
  ]);

describe("classifyScreenCapture", () => {
  const positives: Array<[string, ScreenCaptureInput]> = [
    ["Android screenshot name", { fileName: "Screenshot_20260412-081530_Maps.jpg", mimeType: "image/jpeg" }],
    ["Android screen recording name", { fileName: "Screen_Recording_20260412-081530_Chrome.mp4", mimeType: "video/mp4" }],
    ["macOS screen recording name", { fileName: "Screen Recording 2026-04-12 at 08.15.30.mov", mimeType: "video/quicktime" }],
    ["older macOS screenshot name", { fileName: "Screen Shot 2019-03-02 at 10.11.12.png", mimeType: "image/png" }],
    ["Windows screenshot name", { fileName: "Screenshot (14).png", mimeType: "image/png" }],
    [
      "iOS PNG with ImageDescription marker",
      {
        fileName: "20260518_213138123_iOS.png",
        mimeType: "image/png",
        rawExif: { ImageDescription: "Screenshot" },
      },
    ],
    [
      "iOS PNG with only a decoded UserComment marker",
      {
        fileName: "20261118_224642000_iOS.png",
        mimeType: "image/png",
        rawExif: { UserComment: "Screenshot" },
      },
    ],
    [
      "UserComment as raw bytes with an ASCII charset prefix",
      {
        fileName: "IMG_0001.PNG",
        mimeType: "image/png",
        rawExif: { UserComment: userCommentBytes("ASCII", "Screenshot") },
      },
    ],
    [
      "UserComment as raw bytes with a UNICODE charset prefix",
      {
        fileName: "IMG_0002.PNG",
        mimeType: "image/png",
        rawExif: { UserComment: userCommentBytes("UNICODE", " screenshot ") },
      },
    ],
    ["iOS whole-second JPEG with no camera make", { fileName: "20261201_145135000_iOS.jpg", mimeType: "image/jpeg" }],
    ["iOS whole-second PNG, blank make", { fileName: "20261119_160341000_iOS.png", mimeType: "image/png", cameraMake: " " }],
  ];

  const negatives: Array<[string, ScreenCaptureInput]> = [
    ["shared photo with real milliseconds, no make", { fileName: "20261101_212551221_iOS.jpg", mimeType: "image/jpeg" }],
    [
      "iPhone HEIC with an Apple make",
      { fileName: "20261101_212551000_iOS.heic", mimeType: "image/heic", cameraMake: "Apple" },
    ],
    [
      "iOS whole-second JPEG that does have a camera make",
      { fileName: "20261101_212551000_iOS.jpg", mimeType: "image/jpeg", cameraMake: "Apple" },
    ],
    ["portrait-studio JPEG with no make", { fileName: "Portrait_Grade3_Fall.jpg", mimeType: "image/jpeg" }],
    ["frame grab PNG with no make", { fileName: "frame_000123.png", mimeType: "image/png" }],
    [
      "caption that only mentions a screenshot",
      {
        fileName: "IMG_4411.JPG",
        mimeType: "image/jpeg",
        cameraMake: "Canon",
        rawExif: { ImageDescription: "Screenshot of the scoreboard" },
      },
    ],
    ["word inside a longer name", { fileName: "my-screenshots-folder-cover.jpg", mimeType: "image/jpeg" }],
  ];

  it.each(positives)("flags %s", (_label, input) => {
    expect(classifyScreenCapture(input)).toBe(true);
  });

  it.each(negatives)("does not flag %s", (_label, input) => {
    expect(classifyScreenCapture(input)).toBe(false);
  });
});

describe("getExifMetadataFromFile screen-capture flag", () => {
  const dir = () => mkdtempSync(path.join(os.tmpdir(), "screen-capture-test-"));
  const solid = () =>
    sharp({ create: { width: 16, height: 16, channels: 3, background: { r: 40, g: 90, b: 160 } } });

  it("flags a PNG whose ImageDescription is the iOS marker", async () => {
    const file = path.join(dir(), "IMG_0007.png");
    await solid()
      .withExif({ IFD0: { ImageDescription: "Screenshot" } })
      .png()
      .toFile(file);
    expect((await getExifMetadataFromFile(file)).isScreenCapture).toBe(true);
  });

  it("leaves an ordinary camera JPEG unflagged", async () => {
    const file = path.join(dir(), "IMG_0008.jpg");
    await solid()
      .withExif({ IFD0: { Make: "Fabricam", Model: "Test One" } })
      .jpeg()
      .toFile(file);
    const metadata = await getExifMetadataFromFile(file);
    expect(metadata.cameraMake).toBe("Fabricam");
    expect(metadata.isScreenCapture).toBe(false);
  });
});
