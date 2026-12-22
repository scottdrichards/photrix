import exifr from "exifr";
import { open, readdir } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import type { ExifMetadata } from "./exifMetadata.type.ts";
import {
  getVideoCaptureMetadata,
  getVideoMetadata,
} from "../videoProcessing/getVideoMetadata.ts";
import { dateFromFileName } from "./dateFromFileName.ts";
import { mimeTypeForFilename } from "./mimeTypes.ts";
import { classifyScreenCapture } from "./screenCapture.ts";
import { parseExifFile } from "../common/exifrFile.ts";
import { readIsoBmffExifTiffs } from "./isoBmffExif.ts";
import { attempt } from "../common/result.ts";
import {
  mapRawExifToMetadata,
  normalizeDimensions,
  toFiniteNumber,
} from "./exifFieldMapping.ts";
import {
  findEmbeddedMotionPhotoLength,
  findSiblingLivePhotoVideo,
} from "./motionPhotos.ts";

export const getFastMediaDimensions = async (
  fullPath: string,
): Promise<Pick<ExifMetadata, "dimensionWidth" | "dimensionHeight">> => {
  const mimeType = mimeTypeForFilename(fullPath);
  if (!mimeType) {
    return {};
  }

  if (mimeType.startsWith("image/")) {
    const { width, height } = await getNormalizedDecodedDimensions(fullPath);
    return {
      ...(width !== undefined ? { dimensionWidth: width } : {}),
      ...(height !== undefined ? { dimensionHeight: height } : {}),
    };
  }

  if (mimeType.startsWith("video/")) {
    const metadata = await getVideoMetadata(fullPath);
    return {
      ...(metadata.dimensionWidth !== undefined
        ? { dimensionWidth: metadata.dimensionWidth }
        : {}),
      ...(metadata.dimensionHeight !== undefined
        ? { dimensionHeight: metadata.dimensionHeight }
        : {}),
    };
  }

  return {};
};

const getNormalizedDecodedDimensions = async (fullPath: string) => {
  try {
    const imageMetadata = await sharp(fullPath).metadata();
    const width = toFiniteNumber(imageMetadata.width);
    const height = toFiniteNumber(imageMetadata.height);
    return normalizeDimensions(width, height, imageMetadata.orientation);
  } catch {
    return { width: undefined, height: undefined };
  }
};

// exifr reads the first 64 KB of a file and parses tags from that chunk. In a
// TIFF-based raw (Canon .CR2) IFD0 points at an XMP packet (tag 0x02BC) that can
// sit past it; with `xmp: true` exifr then gives up on the whole file and
// returns only `{ errors: [...] }` (no date, camera or size). Retrying with a
// bigger first chunk reads the packet. Only files that hit this pay the extra read.
const RETRY_FIRST_CHUNK_BYTES = 1024 * 1024;

const isChunkOverrun = (rawData: unknown): boolean => {
  if (!rawData || typeof rawData !== "object") return false;
  const { errors, ...fields } = rawData as { errors?: unknown };
  return (
    Array.isArray(errors) &&
    Object.keys(fields).length === 0 &&
    errors.some((error) => String(error).includes("outside of chunk"))
  );
};

const EXIFR_OPTIONS = {
  translateValues: false,
  xmp: true,
  // Some tools (older Windows Photo Gallery/Picasa-style taggers, some
  // IPTC-only workflows) write freeform tags/keywords to the IPTC IIM
  // "Keywords" (2:25) field rather than XMP dc:subject. exifr's `iptc`
  // segment parser defaults to `false` and was never enabled here, so
  // the "Keywords" alias in the `tags` field mapping below was dead —
  // it could never match anything. XMP dc:subject/hierarchicalSubject
  // (the common case) worked without this.
  iptc: true,
  ifd0: {},
  exif: {},
  gps: {},
};

/**
 * EXIF of an ISO-BMFF image exifr rejects as an unknown format: camera HEIF
 * (Canon `.HIF`) and Canon `.CR3`. Each TIFF stream `readIsoBmffExifTiffs`
 * finds is parsed by exifr and merged, the first value of a tag winning. One
 * unreadable block (a CR3's GPS stream, say) doesn't cost the others; if every
 * block fails, the first error is thrown like any other EXIF failure.
 */
const parseIsoBmffExif = async (fullPath: string): Promise<Record<string, unknown>> => {
  const tiffs = await readIsoBmffExifTiffs(fullPath);
  const merged: Record<string, unknown> = {};
  let firstError: Error | undefined;
  let parsedAny = false;
  for (const tiff of tiffs) {
    const parsed = await attempt(exifr.parse(tiff, EXIFR_OPTIONS) as Promise<unknown>);
    if (!parsed.ok) {
      firstError ??= parsed.error;
      continue;
    }
    parsedAny = true;
    if (!parsed.value || typeof parsed.value !== "object") continue;
    for (const [key, value] of Object.entries(parsed.value as Record<string, unknown>)) {
      if (key !== "errors" && !(key in merged)) merged[key] = value;
    }
  }
  if (firstError && !parsedAny) throw firstError;
  return merged;
};

