// "2019-07-04 12.34.56" (Dropbox camera uploads, and re-encoded copies that
// kept the name) and "20190704_123456" with an optional millisecond tail and
// any prefix or suffix ("IMG_", "VID_", "PXL_", "Screenshot_", "000_iOS").
const NAME_DATE_PATTERNS = [
  /(?<!\d)((?:19|20)\d{2})-(\d{2})-(\d{2})[ _T](\d{2})[.:-](\d{2})[.:-](\d{2})(?!\d)/,
  /(?<!\d)((?:19|20)\d{2})(\d{2})(\d{2})[_-](\d{2})(\d{2})(\d{2})(?:\d{3})?(?!\d)/,
];

/**
 * The capture time a camera or uploader wrote into a file's name, for files
 * whose metadata carries none (re-encoded videos lose theirs). Only a full
 * date *and* time counts, so a folder-style "2019-07-04" or a counter is not
 * mistaken for one. Like EXIF DateTimeOriginal it is a local wall-clock time,
 * so it is stored the same way: as if it were UTC.
 */
export const dateFromFileName = (fileName: string): Date | undefined => {
  for (const pattern of NAME_DATE_PATTERNS) {
    const m = fileName.match(pattern);
    if (!m) continue;
    const [year, month, day, hour, minute, second] = m.slice(1).map(Number);
    const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
    const roundTrips =
      date.getUTCMonth() === month - 1 &&
      date.getUTCDate() === day &&
      date.getUTCHours() === hour &&
      date.getUTCMinutes() === minute &&
      date.getUTCSeconds() === second;
    if (roundTrips && date.getTime() <= Date.now() + 86_400_000) return date;
  }
  return undefined;
};
