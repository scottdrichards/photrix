/* eslint-disable @typescript-eslint/no-explicit-any */
import type { ExifMetadata } from "./exifMetadata.type.ts";

// Turns the raw tags exifr reads into the ExifMetadata the EXIF stage stores:
// the field mapping, plus GPS, date, dimension and face-region normalisation.

/**
 * Normalizes EXIF GPS input into signed decimal degrees.
 * @param input Raw coordinate value from EXIF (decimal number or DMS array [deg, min, sec]).
 * @param ref Direction reference from EXIF (typically N/S for latitude, E/W for longitude).
 * @param negativeDirection The direction letter that should produce a negative value ("S" or "W").
 * @returns Signed decimal degrees, or undefined when input cannot be parsed.
 */
const normalizeGPS = (
  input: unknown,
  ref: unknown,
  negativeDirection: string,
): number | undefined => {
  const value = (() => {
    if (typeof input === "number") {
      return input;
    }
    if (Array.isArray(input) && input.length >= 2) {
      const [degrees, minutes, seconds = 0] = input as unknown[];
      if (
        typeof degrees === "number" &&
        typeof minutes === "number" &&
        typeof seconds === "number"
      ) {
        return degrees + minutes / 60 + seconds / 3600;
      }
    }
    return undefined;
  })();

  if (typeof value !== "number" || typeof ref !== "string") {
    return value;
  }

  const initial = ref.trim().toUpperCase()[0];
  return negativeDirection === initial && value > 0 ? -value : value;
};

/**
 * The photo's GPS position, or undefined when it has none or only the 0,0
 * "no fix" placeholder some cameras and apps write.
 */
const gpsPoint = (rawData: Record<string, unknown>) => {
  const latitude = normalizeGPS(rawData.GPSLatitude, rawData.GPSLatitudeRef, "S");
  const longitude = normalizeGPS(rawData.GPSLongitude, rawData.GPSLongitudeRef, "W");
  if (latitude === undefined || longitude === undefined) return undefined;
  if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return undefined;
  return latitude === 0 && longitude === 0 ? undefined : { latitude, longitude };
};

export const toFiniteNumber = (value: unknown): number | undefined => {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }

  if (typeof value !== "string") {
    return undefined;
  }

  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
};

export const normalizeDimensions = (
  width: number | undefined,
  height: number | undefined,
  orientation: unknown,
) => {
  const normalizedOrientation = toFiniteNumber(orientation);
  const needsSwap =
    normalizedOrientation !== undefined && [5, 6, 7, 8].includes(normalizedOrientation);
  return {
    width: needsSwap ? height : width,
    height: needsSwap ? width : height,
  };
};

const getNormalizedExifDimensions = (rawData: Record<string, unknown>) => {
  const imageWidth =
    toFiniteNumber(rawData.ImageWidth) ?? toFiniteNumber(rawData.ExifImageWidth);
  const imageHeight =
    toFiniteNumber(rawData.ImageHeight) ?? toFiniteNumber(rawData.ExifImageHeight);
  return normalizeDimensions(imageWidth, imageHeight, rawData.Orientation);
};

const normalizeRegionArea = (area: unknown) => {
  if (!area || typeof area !== "object") {
    return undefined;
  }

  const areaRecord = area as {
    x?: unknown;
    y?: unknown;
    w?: unknown;
    h?: unknown;
    width?: unknown;
    height?: unknown;
  };
  const width =
    typeof areaRecord.w === "number"
      ? areaRecord.w
      : typeof areaRecord.width === "number"
        ? areaRecord.width
        : undefined;
  const height =
    typeof areaRecord.h === "number"
      ? areaRecord.h
      : typeof areaRecord.height === "number"
        ? areaRecord.height
        : undefined;
  if (
    typeof areaRecord.x !== "number" ||
    typeof areaRecord.y !== "number" ||
    typeof width !== "number" ||
    typeof height !== "number"
  ) {
    return undefined;
  }

  return {
    x: areaRecord.x,
    y: areaRecord.y,
    width,
    height,
  };
};

const clampToUnit = (value: number) => Math.min(Math.max(value, 0), 1);

