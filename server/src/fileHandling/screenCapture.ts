/**
 * Decides whether an image is a screen capture (a screenshot or a frame of a
 * screen recording) rather than a photo, so pickers that want "real photos"
 * (the wall screensaver, the day photo) can leave them out.
 *
 * Pure: it looks only at the file name, the raw EXIF fields and the camera
 * make, never at the file system. Kept deliberately narrow — "no camera make"
 * and ".png" are each true of plenty of real photos (scans, exports, school
 * portraits, frames saved from video), so neither counts on its own.
 */

// Both name patterns are written lower-case and matched against the lower-cased
// name, so the SQL migration can apply the same source through the REGEXP
// function (plain `new RegExp(pattern)`, no flags) on `lower(fileName)`.

/** Android, Windows and older macOS name their captures this way. */
export const SCREEN_CAPTURE_NAME_PATTERN = "^(?:screenshot|screen[_ ]?recording)[_ (-]|^screen shot ";

/**
 * OneDrive's camera-roll upload renames iOS files to
 * `YYYYMMDD_HHMMSSmmm_iOS.ext`. A screenshot has no sub-second clock, so its
 * milliseconds are always `000`; a real iPhone photo carries an Apple make.
 * Photos shared into the library from other phones also arrive with this name
 * and no make, but with real milliseconds, so the `000` is what separates them.
 */
export const IOS_WHOLE_SECOND_NAME_PATTERN = "(?:^|_)\\d{8}_\\d{6}000_ios\\.(?:png|jpe?g)$";

const SCREEN_CAPTURE_NAME = new RegExp(SCREEN_CAPTURE_NAME_PATTERN);
const IOS_WHOLE_SECOND_NAME = new RegExp(IOS_WHOLE_SECOND_NAME_PATTERN);

/** The value iOS writes to IFD0 ImageDescription or EXIF UserComment. */
const SCREENSHOT_MARKER = "screenshot";

/**
 * EXIF UserComment is 8 bytes of character-set id ("ASCII\0\0\0",
 * "UNICODE\0", or eight NULs) followed by the text. exifr usually hands back
 * the decoded string, but a raw byte array is handled too.
 */
const decodeExifText = (value: unknown): string | undefined => {
  if (typeof value === "string") return value;
  if (value instanceof Uint8Array || (Array.isArray(value) && value.every((v) => typeof v === "number"))) {
    const bytes = Uint8Array.from(value as ArrayLike<number>);
    const header = Buffer.from(bytes.subarray(0, 8)).toString("latin1");
    const hasCharsetHeader = bytes.length >= 8 && /^(?:ASCII|UNICODE|JIS|\0{8})/.test(header);
    const body = hasCharsetHeader ? bytes.subarray(8) : bytes;
    const encoding = header.startsWith("UNICODE") ? "utf16le" : "utf8";
    return Buffer.from(body).toString(encoding);
  }
  return undefined;
};

const isScreenshotMarker = (value: unknown): boolean =>
  decodeExifText(value)?.replace(/\0/g, "").trim().toLowerCase() === SCREENSHOT_MARKER;

export type ScreenCaptureInput = {
  /** Base name, e.g. `Screenshot_20260101-120000.png`. */
  fileName: string;
  mimeType?: string;
  /** exifr's raw parse (translateValues: false). */
  rawExif?: Record<string, unknown>;
  cameraMake?: string;
};

export const classifyScreenCapture = ({
  fileName,
  mimeType,
  rawExif,
  cameraMake,
}: ScreenCaptureInput): boolean => {
  const name = fileName.toLowerCase();
  if (SCREEN_CAPTURE_NAME.test(name)) return true;

  if (mimeType && !mimeType.startsWith("image/")) return false;

  if (rawExif && (isScreenshotMarker(rawExif.ImageDescription) || isScreenshotMarker(rawExif.UserComment))) {
    return true;
  }

  const hasMake = typeof cameraMake === "string" && cameraMake.trim().length > 0;
  return !hasMake && IOS_WHOLE_SECOND_NAME.test(name);
};
