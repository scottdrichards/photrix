import type { PhotoItem } from "../../api";

/**
 * What a shared file is at each quality: its URL, filename and MIME type, and
 * whether a quality is worth offering for it.
 */
export type ShareQuality = "original" | "websafe-full" | "websafe-small";
export type DownloadItem = { url: string; filename: string };

const VIDEO_MIME_BY_EXT: Record<string, string> = {
  mp4: "video/mp4",
  mov: "video/quicktime",
  m4v: "video/x-m4v",
  webm: "video/webm",
  mkv: "video/x-matroska",
  avi: "video/x-msvideo",
  wmv: "video/x-ms-wmv",
};

const getVideoMimeType = (photo: PhotoItem): string => {
  const ext = photo.name.split(".").pop()?.toLowerCase() ?? "";
  return photo.metadata?.mimeType ?? VIDEO_MIME_BY_EXT[ext] ?? "video/mp4";
};

export type QualityDef = {
  id: ShareQuality;
  label: string;
  imageDesc: string;
  videoDesc: string;
};

export const QUALITIES: QualityDef[] = [
  {
    id: "original",
    label: "Original",
    imageDesc: "Exact file as stored — any format, full fidelity",
    videoDesc: "Exact video file as stored",
  },
  {
    id: "websafe-full",
    label: "Web-safe, original size",
    imageDesc: "JPEG at the original dimensions — easier to share",
    videoDesc: "MP4 up to 1080p — plays on any phone or computer",
  },
  {
    id: "websafe-small",
    label: "Smaller size",
    imageDesc: "JPEG up to 1440p — ideal for messaging and social",
    videoDesc: "MP4 at 720p — small enough for messaging",
  },
];

// Mirrors the server's NON_WEB_SAFE_IMAGE_MIME_TYPES (mimeTypes.ts) —
// these are the only source formats that `representation=webSafe` actually
// re-encodes. Anything else (JPEG/PNG/WebP/GIF/...) is already web-safe, so
// offering a "web-safe" copy of it would just be a no-op download.
const NON_WEB_SAFE_MIME_TYPES = new Set([
  "image/heic",
  "image/heif",
  "image/x-raw",
  "image/x-adobe-dng",
  "image/x-canon-cr2",
  "image/x-canon-cr3",
  "image/x-nikon-nef",
  "image/x-sony-arw",
  "image/x-olympus-orf",
  "image/x-fujifilm-raf",
  "image/x-samsung-srw",
  "image/x-panasonic-rw2",
]);

// Below this, "smaller size" wouldn't meaningfully help sharing/messaging,
// so there's no point offering it. Unknown size errs toward still offering
// it rather than silently hiding a potentially-useful option.
const SMALL_ENOUGH_BYTES = 20 * 1024 * 1024;

export const isAlreadyWebSafe = (photo: PhotoItem): boolean => {
  const mime = photo.metadata?.mimeType;
  if (!mime) return false;
  return !NON_WEB_SAFE_MIME_TYPES.has(mime);
};

export const isSmallEnough = (photo: PhotoItem): boolean => {
  const size = photo.metadata?.sizeInBytes;
  if (size == null) return false;
  return size < SMALL_ENOUGH_BYTES;
};

export const getImageShareUrl = (photo: PhotoItem, quality: ShareQuality): string => {
  if (quality === "original") return photo.originalUrl;
  const url = new URL(photo.originalUrl);
  url.searchParams.set("representation", "webSafe");
  if (quality === "websafe-small") url.searchParams.set("height", "1440");
  return url.toString();
};

export const getImageFilename = (photo: PhotoItem, quality: ShareQuality): string => {
  const base = photo.name.replace(/\.[^.]+$/, "");
  return quality === "original" ? photo.name : `${base}.jpg`;
};

export const isHeicLikeOriginal = (photo: PhotoItem, quality: ShareQuality): boolean =>
  quality === "original" && /\.(heic|heif)$/i.test(photo.name);

// Videos: "original" is the stored file; the web-safe tiers are an H.264 MP4
// the server encodes on request (representation=shareMp4) at a 1080p or 720p
// short side, so a 4K HEVC clip becomes something any phone or chat app takes.
const VIDEO_SHARE_SIZE: Record<Exclude<ShareQuality, "original">, string> = {
  "websafe-full": "1080",
  "websafe-small": "720",
};

export const getVideoShareUrl = (video: PhotoItem, quality: ShareQuality): string => {
  if (quality === "original") return video.originalUrl;
  const url = new URL(video.originalUrl);
  url.searchParams.set("representation", "shareMp4");
  url.searchParams.set("size", VIDEO_SHARE_SIZE[quality]);
  return url.toString();
};

export const getVideoShareFilename = (video: PhotoItem, quality: ShareQuality): string =>
  quality === "original" ? video.name : `${video.name.replace(/\.[^.]+$/, "")}.mp4`;

export const getVideoShareMimeType = (video: PhotoItem, quality: ShareQuality): string =>
  quality === "original" ? getVideoMimeType(video) : "video/mp4";

export const getVideoDownloads = (
  videos: PhotoItem[],
  quality: ShareQuality,
): DownloadItem[] =>
  videos.map((video) => ({
    url: getVideoShareUrl(video, quality),
    filename: getVideoShareFilename(video, quality),
  }));