const transformRegionByOrientation = (
  area: { x: number; y: number; width: number; height: number },
  orientation: number,
) => {
  const { x, y, width, height } = area;

  switch (orientation) {
    case 2:
      return { x: 1 - x, y, width, height };
    case 3:
      return { x: 1 - x, y: 1 - y, width, height };
    case 4:
      return { x, y: 1 - y, width, height };
    case 5:
      return { x: y, y: x, width: height, height: width };
    case 6:
      return { x: 1 - y, y: x, width: height, height: width };
    case 7:
      return { x: 1 - y, y: 1 - x, width: height, height: width };
    case 8:
      return { x: y, y: 1 - x, width: height, height: width };
    case 1:
    default:
      return { x, y, width, height };
  }
};

const unwrapJsonString = (value: unknown): unknown => {
  let current = value;
  while (typeof current === "string") {
    try {
      current = JSON.parse(current);
    } catch {
      return current;
    }
  }
  return current;
};

const toRegionList = (regionsSource: unknown): unknown[] => {
  const unwrapped = unwrapJsonString(regionsSource);
  if (Array.isArray(unwrapped)) {
    return unwrapped;
  }

  if (!unwrapped || typeof unwrapped !== "object") {
    return [];
  }

  const regionList = (unwrapped as { RegionList?: unknown }).RegionList;
  const regionListUnwrapped = unwrapJsonString(regionList);
  return Array.isArray(regionListUnwrapped) ? regionListUnwrapped : [];
};

const extractRegions = (regionsSource: unknown, rawData: Record<string, unknown>) => {
  const orientation = toFiniteNumber(rawData.Orientation) ?? 1;
  return toRegionList(regionsSource)
    .filter(
      (entry): entry is Record<string, unknown> =>
        Boolean(entry) && typeof entry === "object",
    )
    .map((entry) => {
      const normalizedArea = normalizeRegionArea(entry.Area);
      const transformedArea = normalizedArea
        ? transformRegionByOrientation(normalizedArea, orientation)
        : undefined;

      const name = typeof entry.Name === "string" ? entry.Name.trim() : undefined;
      const type = typeof entry.Type === "string" ? entry.Type.trim() : undefined;
      const rotation = typeof entry.Rotation === "number" ? entry.Rotation : undefined;

      return {
        ...(name ? { name } : {}),
        ...(type ? { type } : {}),
        ...(transformedArea
          ? {
              area: {
                x: clampToUnit(transformedArea.x),
                y: clampToUnit(transformedArea.y),
                width: clampToUnit(transformedArea.width),
                height: clampToUnit(transformedArea.height),
              },
            }
          : {}),
        ...(rotation !== undefined ? { rotation } : {}),
      };
    });
};

type ExifSource<K extends keyof ExifMetadata> =
  | string
  | {
      exifField: string | string[];
      conversionFn: (val: any, rawData: Record<string, unknown>) => ExifMetadata[K];
    };

type ExifFieldMapping = {
  [K in keyof ExifMetadata]?: ExifSource<K> | ExifSource<K>[];
};

// exifr may hand back date fields as strings (e.g. non-standard EXIF timestamps
// it can't revive) or even corrupt bytes. Coerce to a valid Date, or drop the
// value — never let a raw string reach the DB, or MIN/MAX(dateTaken) breaks.
const toExifDate = (value: unknown): Date | undefined => {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value;
  }
  if (typeof value === "number") {
    const fromNumber = new Date(value);
    return Number.isNaN(fromNumber.getTime()) ? undefined : fromNumber;
  }
  if (typeof value === "string") {
    // EXIF timestamps use "YYYY:MM:DD HH:MM:SS"; JS Date needs dashes in the
    // date. An XMP date may end in a zone; dropping it keeps the local
    // wall-clock time, which is how every capture time is stored (as if UTC).
    const normalized = value
      .trim()
      .replace(/^(\d{4}):(\d{2}):(\d{2})/, "$1-$2-$3")
      .replace(/(T|\s)(\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}:?\d{2})$/, "$1$2");
    const parsed = new Date(
      /[T\s]\d{2}:\d{2}/.test(normalized)
        ? `${normalized.replace(" ", "T")}Z`
        : normalized,
    );
    return Number.isNaN(parsed.getTime()) ? undefined : parsed;
  }
  return undefined;
};

