import path from "node:path";

const MIME_TYPE_BY_EXTENSION = new Map<string, string>([
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["jpe", "image/jpeg"],
  ["png", "image/png"],
  ["gif", "image/gif"],
  ["bmp", "image/bmp"],
  ["webp", "image/webp"],
  ["avif", "image/avif"],
  ["heic", "image/heic"],
  ["heif", "image/heif"],
  // Canon's name for the HEIF its cameras write (HEVC, 10-bit 4:2:2).
  ["hif", "image/heif"],
  ["tif", "image/tiff"],
  ["tiff", "image/tiff"],
  ["svg", "image/svg+xml"],
  ["ico", "image/x-icon"],
  ["raw", "image/x-raw"],
  ["dng", "image/x-adobe-dng"],
  // Decoded by rawpy in the Python converter, like the other raw formats.
  ["cr2", "image/x-canon-cr2"],
  ["cr3", "image/x-canon-cr3"],
  ["nef", "image/x-nikon-nef"],
  ["arw", "image/x-sony-arw"],
  ["orf", "image/x-olympus-orf"],
  ["raf", "image/x-fujifilm-raf"],
  ["srw", "image/x-samsung-srw"],
  ["rw2", "image/x-panasonic-rw2"],
  ["mov", "video/quicktime"],
  ["qt", "video/quicktime"],
  ["mp4", "video/mp4"],
  ["m4v", "video/x-m4v"],
  ["mkv", "video/x-matroska"],
  ["webm", "video/webm"],
  ["avi", "video/x-msvideo"],
  ["wmv", "video/x-ms-wmv"],
  ["flv", "video/x-flv"],
  ["mpg", "video/mpeg"],
  ["mpeg", "video/mpeg"],
  ["3gp", "video/3gpp"],
  ["3g2", "video/3gpp2"],
  ["ts", "video/mp2t"],
  ["m2ts", "video/mp2t"],
  ["mts", "video/mp2t"],
  ["mp3", "audio/mpeg"],
  ["aac", "audio/aac"],
  ["flac", "audio/flac"],
  ["wav", "audio/wav"],
  ["oga", "audio/ogg"],
  ["ogg", "audio/ogg"],
  ["midi", "audio/midi"],
  ["mid", "audio/midi"],
  ["pdf", "application/pdf"],
  ["json", "application/json"],
  ["txt", "text/plain"],
  ["csv", "text/csv"],
  ["xml", "application/xml"],
  ["zip", "application/zip"],
  ["gz", "application/gzip"],
  ["tar", "application/x-tar"],
  ["rar", "application/vnd.rar"],
  ["7z", "application/x-7z-compressed"],
  ["xz", "application/x-xz"],
  ["html", "text/html"],
  ["htm", "text/html"],
  ["tar.gz", "application/gzip"],
  ["tar.xz", "application/x-xz"],
  ["tar.bz2", "application/x-bzip2"],
]);

/**
 * Image types a browser can't display, which `representation=webSafe` re-encodes
 * through the Python converter: HEIF (pillow-heif) and camera raws (rawpy). The
 * client's share dialog keeps a copy of this list (`ShareOptionsModal.tsx`).
 */
export const NON_WEB_SAFE_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set([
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

export const mimeTypeForFilename = (filename: string): string | null => {
  const baseName = path.basename(filename);
  const [_base, ...exts] = baseName.toLowerCase().split(".");
  for (let i = 0; i < exts.length; i++) {
    const ext = exts.slice(i).join(".");
    const mimeType = MIME_TYPE_BY_EXTENSION.get(ext);
    if (mimeType) {
      return mimeType;
    }
  }
  return null;
};

/**
 * Extensions of files that sit beside a photo or video but are not one: editor
 * sidecars (Lightroom/darktable `.xmp`, RawTherapee `.pp3`), camera side files
 * (Canon `.thm` thumbnails, GoPro `.lrv` low-res proxies). They stay indexed
 * (the scan still sees them) but never appear in a file listing.
 */
const SIDECAR_EXTENSIONS = ["xmp", "pp3", "thm", "lrv"] as const;

/** Whole file names that are filesystem junk rather than media. */
const JUNK_FILE_NAMES = [".DS_Store"] as const;

export const isSidecarOrJunkFile = (filename: string): boolean => {
  const baseName = path.basename(filename);
  if ((JUNK_FILE_NAMES as readonly string[]).includes(baseName)) return true;
  const dot = baseName.lastIndexOf(".");
  if (dot <= 0) return false;
  const ext = baseName.slice(dot + 1).toLowerCase();
  return (SIDECAR_EXTENSIONS as readonly string[]).includes(ext);
};

/**
 * SQL predicate over the `files` table's `fileName` column that is true for a
 * row a listing should show, i.e. the SQL form of `!isSidecarOrJunkFile`.
 * SQLite's LIKE is case-insensitive for ASCII, so `IMG_1.XMP` matches too. The
 * values are constants, so they are inlined rather than bound.
 */
export const NOT_SIDECAR_OR_JUNK_SQL = `NOT (${[
  ...SIDECAR_EXTENSIONS.map((ext) => `fileName LIKE '%.${ext}'`),
  ...JUNK_FILE_NAMES.map((name) => `fileName = '${name}'`),
].join(" OR ")})`;
