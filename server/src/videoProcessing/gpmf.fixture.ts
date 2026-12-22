// Builds GPMF KLVs for tests: 4-char key, type char (0 = nested), struct
// size, repeat, then the payload padded to 4 bytes. Coordinates passed in by
// specs are landmarks only.
export const klv = (
  key: string,
  type: string,
  structSize: number,
  repeat: number,
  data: Buffer,
) => {
  const header = Buffer.alloc(8);
  header.write(key, 0, "latin1");
  header[4] = type ? type.charCodeAt(0) : 0;
  header[5] = structSize;
  header.writeUInt16BE(repeat, 6);
  return Buffer.concat([header, data, Buffer.alloc((4 - (data.length % 4)) % 4)]);
};
export const nest = (key: string, ...parts: Buffer[]) => {
  const body = Buffer.concat(parts);
  return klv(key, "", 1, body.length, body);
};
export const str = (key: string, value: string) =>
  klv(key, "c", 1, value.length, Buffer.from(value, "latin1"));
export const ints = (
  key: string,
  type: "l" | "L" | "S",
  values: number[],
  perSample = values.length,
) => {
  const size = type === "S" ? 2 : 4;
  const buf = Buffer.alloc(values.length * size);
  values.forEach((v, i) => {
    if (type === "l") buf.writeInt32BE(Math.round(v), i * 4);
    else if (type === "L") buf.writeUInt32BE(v, i * 4);
    else buf.writeUInt16BE(v, i * 2);
  });
  return klv(key, type, perSample * size, values.length / perSample, buf);
};

export const gps5Payload = (
  fix: number,
  dop: number,
  lat: number,
  lon: number,
  gpsu = "240704193456.500",
) =>
  nest(
    "DEVC",
    str("DVNM", "HERO9 Black"),
    nest(
      "STRM",
      ints("GPSF", "L", [fix]),
      str("GPSU", gpsu),
      ints("GPSP", "S", [dop]),
      ints("SCAL", "l", [10_000_000, 10_000_000, 1000, 1000, 100], 1),
      ints(
        "GPS5",
        "l",
        [lat * 1e7, lon * 1e7, 67_000, 0, 0, lat * 1e7, lon * 1e7, 67_000, 0, 0],
        5,
      ),
    ),
  );