const isHeif = (fullPath: string): boolean => {
  const mimeType = mimeTypeForFilename(fullPath);
  return mimeType === "image/heic" || mimeType === "image/heif";
};

const CAPTURE_TAGS = ["Make", "Model", "DateTimeOriginal", "CreateDate", "latitude"];
const hasCaptureTags = (rawData: Record<string, unknown>): boolean =>
  CAPTURE_TAGS.some((tag) => rawData[tag] !== undefined);

const parseRawExifData = async (
  fullPath: string,
): Promise<{ rawData: Record<string, unknown>; quicktimeBrand: boolean }> => {
  try {
    const parse = (firstChunkSize?: number): Promise<unknown> =>
      parseExifFile(fullPath, {
        ...(firstChunkSize ? { firstChunkSize } : {}),
        ...EXIFR_OPTIONS,
      });
    let rawData = await parse();
    if (isChunkOverrun(rawData)) rawData = await parse(RETRY_FIRST_CHUNK_BYTES);
    const parsed =
      rawData && typeof rawData === "object" ? (rawData as Record<string, unknown>) : {};
    if (isHeif(fullPath) && !hasCaptureTags(parsed)) {
      // exifr returns nothing, without failing, for the Exif item of HEIFs
      // that libheif writes (pillow-heif, desktop converters). Read the Exif
      // item ourselves; anything exifr did find (its XMP) still wins.
      const isoBmff = await attempt(parseIsoBmffExif(fullPath));
      if (isoBmff.ok) {
        return { rawData: { ...isoBmff.value, ...parsed }, quicktimeBrand: false };
      }
    }
    return { rawData: parsed, quicktimeBrand: false };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.toLowerCase().includes("unknown file format")) {
      throw error;
    }

    const fileHandle = await open(fullPath, "r");
    try {
      const header = Buffer.alloc(12);
      await fileHandle.read(header, 0, header.length, 0);
      const brand = header.subarray(8, 12).toString("ascii").trim().toLowerCase();
      const quicktimeBrand = brand === "qt" || brand === "moov";
      if (quicktimeBrand) return { rawData: {}, quicktimeBrand };
    } finally {
      await fileHandle.close();
    }
    return { rawData: await parseIsoBmffExif(fullPath), quicktimeBrand: false };
  }
};

export const getExifMetadataFromFile = async (
  fullPath: string,
): Promise<ExifMetadata> => {
  const mimeType = mimeTypeForFilename(fullPath);
  if (!mimeType) {
    return {};
  }

  const fileName = path.basename(fullPath);

  if (mimeType.startsWith("video/")) {
    const video = await getVideoCaptureMetadata(fullPath);
    return {
      ...video,
      dateTaken: video.dateTaken ?? dateFromFileName(fileName),
      isScreenCapture: classifyScreenCapture({ fileName, mimeType }),
    };
  }

  if (!mimeType.startsWith("image/")) {
    return {};
  }

  const { rawData, quicktimeBrand } = await parseRawExifData(fullPath);
  if (quicktimeBrand) {
    try {
      return await getVideoCaptureMetadata(fullPath);
    } catch {
      return {};
    }
  }

  const metadata = mapRawExifToMetadata(rawData);
  metadata.dateTaken ??= dateFromFileName(fileName);
  metadata.isScreenCapture = classifyScreenCapture({
    fileName,
    mimeType,
    rawExif: rawData,
    cameraMake: typeof metadata.cameraMake === "string" ? metadata.cameraMake : undefined,
  });

  const decodedDimensions = await getNormalizedDecodedDimensions(fullPath);
  if (decodedDimensions.width !== undefined) {
    metadata.dimensionWidth = decodedDimensions.width;
  }
  if (decodedDimensions.height !== undefined) {
    metadata.dimensionHeight = decodedDimensions.height;
  }

  const livePhotoVideoFileName = await findSiblingLivePhotoVideo(fullPath);
  if (livePhotoVideoFileName) {
    metadata.livePhotoVideoFileName = livePhotoVideoFileName;
  }

  if (mimeType === "image/heic" || mimeType === "image/heif") {
    const embeddedVideoLength = await findEmbeddedMotionPhotoLength(fullPath);
    if (embeddedVideoLength !== undefined) {
      metadata.embeddedVideoLength = embeddedVideoLength;
    }
  }

  return metadata;
};

/**
 * Returns a generator of absolute paths of files
 */
export async function* walkFiles(dir: string): AsyncGenerator<string> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const absolutePath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      yield* walkFiles(absolutePath);
    } else if (entry.isFile()) {
      yield absolutePath;
    }
  }
}
