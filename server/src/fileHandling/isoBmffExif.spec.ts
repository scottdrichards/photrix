import { describe, expect, it } from "@jest/globals";
import { mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getExifMetadataFromFile } from "./fileUtils.ts";
import { readIsoBmffExifTiffs, wrapAsSubIfd } from "./isoBmffExif.ts";

// Every value below is invented: a made-up maker and model, a fixed date and
// a landmark position (the Eiffel Tower). No real camera's output is used.
const MAKE = "Fabricam";
const MODEL = "Fabricam Mirrorless 7";
const DATE = "2001:02:03 04:05:06";

type Entry = { tag: number; type: 2 | 3 | 4 | 5; value: string | number | number[] };

/**
 * A little-endian TIFF stream with one IFD. ASCII (2) and RATIONAL (5, as
 * [num, den] pairs) values go in a data area after the IFD; SHORT (3) and LONG
 * (4) are inline. `subIfds` chains further IFDs by pointer tag (0x8769 Exif,
 * 0x8825 GPS) the way a normal EXIF block does.
 */
const buildTiff = (entries: Entry[], subIfds: { tag: number; entries: Entry[] }[] = []): Buffer => {
  const buf = Buffer.alloc(4096);
  buf.write("II", 0, "latin1");
  buf.writeUInt16LE(42, 2);
  buf.writeUInt32LE(8, 4);
  let free = 8;
  const writeIfd = (list: Entry[], pointers: { tag: number; entries: Entry[] }[]) => {
    const at = free;
    const all = [...list, ...pointers.map((p) => ({ tag: p.tag, type: 4 as const, value: 0 }))].sort(
      (a, b) => a.tag - b.tag,
    );
    free = at + 2 + all.length * 12 + 4;
    buf.writeUInt16LE(all.length, at);
    const pointerSlots: { slot: number; entries: Entry[] }[] = [];
    all.forEach((entry, i) => {
      const e = at + 2 + i * 12;
      buf.writeUInt16LE(entry.tag, e);
      buf.writeUInt16LE(entry.type, e + 2);
      const pointer = pointers.find((p) => p.tag === entry.tag);
      if (pointer) {
        buf.writeUInt32LE(1, e + 4);
        pointerSlots.push({ slot: e + 8, entries: pointer.entries });
      } else if (entry.type === 2) {
        const text = `${entry.value as string}\0`;
        buf.writeUInt32LE(text.length, e + 4);
        if (text.length <= 4) buf.write(text, e + 8, "latin1");
        else {
          buf.writeUInt32LE(free, e + 8);
          buf.write(text, free, "latin1");
          free += text.length + (text.length % 2);
        }
      } else if (entry.type === 5) {
        const pairs = entry.value as number[];
        buf.writeUInt32LE(pairs.length / 2, e + 4);
        buf.writeUInt32LE(free, e + 8);
        pairs.forEach((n, j) => buf.writeUInt32LE(n, free + j * 4));
        free += pairs.length * 4;
      } else {
        buf.writeUInt32LE(1, e + 4);
        if (entry.type === 3) buf.writeUInt16LE(entry.value as number, e + 8);
        else buf.writeUInt32LE(entry.value as number, e + 8);
      }
    });
    for (const { slot, entries: subEntries } of pointerSlots) {
      buf.writeUInt32LE(free, slot);
      writeIfd(subEntries, []);
    }
    return at;
  };
  writeIfd(entries, subIfds);
  return buf.subarray(0, free);
};

