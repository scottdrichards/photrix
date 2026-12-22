export type ExifMetadata = {
  regions?: Array<{
    name?: string;
    type?: string;
    area?: {
      x: number;
      y: number;
      width: number;
      height: number;
    };
    rotation?: number;
  }>;
  personInImage?: string[];
  /** Human-authored caption. Seeded from the file's EXIF/IPTC/XMP on first
   * scan; also user-editable in-app thereafter (DB-only overlay, like
   * `rating`/`tags`). See `aiDescription` on {@link AIMetadata} for the
   * machine-generated counterpart. */
  description?: string;
  /** Local wall-clock capture time, stored as if it were UTC (EXIF has no zone). */
  dateTaken?: Date;
  /** Minutes east of UTC where it was taken (EXIF OffsetTimeOriginal, a
   * video's creation date offset, or GoPro GPS time against its clock).
   * dateTaken minus this is the true instant. */
  dateTakenOffset?: number;
  dimensionWidth?: number;
  dimensionHeight?: number;
  locationLatitude?: number;
  locationLongitude?: number;
  /** Meters above sea level (EXIF GPSAltitude, ISO 6709, GoPro GPS). */
  locationAltitude?: number;
  cameraMake?: string;
  cameraModel?: string;
  /** What wrote the file: camera firmware, OS version, editor or encoder. */
  software?: string;
  exposureTime?: string;
  /** f-number, e.g. 1.8. */
  aperture?: number;
  iso?: number;
  focalLength?: string;
  lens?: string;
  /** Whether the flash fired (decoded from the EXIF `Flash` bitmask's low bit). */
  flash?: boolean;
  /** e.g. "Auto" / "Manual" (decoded from the EXIF `WhiteBalance` enum). */
  whiteBalance?: string;
  /** Subject distance in meters, from the EXIF `SubjectDistance` tag. */
  subjectDistance?: number;
  duration?: number;
  framerate?: number;
  videoCodec?: string;
  audioCodec?: string;
  rating?: number;
  tags?: string[];
  orientation?: number;
  livePhotoVideoFileName?: string;
  /** Byte length of the MP4 video embedded at the tail of a HEIC motion photo (Google/Samsung format). */
  embeddedVideoLength?: number;
  /** A screenshot or screen-recording frame rather than a photo (see
   * fileHandling/screenCapture.ts). Pickers that want real photos skip these. */
  isScreenCapture?: boolean;
};
