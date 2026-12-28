import type { ExifMetadata } from "../fileHandling/exifMetadata.type.ts";

type BaseFileRecord = {
  /** Uses '/' as separator, starts and ends with slash */
  folder: string;
  /** Includes extension */
  fileName: string;
  mimeType: string | null;
};

export type FileInfo = {
  sizeInBytes: number;
  created: Date;
  modified: Date;
};

type AIMetadata = {
  aiDescription?: string;
  aiTags?: string[];
  /** Derived whole-photo quality aggregate, 0..1; see photoQuality.ts. Absent
   * until at least one detected face has been scored for "photo ready"
   * attributes. */
  photoQualityScore?: number;
  /** Moment (burst/near-duplicate) cluster id, or absent if this photo isn't
   * grouped with any other. See momentClusterEngine.ts. */
  momentClusterId?: number;
  /** True when this photo is the chosen representative of its momentClusterId
   * (only meaningful alongside momentClusterId). */
  momentClusterRepresentative?: boolean;
  /** Member count of this photo's moment cluster; only populated on the
   * representative row returned by a collapsed gallery query, so the client
   * knows how big a badge to draw without a second request. */
  momentClusterSize?: number;
  /** Relative paths of up to 2 other members of this photo's moment cluster
   * (representative excluded), ranked the same way the representative pick
   * itself is — for rendering a couple of real thumbnails peeking out behind
   * the collapsed representative. Same opt-in-only-when-requested shape as
   * momentClusterSize. */
  momentClusterPreviewPaths?: string[];
};

type AllMetaData = FileInfo & ExifMetadata & AIMetadata;

/**
 * Indicates how to acquire metadata for a file
 */

export const MetadataGroups = {
  info: ["sizeInBytes", "created", "modified"],
  exif: [
    "regions",
    "personInImage",
    "description",
    "dateTaken",
    "dateTakenOffset",
    "dimensionWidth",
    "dimensionHeight",
    "locationLatitude",
    "locationLongitude",
    "locationAltitude",
    "cameraMake",
    "cameraModel",
    "software",
    "exposureTime",
    "aperture",
    "iso",
    "focalLength",
    "lens",
    "flash",
    "whiteBalance",
    "subjectDistance",
    "duration",
    "framerate",
    "videoCodec",
    "audioCodec",
    "rating",
    "tags",
    "orientation",
    "livePhotoVideoFileName",
    "embeddedVideoLength",
    "isScreenCapture",
  ],
  aiMetadata: [
    "aiDescription",
    "aiTags",
    "photoQualityScore",
    "momentClusterId",
    "momentClusterRepresentative",
    "momentClusterSize",
    "momentClusterPreviewPaths",
  ],
  faces: [],
} as const satisfies Record<string, AllMetaData[keyof AllMetaData][]>;

/** Undefined means "I don't know", null means "I know there is no value
 * Generally, it is best to look at the presence of the `${MetadataGroup}ProcessedAt` fields to see if metadata has been processed
 */
export type FileRecord = BaseFileRecord &
  Partial<AllMetaData> & {
    [key in `${keyof typeof MetadataGroups}ProcessedAt`]?: string | null;
  } & {
    imageVariantsGeneratedAt?: string | null;
    hlsGeneratedAt?: string | null;
    facesLastErrorAt?: string | null;
  };

///////////////////////////////////////////
// Validation

/**
 * Fails to compile if a metadata key is missing from MetadataGroups, or a group
 * names a key that doesn't exist: the symmetric difference must be empty.
 */
type SymmetricDifference<A, B> = Exclude<A, B> | Exclude<B, A>;
type AssertNever<T extends never> = T;
type AllMetadataKeysInGroups = SymmetricDifference<
  {
    [K in keyof typeof MetadataGroups]: (typeof MetadataGroups)[K][number];
  }[keyof typeof MetadataGroups],
  keyof ExifMetadata | keyof AIMetadata | keyof FileInfo
>;
type _ErrorsIfUnassignedMetadataKeys = AssertNever<AllMetadataKeysInGroups>;

/** What the index holds about a file on disk: its size and mtime (ms) when it was last read. */
export type IndexedFile = {
  relativePath: string;
  sizeInBytes: number | null;
  modified: number | null;
  /** False while the file waits to be read, so its size and time say nothing yet. */
  infoRead: boolean;
};

/** A file's stored content hashes, and the size and mtime they were taken at (see processFileHashes.ts). */
export type FileFingerprint = {
  relativePath: string;
  quickHash: string | null;
  fullHash: string | null;
  hashedSize: number | null;
  hashedModified: number | null;
};
