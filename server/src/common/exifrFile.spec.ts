import { afterAll, beforeAll, describe, expect, it } from "@jest/globals";
import { mkdtempSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import exifr from "exifr";
import sharp from "sharp";
import { attemptSync } from "./result.ts";
import { parseExifFile, readExifRotation, readExifThumbnail } from "./exifrFile.ts";

const EXAMPLES = path.join(process.cwd(), "exampleFolder");
const WITH_THUMBNAIL = path.join(EXAMPLES, "subFolder/grandchildFolder/1V7A4755.JPG");

/** How many descriptors this process holds open on a file. */
const openDescriptors = (filePath: string): number =>
  readdirSync("/proc/self/fd")
    .map((fd) => attemptSync(() => readlinkSync(`/proc/self/fd/${fd}`)))
    .filter((link) => link.ok && link.value === filePath).length;

/**
 * Descriptors still open a moment later. On an unknown format exifr starts the
 * close itself without waiting for it, so the first look can be too early.
 */
const leakedDescriptors = async (filePath: string): Promise<number> => {
  for (let tries = 0; tries < 50 && openDescriptors(filePath) > 0; tries++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return openDescriptors(filePath);
};

describe("exifr on files", () => {
  let dir: string;
  const files: Record<string, string> = {};

  beforeAll(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "photrix-exifr-"));
    const jpeg = await sharp({
      create: { width: 640, height: 480, channels: 3, background: "teal" },
    })
      .jpeg()
      .toBuffer();
    const contents: Record<string, Buffer> = {
      "no-exif": jpeg,
      truncated: jpeg.subarray(0, 400),
      "not-an-image": Buffer.alloc(5000, 65),
      "one-byte": Buffer.from([0xff]),
      empty: Buffer.alloc(0),
    };
    for (const [name, bytes] of Object.entries(contents)) {
      files[name] = path.join(dir, `${name}.jpg`);
      writeFileSync(files[name], bytes);
    }
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it.each(["no-exif", "truncated", "not-an-image", "one-byte", "empty"])(
    "closes the file after reading one that is %s",
    async (name) => {
      const file = files[name];
      // Whether each read fails is exifr's business; that it lets go is ours.
      await Promise.allSettled([
        readExifThumbnail(file),
        readExifRotation(file),
        parseExifFile(file, { xmp: true }),
      ]);
      expect(await leakedDescriptors(file)).toBe(0);
    },
  );

  it("reads what exifr reads, and closes the file", async () => {
    const thumbnail = await readExifThumbnail(WITH_THUMBNAIL);
    const expected = await exifr.thumbnail(WITH_THUMBNAIL);
    expect(thumbnail?.length).toBeGreaterThan(1000);
    expect(Buffer.from(thumbnail ?? []).equals(Buffer.from(expected ?? []))).toBe(true);

    expect(await exifr.rotation(WITH_THUMBNAIL)).toMatchObject({
      ...(await readExifRotation(WITH_THUMBNAIL)),
    });
    expect((await readExifRotation(WITH_THUMBNAIL))?.dimensionSwapped).toBe(true);

    const options = { xmp: true, iptc: true };
    expect(await parseExifFile(WITH_THUMBNAIL, options)).toEqual(
      await exifr.parse(WITH_THUMBNAIL, options),
    );
    expect(await leakedDescriptors(WITH_THUMBNAIL)).toBe(0);
  });

  it("rejects for a file that does not exist", async () => {
    await expect(parseExifFile(path.join(dir, "missing.jpg"), {})).rejects.toThrow("ENOENT");
  });
});