const ifd0Entries: Entry[] = [
  { tag: 0x010f, type: 2, value: MAKE },
  { tag: 0x0110, type: 2, value: MODEL },
  { tag: 0x0112, type: 3, value: 8 },
  { tag: 0x0131, type: 2, value: "Fabricam Firmware 1.0" },
];
const exifEntries: Entry[] = [
  { tag: 0x829a, type: 5, value: [1, 250] },
  { tag: 0x829d, type: 5, value: [28, 10] },
  { tag: 0x8827, type: 3, value: 400 },
  { tag: 0x9003, type: 2, value: DATE },
  { tag: 0x9011, type: 2, value: "+01:00" },
  { tag: 0xa002, type: 4, value: 6000 },
  { tag: 0xa003, type: 4, value: 4000 },
  { tag: 0xa434, type: 2, value: "Fabricam 24-70mm F2.8" },
];
const gpsEntries: Entry[] = [
  { tag: 0x0001, type: 2, value: "N" },
  { tag: 0x0002, type: 5, value: [48, 1, 51, 1, 2988, 100] },
  { tag: 0x0003, type: 2, value: "E" },
  { tag: 0x0004, type: 5, value: [2, 1, 17, 1, 4020, 100] },
  { tag: 0x0006, type: 5, value: [35, 1] },
];

const box = (type: string, ...payload: Buffer[]): Buffer => {
  const body = Buffer.concat(payload);
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + body.length, 0);
  header.write(type, 4, "latin1");
  return Buffer.concat([header, body]);
};
const fullBox = (type: string, version: number, ...payload: Buffer[]) =>
  box(type, Buffer.from([version, 0, 0, 0]), ...payload);
const u16 = (n: number) => Buffer.from([n >> 8, n & 0xff]);
const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};

/**
 * A camera-style HEIF: `ftyp` brands heix/mif1/miaf and no `heic` (which is
 * what makes exifr refuse it), a `meta` whose `iinf` names item 2 as `Exif`
 * and whose `iloc` (version 1, construction method 0) points into `mdat`.
 */
const buildCameraHeif = (): Buffer => {
  const exifItem = Buffer.concat([
    u32(6),
    Buffer.from("Exif\0\0", "latin1"),
    buildTiff(ifd0Entries, [
      { tag: 0x8769, entries: exifEntries },
      { tag: 0x8825, entries: gpsEntries },
    ]),
  ]);
  const ftyp = box("ftyp", Buffer.from("heix", "latin1"), u32(0), Buffer.from("mif1heixmiaf", "latin1"));
  const infe = (id: number, type: string) =>
    fullBox("infe", 2, u16(id), u16(0), Buffer.from(type, "latin1"), Buffer.from("\0", "latin1"));
  const iinf = fullBox("iinf", 0, u16(2), infe(1, "hvc1"), infe(2, "Exif"));
  const iloc = (exifOffset: number) =>
    fullBox(
      "iloc",
      1,
      Buffer.from([0x44, 0x00]), // offset_size 4, length_size 4, base_offset_size 0, index_size 0
      u16(2),
      // item 1: one empty extent (the image data is irrelevant here)
      u16(1), u16(0), u16(0), u16(1), u32(0), u32(0),
      // item 2: the Exif item
      u16(2), u16(0), u16(0), u16(1), u32(exifOffset), u32(exifItem.length),
    );
  const meta = (exifOffset: number) =>
    fullBox("meta", 0, fullBox("hdlr", 0, u32(0), Buffer.from("pict", "latin1"), Buffer.alloc(13)), iinf, iloc(exifOffset));
  const exifOffset = ftyp.length + meta(0).length + 8;
  return Buffer.concat([ftyp, meta(exifOffset), box("mdat", exifItem)]);
};

/**
 * A Canon-CR3-style file: `ftyp` brand `crx `, and in `moov/uuid(85c0b687…)`
 * the three TIFF streams CMT1 (IFD0), CMT2 (Exif tags as IFD0) and CMT4 (GPS
 * tags as IFD0).
 */
const buildCr3 = (): Buffer => {
  const uuid = Buffer.from("85c0b687820f11e08111f4ce462b6a48", "hex");
  const canon = box(
    "uuid",
    uuid,
    box("CNCV", Buffer.from("CanonCR3_001/00.10.00/00.00.00", "latin1")),
    box("CMT1", buildTiff(ifd0Entries)),
    box("CMT2", buildTiff(exifEntries)),
    box("CMT3", Buffer.from("II*\0\x08\0\0\0\0\0\0\0\0\0", "latin1")),
    box("CMT4", buildTiff(gpsEntries)),
  );
  return Buffer.concat([
    box("ftyp", Buffer.from("crx ", "latin1"), u32(1), Buffer.from("crx isom", "latin1")),
    box("moov", canon),
    box("mdat", Buffer.alloc(64)),
  ]);
};

