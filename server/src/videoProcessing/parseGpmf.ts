/**
 * A first usable GPS fix read from GoPro telemetry. `secondsIntoRecording` is
 * how far into the clip it was taken (one GPMF payload per second of video),
 * so `utc` can be walked back to the clip's start.
 */
export type GpsFix = {
  latitude: number;
  longitude: number;
  altitude?: number;
  utc?: Date;
  secondsIntoRecording: number;
};

/**
 * Progress of a scan over a GPMF track's raw payloads, which arrive as one
 * top-level `DEVC` KLV per second of video. `consumed` is the byte offset of the
 * first payload not yet parsed, so a caller streaming the track can append
 * bytes and resume.
 */
export type GpmfScan = {
  deviceName?: string;
  fix?: GpsFix;
  payloads: number;
  consumed: number;
};

// GoPro's guidance: a dilution of precision under 5 (GPSP < 500) is a good fix.
const MAX_DOP = 5;
const MIN_FIX = 2;

const VALUE_SIZES: Record<string, number> = {
  b: 1,
  B: 1,
  c: 1,
  s: 2,
  S: 2,
  l: 4,
  L: 4,
  f: 4,
  F: 4,
  d: 8,
  j: 8,
  J: 8,
};

const readValue = (buf: Buffer, at: number, type: string): number => {
  switch (type) {
    case "b":
      return buf.readInt8(at);
    case "B":
      return buf.readUInt8(at);
    case "s":
      return buf.readInt16BE(at);
    case "S":
      return buf.readUInt16BE(at);
    case "l":
      return buf.readInt32BE(at);
    case "L":
      return buf.readUInt32BE(at);
    case "f":
      return buf.readFloatBE(at);
    case "d":
      return buf.readDoubleBE(at);
    case "j":
      return Number(buf.readBigInt64BE(at));
    case "J":
      return Number(buf.readBigUInt64BE(at));
    default:
      return NaN;
  }
};

type Klv = {
  key: string;
  type: string;
  structSize: number;
  repeat: number;
  start: number;
  end: number;
};

/** The KLVs directly inside [start, end), or those that fit when the range is cut short. */
const children = (buf: Buffer, start: number, end: number): Klv[] => {
  const out: Klv[] = [];
  let at = start;
  while (at + 8 <= end) {
    const structSize = buf[at + 5];
    const repeat = buf.readUInt16BE(at + 6);
    const length = structSize * repeat;
    if (at + 8 + length > end) break;
    const typeByte = buf[at + 4];
    out.push({
      key: buf.toString("latin1", at, at + 4),
      type: typeByte === 0 ? "" : String.fromCharCode(typeByte),
      structSize,
      repeat,
      start: at + 8,
      end: at + 8 + length,
    });
    at += 8 + ((length + 3) & ~3);
  }
  return out;
};

const numbers = (buf: Buffer, klv: Klv): number[] => {
  const size = VALUE_SIZES[klv.type];
  if (!size) return [];
  return Array.from({ length: (klv.end - klv.start) / size }, (_, i) =>
    readValue(buf, klv.start + i * size, klv.type),
  );
};

const text = (buf: Buffer, klv: Klv) =>
  buf.toString("latin1", klv.start, klv.end).replace(/\0+$/, "").trim();

/** GPSU is "yymmddhhmmss.sss" in UTC. */
const parseGpsu = (value: string): Date | undefined => {
  const m = value.match(/^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2}(?:\.\d+)?)$/);
  if (!m) return undefined;
  const [, yy, mo, dd, hh, mi, ss] = m;
  const date = new Date(
    Date.UTC(2000 + Number(yy), Number(mo) - 1, Number(dd), Number(hh), Number(mi), 0) +
      Number(ss) * 1000,
  );
  return Number.isNaN(date.getTime()) || Number(yy) === 0 ? undefined : date;
};

