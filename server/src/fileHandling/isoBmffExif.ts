import { open, type FileHandle } from "node:fs/promises";

/**
 * EXIF readers for the two ISO-BMFF image containers exifr cannot open itself.
 *
 * - **HEIF from cameras** (Canon `.HIF`): exifr only accepts a HEIF whose `ftyp`
 *   lists the `heic` brand. Canon writes `heix`/`mif1`/`miaf` and no `heic`, so
 *   exifr throws "Unknown file format". The EXIF is an ordinary `Exif` item; we
 *   locate it through `iinf` + `iloc` and hand exifr the TIFF stream inside it.
 * - **Canon CR3**: the metadata sits in `moov/uuid(85c0b687…)` as separate TIFF
 *   streams: `CMT1` holds IFD0, `CMT2` the Exif IFD and `CMT4` the GPS IFD, each
 *   as the first IFD of its own stream. `wrapAsSubIfd` gives the last two a tiny
 *   IFD0 that points at them, so exifr parses each with the right tag dictionary.
 *
 * Only box headers and the metadata boxes are read, never the image data.
 */

/** A metadata box bigger than this is not trusted (they are kilobytes in practice). */
const MAX_METADATA_BOX_BYTES = 8 * 1024 * 1024;

const CANON_CR3_UUID = "85c0b687820f11e08111f4ce462b6a48";

const TIFF_TAG_EXIF_IFD = 0x8769;
const TIFF_TAG_GPS_IFD = 0x8825;

type Box = { type: string; start: number; headerSize: number; size: number };

/** Box at `offset` within `buf`, or null if the header is truncated or invalid. */
const boxAt = (buf: Buffer, offset: number, end = buf.length): Box | null => {
  if (offset + 8 > end) return null;
  let size = buf.readUInt32BE(offset);
  const type = buf.toString("latin1", offset + 4, offset + 8);
  let headerSize = 8;
  if (size === 1) {
    if (offset + 16 > end) return null;
    size = Number(buf.readBigUInt64BE(offset + 8));
    headerSize = 16;
  } else if (size === 0) {
    size = end - offset;
  }
  if (size < headerSize || offset + size > end) return null;
  return { type, start: offset, headerSize, size };
};

const childBoxes = (buf: Buffer, start: number, end: number): Box[] => {
  const boxes: Box[] = [];
  let offset = start;
  while (offset < end) {
    const box = boxAt(buf, offset, end);
    if (!box) break;
    boxes.push(box);
    offset += box.size;
  }
  return boxes;
};

const readExact = async (fh: FileHandle, position: number, length: number) => {
  const buf = Buffer.alloc(length);
  const { bytesRead } = await fh.read(buf, 0, length, position);
  return bytesRead === length ? buf : null;
};

/** Reads the top-level box of `type` whole, walking headers only until it is found. */
const readTopLevelBox = async (
  fh: FileHandle,
  fileSize: number,
  type: string,
): Promise<Buffer | null> => {
  let offset = 0;
  while (offset + 8 <= fileSize) {
    const header = await readExact(fh, offset, Math.min(16, fileSize - offset));
    if (!header) return null;
    let size = header.readUInt32BE(0);
    const boxType = header.toString("latin1", 4, 8);
    if (size === 1) {
      if (header.length < 16) return null;
      size = Number(header.readBigUInt64BE(8));
    } else if (size === 0) {
      size = fileSize - offset;
    }
    if (size < 8 || offset + size > fileSize) return null;
    if (boxType === type) {
      return size <= MAX_METADATA_BOX_BYTES ? readExact(fh, offset, size) : null;
    }
    offset += size;
  }
  return null;
};

const readUInt = (buf: Buffer, offset: number, bytes: number): number => {
  switch (bytes) {
    case 0:
      return 0;
    case 2:
      return buf.readUInt16BE(offset);
    case 4:
      return buf.readUInt32BE(offset);
    case 8:
      return Number(buf.readBigUInt64BE(offset));
    default:
      throw new Error(`Unsupported iloc field size ${bytes}`);
  }
};

