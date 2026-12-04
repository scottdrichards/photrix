/** A point read from a container's location tag, in signed decimal degrees and meters. */
export type GeoPoint = { latitude: number; longitude: number; altitude?: number };

const COMPONENT = "[+-]\\d+(?:\\.\\d+)?";
const ISO6709 = new RegExp(
  `^(${COMPONENT})(${COMPONENT})(${COMPONENT})?(?:CRS[^/]*)?/?$`,
);

/**
 * One ISO 6709 coordinate as decimal degrees. The count of integer digits
 * says which form it is: degrees (2 for latitude, 3 for longitude), degrees
 * and minutes (+2), or degrees, minutes and seconds (+4).
 */
const toDegrees = (raw: string, degreeDigits: number): number | undefined => {
  const sign = raw.startsWith("-") ? -1 : 1;
  const [whole, fraction = ""] = raw.slice(1).split(".");
  const frac = fraction ? Number(`0.${fraction}`) : 0;
  const d = Number(whole.slice(0, degreeDigits));
  if (whole.length === degreeDigits) return sign * (d + frac);
  const m = Number(whole.slice(degreeDigits, degreeDigits + 2));
  if (whole.length === degreeDigits + 2) return sign * (d + (m + frac) / 60);
  const s = Number(whole.slice(degreeDigits + 2, degreeDigits + 4));
  if (whole.length === degreeDigits + 4) return sign * (d + m / 60 + (s + frac) / 3600);
  return undefined;
};

/**
 * Parses an ISO 6709 point string as phones write it into a video's metadata
 * (`+37.8199-122.4783+010.000/`, iOS `com.apple.quicktime.location.ISO6709`,
 * Android `location`). Returns undefined for anything malformed, out of range,
 * or at 0,0 — the "no fix" value some writers leave behind.
 */
export const parseIso6709 = (value: string | undefined): GeoPoint | undefined => {
  const match = value?.trim().match(ISO6709);
  if (!match) return undefined;
  const latitude = toDegrees(match[1], 2);
  const longitude = toDegrees(match[2], 3);
  if (latitude === undefined || longitude === undefined) return undefined;
  if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return undefined;
  if (latitude === 0 && longitude === 0) return undefined;
  const altitude = match[3] === undefined ? undefined : Number(match[3]);
  return { latitude, longitude, ...(altitude !== undefined ? { altitude } : {}) };
};
