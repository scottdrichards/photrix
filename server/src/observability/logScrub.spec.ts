import { describe, expect, it } from "@jest/globals";
import { Writable } from "node:stream";
import pino from "pino";
import { createLogScrubber, scrubbingPinoOptions } from "./logScrub.ts";
import { pathToken } from "./privacy.ts";

const ROOT = "/srv/library";
const CACHE = "/srv/cache";

const makeLogger = () => {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, done) {
      lines.push(String(chunk));
      done();
    },
  });
  const scrubber = createLogScrubber(() => [ROOT, CACHE]);
  return { log: pino({ level: "debug", ...scrubbingPinoOptions(scrubber) }, stream), lines, scrubber };
};

describe("createLogScrubber", () => {
  const { scrubber } = makeLogger();

  it("replaces a library path in free text, keeping the rest of the sentence", () => {
    const out = scrubber.text("ENOENT: no such file or directory, open '/srv/library/2021/My Trip/a b.jpg'");
    expect(out).toBe(`ENOENT: no such file or directory, open '${pathToken("/srv/library/2021/My Trip/a b.jpg")}'`);
  });

  it("stops at ': ' so subprocess errors stay readable", () => {
    const out = scrubber.text("/srv/library/clip one.mov: Invalid data found when processing input");
    expect(out).toBe(`${pathToken("/srv/library/clip one.mov")}: Invalid data found when processing input`);
    expect(out).not.toContain("clip");
  });

  it("covers the cache directory and leaves similarly named siblings alone", () => {
    expect(scrubber.text("wrote /srv/cache/ab/cd.jpg")).not.toContain("cd.jpg");
    expect(scrubber.text("see /srv/library2/x.jpg")).toBe("see /srv/library2/x.jpg");
  });

  it("tokenizes path keys, drops search text, and keeps other fields", () => {
    expect(
      scrubber.fields({ path: "2021/Trip/a.jpg", subPath: "/b.jpg", q: "beach", count: 3, nested: { folder: "/x/" } }),
    ).toEqual({
      path: pathToken("2021/Trip/a.jpg"),
      subPath: pathToken("/b.jpg"),
      count: 3,
      nested: { folder: pathToken("/x/") },
    });
  });
});

describe("scrubbing logger", () => {
  it("scrubs err message, stack, cause and fs fields", () => {
    const { log, lines } = makeLogger();
    const cause = new Error("cannot open /srv/library/2021/Trip/IMG_1.heic");
    const err = Object.assign(new Error("decode failed for /srv/library/2021/Trip/IMG_1.heic", { cause }), {
      path: "/srv/library/2021/Trip/IMG_1.heic",
      code: "EIO",
    });
    log.warn({ err, path: "2021/Trip/IMG_1.heic" }, "Failed on 2021/Trip/IMG_1.heic");
    const line = lines[0];
    expect(line).not.toContain("Trip");
    expect(line).not.toContain("IMG_1");
    expect(line).toContain("EIO");
    expect(line).toContain("decode failed for");
    expect(JSON.parse(line).msg).toBe(`Failed on ${pathToken("2021/Trip/IMG_1.heic")}`);
  });

  it("scrubs subprocess stderr and template messages", () => {
    const { log, lines } = makeLogger();
    log.warn({ line: "Error opening /srv/library/Holiday/x.mov: moov atom not found" }, "ffmpeg stderr");
    log.info("Move detected: /srv/library/a/old.jpg");
    for (const line of lines) {
      expect(line).not.toContain("Holiday");
      expect(line).not.toContain("old.jpg");
    }
    expect(lines[0]).toContain("moov atom not found");
  });

  it("logs a bare error given as the first argument", () => {
    const { log, lines } = makeLogger();
    log.error(new Error("boom at /srv/library/q/r.jpg"), "handler failed");
    expect(lines[0]).toContain("boom at");
    expect(lines[0]).not.toContain("r.jpg");
  });
});