// exifr reads XMP text as written, so a caption saved as "Verkamp&#x27;s" or
// "Salt &amp; Pepper" kept its XML escapes. Undo the five named entities and
// numeric character references; anything else is left as it is.
const NAMED_XML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};
const decodeXmlEntities = (text: string): string =>
  text.includes("&")
    ? text.replace(
        /&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi,
        (match, hex?: string, dec?: string, name?: string) => {
          if (name) return NAMED_XML_ENTITIES[name.toLowerCase()] ?? match;
          const codePoint = hex ? Number.parseInt(hex, 16) : Number(dec);
          return codePoint > 0 && codePoint <= 0x10ffff
            ? String.fromCodePoint(codePoint)
            : match;
        },
      )
    : text;

// Human-authored captions arrive in several shapes: a plain string (EXIF
// ImageDescription / IPTC Caption-Abstract), or an XMP language-alternative that
// exifr surfaces as `{ value, lang }` or a bare string. Coerce to a trimmed
// string; drop empty/whitespace-only values so blank captions never render.
const toDescriptionString = (value: unknown): string | undefined => {
  const raw =
    typeof value === "object" && value !== null && "value" in value
      ? (value as { value?: unknown }).value
      : value;
  if (typeof raw !== "string") return undefined;
  const trimmed = decodeXmlEntities(raw).trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

// EXIF `Flash` is a bitmask (e.g. 0x0 "No Flash", 0x1 "Fired", 0x19 "Auto,
// Fired", 0x18 "Auto, Did not fire"); bit 0 alone means "flash fired",
// regardless of mode/return-light bits above it.
const toFlashFired = (value: unknown): boolean | undefined => {
  const num = toFiniteNumber(value);
  if (num === undefined) return undefined;
  return (num & 0x1) === 1;
};

// EXIF `WhiteBalance` is a small enum: 0 = Auto, 1 = Manual. translateValues is
// off for the rest of this parse (see parseRawExifData), so decode it here.
const WHITE_BALANCE_LABELS: Record<number, string> = {
  0: "Auto",
  1: "Manual",
};
const toWhiteBalanceLabel = (value: unknown): string | undefined => {
  const num = toFiniteNumber(value);
  if (num === undefined) return undefined;
  return WHITE_BALANCE_LABELS[num] ?? `Unknown (${num})`;
};

/** EXIF OffsetTime* ("+02:00") as minutes east of UTC. */
const toUtcOffsetMinutes = (value: unknown): number | undefined => {
  const m =
    typeof value === "string" ? value.trim().match(/^([+-])(\d{2}):?(\d{2})$/) : null;
  if (!m) return undefined;
  const minutes = Number(m[2]) * 60 + Number(m[3]);
  return minutes > 14 * 60 ? undefined : (m[1] === "-" ? -1 : 1) * minutes;
};

// EXIF ApertureValue is APEX: f-number = 2^(AV/2). Only used when FNumber is absent.
const toFNumber = (_value: unknown, rawData: Record<string, unknown>) => {
  const fNumber = toFiniteNumber(rawData.FNumber);
  if (fNumber !== undefined && fNumber > 0) return fNumber;
  const apex = toFiniteNumber(rawData.ApertureValue);
  return apex === undefined ? undefined : Math.round(2 ** (apex / 2) * 10) / 10;
};

const toText = (value: unknown) =>
  typeof value === "string" && value.trim() ? decodeXmlEntities(value).trim() : undefined;

// exifr returns a one-item XMP bag (one keyword, one named person) as a plain
// string and only longer bags as arrays, so both forms become a string list.
export const toStringList = (value: unknown): string[] | undefined => {
  const items = (Array.isArray(value) ? value : [value])
    .filter((item) => typeof item === "string" || typeof item === "number")
    .map((item) => decodeXmlEntities(String(item)).trim())
    .filter((item) => item.length > 0);
  return items.length > 0 ? items : undefined;
};

const exifFieldMapping = {
  description: {
    exifField: ["ImageDescription", "Caption-Abstract", "dc:description", "description"],
    conversionFn: toDescriptionString,
  },
  // First found wins: the shutter time, then the XMP/IPTC creation date, then
  // the time it was digitized (scans, and exports that dropped the original).
  dateTaken: {
    exifField: ["DateTimeOriginal", "photoshop:DateCreated", "DateCreated", "CreateDate"],
    conversionFn: toExifDate,
  },
  dateTakenOffset: {
    exifField: ["OffsetTimeOriginal", "OffsetTimeDigitized", "OffsetTime"],
    conversionFn: toUtcOffsetMinutes,
  },
  dimensionWidth: {
    exifField: ["ImageWidth", "ExifImageWidth"],
    conversionFn: (_value, rawData) => getNormalizedExifDimensions(rawData).width,
  },
  dimensionHeight: {
    exifField: ["ImageHeight", "ExifImageHeight"],
    conversionFn: (_value, rawData) => getNormalizedExifDimensions(rawData).height,
  },
  locationLatitude: {
    exifField: "GPSLatitude",
    conversionFn: (_value, rawData) => gpsPoint(rawData)?.latitude,
  },
  locationLongitude: {
    exifField: "GPSLongitude",
    conversionFn: (_value, rawData) => gpsPoint(rawData)?.longitude,
  },
  // GPSAltitudeRef 1 means below sea level.
  locationAltitude: {
    exifField: "GPSAltitude",
    conversionFn: (value, rawData) => {
      const altitude = toFiniteNumber(value);
      if (altitude === undefined || !gpsPoint(rawData)) return undefined;
      return toFiniteNumber(rawData.GPSAltitudeRef) === 1 ? -altitude : altitude;
    },
  },
  cameraMake: "Make",
  cameraModel: "Model",
  software: { exifField: ["Software", "CreatorTool"], conversionFn: toText },
  exposureTime: "ExposureTime",
  aperture: { exifField: ["FNumber", "ApertureValue"], conversionFn: toFNumber },
  iso: "ISO",
  focalLength: "FocalLength",
  // EXIF LensModel is where phones and most cameras put it; aux:Lens (XMP,
  // exifr surfaces it as "Lens") is Lightroom's copy.
  lens: {
    exifField: ["LensModel", "exifEX:LensModel", "aux:Lens", "Lens"],
    conversionFn: toText,
  },
  flash: { exifField: "Flash", conversionFn: toFlashFired },
  whiteBalance: { exifField: "WhiteBalance", conversionFn: toWhiteBalanceLabel },
  subjectDistance: {
    exifField: "SubjectDistance",
    conversionFn: (value) => toFiniteNumber(value),
  },
  duration: "Duration",
  framerate: "FrameRate",
  videoCodec: "VideoCodec",
  audioCodec: "AudioCodec",
  rating: [
    { exifField: "RatingPercent", conversionFn: (v) => Math.round(v / 20) },
    "Rating",
    "xmp:Rating",
  ],
  regions: { exifField: "Regions", conversionFn: extractRegions },
  personInImage: ["PersonInImage", "xmp:PersonInImage"].map((exifField) => ({
    exifField,
    conversionFn: toStringList,
  })),
  // exifr strips the XMP namespace prefix from tags it doesn't recognize as a
  // known EXIF/IPTC field, so dc:subject / lr:hierarchicalSubject surface
  // unprefixed (subject / hierarchicalSubject) in practice — keep both forms.
  tags: [
    "Keywords",
    "dc:subject",
    "subject",
    "lr:hierarchicalSubject",
    "hierarchicalSubject",
  ].map((exifField) => ({ exifField, conversionFn: toStringList })),
  orientation: {
    exifField: "Orientation",
    conversionFn: (value) => toFiniteNumber(value),
  },
} as const satisfies ExifFieldMapping;

export const mapRawExifToMetadata = (rawData: Record<string, unknown>) =>
  Object.entries(exifFieldMapping).reduce((acc, [fileField, sourceOrSources]) => {
    const sources = Array.isArray(sourceOrSources) ? sourceOrSources : [sourceOrSources];

    const fields = sources
      .map((source) => {
        const { exifField, conversionFn } =
          typeof source === "string" ? { exifField: source } : source;
        const fieldArray = Array.isArray(exifField) ? exifField : [exifField];
        const exifValue = fieldArray.map((f) => rawData[f]).find((v) => v !== undefined);
        if (exifValue === undefined) {
          return null;
        }
        return [
          fileField,
          conversionFn ? conversionFn(exifValue, rawData) : exifValue,
        ] as [string, ExifMetadata[keyof ExifMetadata]];
      })
      .filter((v): v is [string, ExifMetadata[keyof ExifMetadata]] => v !== null);

    return { ...acc, ...Object.fromEntries(fields) };
  }, {} as Partial<ExifMetadata>);
