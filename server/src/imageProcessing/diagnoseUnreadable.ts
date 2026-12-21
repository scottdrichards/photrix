import { open, stat } from "node:fs/promises";
import path from "node:path";
import type { UnreadableContent } from "@photrix/api-contract";
import type {
  FileFingerprint,
  UnreadableDiagnosis,
} from "../indexDatabase/unreadableFileStore.ts";
import { isUnreadableVideoError } from "../videoProcessing/extractAnalysisFrames.ts";
import { ImageConversionError } from "./convertImage.ts";

const VIDEO_THUMBNAIL_FAILED = /^Video thumbnail generation failed/;

/**
 * Whether the decoder gave a verdict on the file's content. Anything else (the
 * media share gone, a timeout, a worker crash, a full cache disk) says nothing
 * about the file, so it must stay eligible for another try.
 */
const isDecodeFailure = (error: unknown): error is Error =>
  error instanceof ImageConversionError
    ? error.undecodable
    : error instanceof Error &&
      VIDEO_THUMBNAIL_FAILED.test(error.message) &&
      isUnreadableVideoError(error.message);

export const readFingerprint = async (fullPath: string): Promise<FileFingerprint> => {
  const { size, mtimeMs } = await stat(fullPath);
  return { sizeInBytes: size, mtimeMs: Math.round(mtimeMs) };
};

export const sameFingerprint = (a: FileFingerprint, b: FileFingerprint) =>
  a.sizeInBytes === b.sizeInBytes && a.mtimeMs === b.mtimeMs;

const HEIF_BRANDS = /^(hei[cfmsx]|hev[cmsx]|mif1|msf1|avif)$/;
const ISO_MEDIA_BOX = /^(ftyp|moov|mdat|wide|free|skip)$/;

/** What a file's first bytes say it is, whatever its name. */
const sniffContent = (head: Buffer): UnreadableContent | null => {
  const latin1 = (start: number, end: number) => head.toString("latin1", start, end);
  if (head.length >= 3 && head.readUIntBE(0, 3) === 0xffd8ff) return "jpeg";
  if (latin1(0, 8) === "\x89PNG\r\n\x1a\n") return "png";
  if (latin1(0, 4) === "GIF8") return "gif";
  if (latin1(0, 4) === "RIFF" && latin1(8, 12) === "WEBP") return "webp";
  if (latin1(4, 8) === "ftyp" && HEIF_BRANDS.test(latin1(8, 12))) return "heic";
  if (ISO_MEDIA_BOX.test(latin1(4, 8))) return "video";
  return null;
};

const CONTENT_BY_EXTENSION: Record<string, UnreadableContent> = {
  ".jpg": "jpeg",
  ".jpeg": "jpeg",
  ".png": "png",
  ".gif": "gif",
  ".webp": "webp",
  ".heic": "heic",
  ".heif": "heic",
  ".hif": "heic",
  ".mov": "video",
  ".mp4": "video",
  ".m4v": "video",
  ".3gp": "video",
};

const PROBE_BYTES = 4096;

/** Reads both ends of the file, which fails if the media share is unreachable. */
const readHead = async (fullPath: string, sizeInBytes: number): Promise<Buffer> => {
  const file = await open(fullPath, "r");
  try {
    const head = Buffer.alloc(Math.min(PROBE_BYTES, sizeInBytes));
    await file.read(head, 0, head.length, 0);
    const tail = Buffer.alloc(head.length);
    await file.read(tail, 0, tail.length, sizeInBytes - tail.length);
    return head;
  } finally {
    await file.close();
  }
};

/**
 * Why a file that failed to decode is unreadable, or null when the failure may
 * not be the file's fault. A file still being copied in, or a share that drops
 * out mid-read, can look just like a truncated one, so the file must be
 * reachable and unchanged since `before`, its state when the attempt started.
 */
export const diagnoseUnreadable = async (
  fullPath: string,
  before: FileFingerprint,
  error: unknown,
): Promise<UnreadableDiagnosis | null> => {
  if (!isDecodeFailure(error)) return null;
  let head: Buffer;
  try {
    head = await readHead(fullPath, before.sizeInBytes);
    if (!sameFingerprint(before, await readFingerprint(fullPath))) return null;
  } catch {
    return null;
  }
  if (before.sizeInBytes === 0) return { reason: "empty", contains: null };

  const actual = sniffContent(head);
  const expected = CONTENT_BY_EXTENSION[path.extname(fullPath).toLowerCase()];
  const contains = actual && expected && actual !== expected ? actual : null;
  const reason = /decompression bomb/i.test(error.message)
    ? "too-large"
    : /truncated|moov atom not found|unexpected end|premature end/i.test(error.message)
      ? "incomplete"
      : contains
        ? "wrong-type"
        : "damaged";
  return { reason, contains };
};