const isUsablePoint = (latitude: number, longitude: number) =>
  Number.isFinite(latitude) &&
  Number.isFinite(longitude) &&
  Math.abs(latitude) <= 90 &&
  Math.abs(longitude) <= 180 &&
  !(latitude === 0 && longitude === 0);

const scaled = (values: number[], scal: number[]) =>
  values.map((v, i) => v / (scal.length > 1 ? (scal[i] ?? 1) : (scal[0] ?? 1)));

/**
 * The first good fix in one `STRM`. GPS5 (HERO5–HERO10, and alongside GPS9
 * later) carries one fix state (GPSF) and precision (GPSP) per payload; GPS9
 * (HERO11+) carries both per sample, as its 8th (DOP) and 9th (fix) fields.
 */
const fixInStream = (
  buf: Buffer,
  strm: Klv,
  payloadIndex: number,
): GpsFix | undefined => {
  let scal: number[] = [1];
  let typeString = "";
  let gpsFix: number | undefined;
  let gpsPrecision: number | undefined;
  let utc: Date | undefined;
  for (const klv of children(buf, strm.start, strm.end)) {
    if (klv.key === "SCAL") scal = numbers(buf, klv);
    else if (klv.key === "TYPE") typeString = text(buf, klv);
    else if (klv.key === "GPSF") gpsFix = numbers(buf, klv)[0];
    else if (klv.key === "GPSP") gpsPrecision = numbers(buf, klv)[0];
    else if (klv.key === "GPSU") utc = parseGpsu(text(buf, klv));
    else if (klv.key === "GPS5" && klv.type === "l") {
      if ((gpsFix ?? 0) < MIN_FIX) continue;
      if (gpsPrecision !== undefined && gpsPrecision / 100 >= MAX_DOP) continue;
      const [latitude, longitude, altitude] = scaled(
        numbers(buf, { ...klv, end: klv.start + klv.structSize }),
        scal,
      );
      if (!isUsablePoint(latitude, longitude)) continue;
      return {
        latitude,
        longitude,
        altitude,
        ...(utc ? { utc } : {}),
        secondsIntoRecording: payloadIndex,
      };
    } else if (klv.key === "GPS9" && klv.type === "?" && typeString) {
      for (let sample = 0; sample < klv.repeat; sample++) {
        let at = klv.start + sample * klv.structSize;
        const raw = [...typeString].map((t) => {
          const value = readValue(buf, at, t);
          at += VALUE_SIZES[t] ?? 0;
          return value;
        });
        const [latitude, longitude, altitude, , , days, seconds, dop, fix] = scaled(
          raw,
          scal,
        );
        if (!(fix >= MIN_FIX) || !(dop < MAX_DOP) || !isUsablePoint(latitude, longitude))
          continue;
        return {
          latitude,
          longitude,
          altitude,
          utc: new Date(Date.UTC(2000, 0, 1) + (days * 86_400 + seconds) * 1000),
          secondsIntoRecording: payloadIndex,
        };
      }
    }
  }
  return undefined;
};

/**
 * Parses GoPro GPMF telemetry payloads from `buf`, starting at
 * `scan.consumed`, until the data runs out or a usable GPS fix is found.
 * Records the camera's own name (`DVNM`, e.g. "HERO9 Black") on the way.
 * Mutates and returns `scan`.
 */
export const parseGpmf = (buf: Buffer, scan: GpmfScan): GpmfScan => {
  for (const devc of children(buf, scan.consumed, buf.length)) {
    scan.consumed =
      devc.end + (((devc.end - devc.start + 3) & ~3) - (devc.end - devc.start));
    const payloadIndex = scan.payloads++;
    if (devc.key !== "DEVC") continue;
    for (const klv of children(buf, devc.start, devc.end)) {
      if (klv.key === "DVNM" && klv.type === "c")
        scan.deviceName ??= text(buf, klv) || undefined;
      else if (klv.key === "STRM") scan.fix ??= fixInStream(buf, klv, payloadIndex);
    }
    if (scan.fix) break;
  }
  return scan;
};
