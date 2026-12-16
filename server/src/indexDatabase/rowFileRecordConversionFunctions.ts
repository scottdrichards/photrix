import { FileRecord } from "./fileRecord.type.ts";
import { normalizeFolderPath } from "./utils/pathUtils.ts";

/**
 * Converts a database row to a FileRecord by parsing JSON fields and reconstructing nested objects
 */
export const rowToFileRecord = (
  row: Record<string, string | number | null>,
  wantedFields: Array<keyof FileRecord> | "all" = "all",
): FileRecord => {
  const date = (v: string | number | null) =>
    v === null || v === undefined ? undefined : new Date(v);
  const json = (v: string): unknown => JSON.parse(v);
  // Rows indexed before one-item XMP lists were normalized hold a bare string.
  const jsonList = (v: string): unknown => {
    const parsed: unknown = JSON.parse(v);
    if (typeof parsed === "string") return parsed.trim() ? [parsed] : undefined;
    return parsed;
  };
  const processedAtToIso = (v: string | number | null) =>
    v === null || v === undefined ? undefined : new Date(v).toISOString();
  // `flash` and `isScreenCapture` are stored as INTEGER 0/1 (see fileRecordToColumnNamesAndValues).
  const boolFromInt = (v: string | number) => Number(v) === 1;

  // folder and fileName come from the row
  const folder = normalizeFolderPath(row.folder as string);
  const fileName = row.fileName as string;
  if (!folder || !fileName) {
    throw new Error("rowToFileRecord: row is missing folder or fileName");
  }

  const fieldConversions = [
    "sizeInBytes",
    ["created", date],
    ["modified", date],
    ["dateTaken", date],
    "dateTakenOffset",
    ["regions", json],
    ["personInImage", jsonList],
    "description",
    "cameraMake",
    "cameraModel",
    "software",
    "exposureTime",
    "aperture",
    "iso",
    "focalLength",
    "lens",
    ["flash", boolFromInt],
    "whiteBalance",
    "subjectDistance",
    "duration",
    "framerate",
    "videoCodec",
    "audioCodec",
    "rating",
    ["tags", jsonList],
    "orientation",
    "livePhotoVideoFileName",
    "embeddedVideoLength",
    ["isScreenCapture", boolFromInt],
    "aiDescription",
    ["aiTags", json],
    "photoQualityScore",
    "momentClusterId",
    ["momentClusterRepresentative", boolFromInt],
    "momentClusterSize",
    ["momentClusterPreviewPaths", json],
    "locationLatitude",
    "locationLongitude",
    "locationAltitude",
    ["infoProcessedAt", processedAtToIso],
    ["exifProcessedAt", processedAtToIso],
    ["imageVariantsGeneratedAt", processedAtToIso],
    ["hlsGeneratedAt", processedAtToIso],
    ["aiMetadataProcessedAt", processedAtToIso],
    ["facesProcessedAt", processedAtToIso],
    ["facesLastErrorAt", processedAtToIso],
  ] as const;

  const wantedConversions =
    wantedFields === "all"
      ? fieldConversions
      : fieldConversions.filter((entry) => {
          const field = typeof entry === "string" ? entry : entry[0];
          return wantedFields.includes(field);
        });

  const basicObject = wantedConversions
    .map((entry) => {
      const [field, conversionFn] = typeof entry === "string" ? [entry] : entry;
      const rowValue = row[field];
      return { field, rowValue, conversionFn };
    })
    .reduce((acc, { field, rowValue, conversionFn }) => {
      if (rowValue === null || rowValue === undefined) {
        return acc;
      }
      if (!conversionFn) {
        return { ...acc, [field]: rowValue };
      }
      return { ...acc, [field]: conversionFn(rowValue as string) };
    }, {} as Partial<FileRecord>);

  /////////////////
  // Now add row values that have different keys than DB entries.
  const { dimensionsWidth, dimensionsHeight } = row;

  return {
    folder,
    fileName,
    mimeType: (row.mimeType as string | null) ?? null,
    ...basicObject,
    ...(dimensionsWidth !== null &&
      dimensionsWidth !== undefined && { dimensionWidth: dimensionsWidth }),
    ...(dimensionsHeight !== null &&
      dimensionsHeight !== undefined && { dimensionHeight: dimensionsHeight }),
  } as FileRecord;
};