/** Item ID of the first `infe` entry whose item_type is `Exif`. */
const findExifItemId = (meta: Buffer, iinf: Box): number | null => {
  const body = iinf.start + iinf.headerSize;
  const version = meta.readUInt8(body);
  const entriesStart = body + 4 + (version === 0 ? 2 : 4);
  for (const infe of childBoxes(meta, entriesStart, iinf.start + iinf.size)) {
    if (infe.type !== "infe") continue;
    const p = infe.start + infe.headerSize;
    const infeVersion = meta.readUInt8(p);
    if (infeVersion < 2) continue;
    const idBytes = infeVersion === 2 ? 2 : 4;
    const itemId = readUInt(meta, p + 4, idBytes);
    const itemType = meta.toString("latin1", p + 4 + idBytes + 2, p + 4 + idBytes + 6);
    if (itemType === "Exif") return itemId;
  }
  return null;
};

type ItemLocation = {
  constructionMethod: number;
  extents: { offset: number; length: number }[];
};

const findItemLocation = (meta: Buffer, iloc: Box, itemId: number): ItemLocation | null => {
  let p = iloc.start + iloc.headerSize;
  const version = meta.readUInt8(p);
  p += 4;
  const sizes = meta.readUInt16BE(p);
  p += 2;
  const offsetSize = (sizes >> 12) & 0xf;
  const lengthSize = (sizes >> 8) & 0xf;
  const baseOffsetSize = (sizes >> 4) & 0xf;
  const indexSize = version === 1 || version === 2 ? sizes & 0xf : 0;
  const itemCount = version < 2 ? meta.readUInt16BE(p) : meta.readUInt32BE(p);
  p += version < 2 ? 2 : 4;
  for (let i = 0; i < itemCount; i++) {
    const id = version < 2 ? meta.readUInt16BE(p) : meta.readUInt32BE(p);
    p += version < 2 ? 2 : 4;
    let constructionMethod = 0;
    if (version === 1 || version === 2) {
      constructionMethod = meta.readUInt16BE(p) & 0xf;
      p += 2;
    }
    p += 2; // data_reference_index
    const baseOffset = readUInt(meta, p, baseOffsetSize);
    p += baseOffsetSize;
    const extentCount = meta.readUInt16BE(p);
    p += 2;
    const extents: ItemLocation["extents"] = [];
    for (let e = 0; e < extentCount; e++) {
      p += indexSize;
      const offset = readUInt(meta, p, offsetSize);
      p += offsetSize;
      const length = readUInt(meta, p, lengthSize);
      p += lengthSize;
      extents.push({ offset: baseOffset + offset, length });
    }
    if (id === itemId) return { constructionMethod, extents };
  }
  return null;
};

/**
 * The TIFF stream of a HEIF's `Exif` item. The item starts with a 4-byte offset
 * to the TIFF header (usually past an `Exif\0\0` prefix).
 */
const readHeifExifTiff = async (fh: FileHandle, fileSize: number): Promise<Buffer | null> => {
  const meta = await readTopLevelBox(fh, fileSize, "meta");
  if (!meta) return null;
  // `meta` is a full box: 4 bytes of version/flags precede its children.
  const metaHeader = boxAt(meta, 0);
  if (!metaHeader) return null;
  const children = childBoxes(meta, metaHeader.headerSize + 4, meta.length);
  const iinf = children.find((b) => b.type === "iinf");
  const iloc = children.find((b) => b.type === "iloc");
  if (!iinf || !iloc) return null;
  const exifId = findExifItemId(meta, iinf);
  if (exifId === null) return null;
  const location = findItemLocation(meta, iloc, exifId);
  if (!location || !location.extents.length) return null;

  const total = location.extents.reduce((sum, e) => sum + e.length, 0);
  if (total <= 4 || total > MAX_METADATA_BOX_BYTES) return null;
  const parts: Buffer[] = [];
  for (const extent of location.extents) {
    if (location.constructionMethod === 0) {
      const part = await readExact(fh, extent.offset, extent.length);
      if (!part) return null;
      parts.push(part);
    } else if (location.constructionMethod === 1) {
      const idat = children.find((b) => b.type === "idat");
      if (!idat) return null;
      const from = idat.start + idat.headerSize + extent.offset;
      if (from + extent.length > idat.start + idat.size) return null;
      parts.push(meta.subarray(from, from + extent.length));
    } else {
      return null;
    }
  }
  const item = Buffer.concat(parts);
  const tiffStart = 4 + item.readUInt32BE(0);
  return tiffStart < item.length ? item.subarray(tiffStart) : null;
};