const withFile = async (name: string, contents: Buffer, fn: (file: string) => Promise<void>) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "isobmff-exif-test-"));
  try {
    const file = path.join(dir, name);
    writeFileSync(file, contents);
    await fn(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const expectFabricatedMetadata = (result: Awaited<ReturnType<typeof getExifMetadataFromFile>>) => {
  expect(result.cameraMake).toBe(MAKE);
  expect(result.cameraModel).toBe(MODEL);
  expect(result.dateTaken).toBeInstanceOf(Date);
  expect((result.dateTaken as Date).getFullYear()).toBe(2001);
  expect(result.iso).toBe(400);
  expect(result.exposureTime).toBeCloseTo(1 / 250);
  expect(result.orientation).toBe(8);
  // Orientation 8 is a quarter turn, so the stored size is portrait.
  expect(result.dimensionWidth).toBe(4000);
  expect(result.dimensionHeight).toBe(6000);
  expect(result.locationLatitude).toBeCloseTo(48.8583, 3);
  expect(result.locationLongitude).toBeCloseTo(2.2945, 3);
  // The capture fields the fuller metadata read added reach these formats too.
  expect(result.aperture).toBeCloseTo(2.8);
  expect(result.lens).toBe("Fabricam 24-70mm F2.8");
  expect(result.dateTakenOffset).toBe(60);
  expect(result.locationAltitude).toBeCloseTo(35);
  expect(result.software).toBe("Fabricam Firmware 1.0");
};

describe("getExifMetadataFromFile on ISO-BMFF camera files exifr rejects", () => {
  it("reads a camera HEIF (.HIF) whose ftyp has no heic brand", async () => {
    await withFile("IMG_0001.HIF", buildCameraHeif(), async (file) => {
      expectFabricatedMetadata(await getExifMetadataFromFile(file));
    });
  });

  it("reads a Canon .CR3 from its CMT1/CMT2/CMT4 boxes", async () => {
    await withFile("IMG_0001.CR3", buildCr3(), async (file) => {
      expectFabricatedMetadata(await getExifMetadataFromFile(file));
    });
  });
});

describe("readIsoBmffExifTiffs", () => {
  it("returns nothing for a file that is not ISO-BMFF", async () => {
    await withFile("notes.HIF", Buffer.from("plain text, not a box"), async (file) => {
      expect(await readIsoBmffExifTiffs(file)).toEqual([]);
    });
  });

  it("returns nothing for a HEIF without an Exif item", async () => {
    const ftyp = box("ftyp", Buffer.from("mif1", "latin1"), u32(0), Buffer.from("mif1", "latin1"));
    await withFile("IMG_0002.HIF", Buffer.concat([ftyp, box("mdat", Buffer.alloc(16))]), async (file) => {
      expect(await readIsoBmffExifTiffs(file)).toEqual([]);
    });
  });
});

describe("wrapAsSubIfd", () => {
  it("points a new IFD0 at the stream's original first IFD", () => {
    const tiff = buildTiff(exifEntries);
    const wrapped = wrapAsSubIfd(tiff, 0x8769)!;
    expect(wrapped.subarray(8, tiff.length).equals(tiff.subarray(8))).toBe(true);
    const ifd0 = wrapped.readUInt32LE(4);
    expect(wrapped.readUInt16LE(ifd0)).toBe(1);
    expect(wrapped.readUInt16LE(ifd0 + 2)).toBe(0x8769);
    expect(wrapped.readUInt32LE(ifd0 + 10)).toBe(8);
  });

  it("rejects a buffer that is not TIFF", () => {
    expect(wrapAsSubIfd(Buffer.from("not a tiff"), 0x8769)).toBeNull();
  });
});