/**
 * Converts a FileRecord to column names and values for SQL insertion
 */
export const fileRecordToColumnNamesAndValues = (
  entry: FileRecord,
): { names: string[]; values: (string | number)[] } => {
  const names: string[] = [];
  const values: (string | number)[] = [];

  const addColumn = (name: string, value: string | number | undefined | null) => {
    if (value === undefined || value === null) {
      return;
    }
    names.push(name);
    values.push(value);
  };

  addColumn("folder", normalizeFolderPath(entry.folder));
  addColumn("fileName", entry.fileName);
  addColumn("mimeType", entry.mimeType);

  // File Info
  if (entry.infoProcessedAt) {
    addColumn("infoProcessedAt", new Date(entry.infoProcessedAt).getTime());
    addColumn("sizeInBytes", entry.sizeInBytes);
    addColumn(
      "created",
      entry.created instanceof Date ? entry.created.getTime() : entry.created,
    );
    addColumn(
      "modified",
      entry.modified instanceof Date ? entry.modified.getTime() : entry.modified,
    );
  }

  // EXIF Metadata
  if (entry.exifProcessedAt) {
    addColumn("exifProcessedAt", new Date(entry.exifProcessedAt).getTime());
    addColumn(
      "dateTaken",
      entry.dateTaken instanceof Date ? entry.dateTaken.getTime() : entry.dateTaken,
    );
    addColumn("dateTakenOffset", entry.dateTakenOffset);
    addColumn("regions", JSON.stringify(entry.regions));
    addColumn("personInImage", JSON.stringify(entry.personInImage));
    addColumn("description", entry.description);
    addColumn("dimensionsWidth", entry.dimensionWidth);
    addColumn("dimensionsHeight", entry.dimensionHeight);
    addColumn("locationLatitude", entry.locationLatitude);
    addColumn("locationLongitude", entry.locationLongitude);
    addColumn("locationAltitude", entry.locationAltitude);
    addColumn("cameraMake", entry.cameraMake);
    addColumn("cameraModel", entry.cameraModel);
    addColumn("software", entry.software);
    addColumn("exposureTime", entry.exposureTime);
    addColumn("aperture", entry.aperture);
    addColumn("iso", entry.iso);
    addColumn("focalLength", entry.focalLength);
    addColumn("lens", entry.lens);
    addColumn("flash", entry.flash === undefined ? undefined : entry.flash ? 1 : 0);
    addColumn("whiteBalance", entry.whiteBalance);
    addColumn("subjectDistance", entry.subjectDistance);
    addColumn("duration", entry.duration);
    addColumn("framerate", entry.framerate);
    addColumn("videoCodec", entry.videoCodec);
    addColumn("audioCodec", entry.audioCodec);
    addColumn("rating", entry.rating);
    addColumn("tags", JSON.stringify(entry.tags));
    addColumn("orientation", entry.orientation);
    addColumn("livePhotoVideoFileName", entry.livePhotoVideoFileName);
    addColumn("embeddedVideoLength", entry.embeddedVideoLength);
    addColumn(
      "isScreenCapture",
      entry.isScreenCapture === undefined ? undefined : entry.isScreenCapture ? 1 : 0,
    );
  }

  // AI Metadata
  if (entry.aiMetadataProcessedAt) {
    addColumn("aiMetadataProcessedAt", new Date(entry.aiMetadataProcessedAt).getTime());
    addColumn("aiDescription", entry.aiDescription);
    addColumn("aiTags", JSON.stringify(entry.aiTags));
  }

  // Face detection state — actual face rows live in the `faces` table; here we
  // only persist the marker timestamp on the files row so the orchestrator can
  // identify images that still need scanning.
  if (entry.facesProcessedAt) {
    addColumn("facesProcessedAt", new Date(entry.facesProcessedAt).getTime());
  }

  if (entry.facesLastErrorAt) {
    addColumn("facesLastErrorAt", new Date(entry.facesLastErrorAt).getTime());
  }

  // Validate that names and values are in sync
  if (names.length !== values.length) {
    throw new Error(
      `Internal error in getColumnNamesAndValues: ${names.length} names but ${values.length} values. ` +
        `Names: ${names.join(", ")}`,
    );
  }

  return { names, values };
};