const isTiff = (buf: Buffer) => {
  const order = buf.toString("latin1", 0, 2);
  return buf.length >= 8 && (order === "II" || order === "MM");
};

/**
 * Returns `tiff` with a new one-entry IFD0 appended whose only tag (`pointerTag`,
 * the Exif or GPS IFD pointer) points at the stream's original first IFD. Every
 * offset in a TIFF stream is relative to its start, so appending leaves them valid.
 */
export const wrapAsSubIfd = (tiff: Buffer, pointerTag: number): Buffer | null => {
  if (!isTiff(tiff)) return null;
  const le = tiff.toString("latin1", 0, 2) === "II";
  const originalIfd = le ? tiff.readUInt32LE(4) : tiff.readUInt32BE(4);
  const pad = tiff.length % 2;
  const newIfdOffset = tiff.length + pad;
  const ifd = Buffer.alloc(2 + 12 + 4);
  const u16 = (v: number, o: number) => (le ? ifd.writeUInt16LE(v, o) : ifd.writeUInt16BE(v, o));
  const u32 = (v: number, o: number) => (le ? ifd.writeUInt32LE(v, o) : ifd.writeUInt32BE(v, o));
  u16(1, 0); // entry count
  u16(pointerTag, 2);
  u16(4, 4); // type LONG
  u32(1, 6); // count
  u32(originalIfd, 10);
  u32(0, 14); // no next IFD
  const out = Buffer.concat([tiff, Buffer.alloc(pad), ifd]);
  if (le) out.writeUInt32LE(newIfdOffset, 4);
  else out.writeUInt32BE(newIfdOffset, 4);
  return out;
};

/** CR3's CMT1 (IFD0), CMT2 (Exif) and CMT4 (GPS) streams, Exif/GPS already wrapped. */
const readCr3ExifTiffs = async (fh: FileHandle, fileSize: number): Promise<Buffer[]> => {
  const moov = await readTopLevelBox(fh, fileSize, "moov");
  if (!moov) return [];
  const moovHeader = boxAt(moov, 0);
  if (!moovHeader) return [];
  const canon = childBoxes(moov, moovHeader.headerSize, moov.length).find(
    (b) =>
      b.type === "uuid" &&
      moov.toString("hex", b.start + b.headerSize, b.start + b.headerSize + 16) === CANON_CR3_UUID,
  );
  if (!canon) return [];
  const tiffs: Buffer[] = [];
  for (const box of childBoxes(moov, canon.start + canon.headerSize + 16, canon.start + canon.size)) {
    const data = moov.subarray(box.start + box.headerSize, box.start + box.size);
    if (!isTiff(data)) continue;
    if (box.type === "CMT1") tiffs.push(data);
    const wrapped =
      box.type === "CMT2"
        ? wrapAsSubIfd(data, TIFF_TAG_EXIF_IFD)
        : box.type === "CMT4"
          ? wrapAsSubIfd(data, TIFF_TAG_GPS_IFD)
          : null;
    if (wrapped) tiffs.push(wrapped);
  }
  return tiffs;
};

/**
 * TIFF streams holding the EXIF of an ISO-BMFF image exifr can't open (camera
 * HEIF, Canon CR3), for exifr to parse one by one and merge. Empty when the file
 * is not one of those or carries no EXIF.
 */
export const readIsoBmffExifTiffs = async (fullPath: string): Promise<Buffer[]> => {
  const fh = await open(fullPath, "r");
  try {
    const { size } = await fh.stat();
    const head = size >= 12 ? await readExact(fh, 0, 12) : null;
    if (!head || head.toString("latin1", 4, 8) !== "ftyp") return [];
    const majorBrand = head.toString("latin1", 8, 12);
    if (majorBrand === "crx ") return await readCr3ExifTiffs(fh, size);
    const tiff = await readHeifExifTiff(fh, size);
    return tiff ? [tiff] : [];
  } finally {
    await fh.close();
  }
};
