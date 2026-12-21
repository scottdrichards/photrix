import exifr, { type Exifr } from "exifr";

type ExifrOptions = ConstructorParameters<typeof Exifr>[0];

/** The parts of exifr's file reader and parser its typings leave out. */
type ExifrFileReader = { read(): Promise<void>; close(): Promise<void> };
type ExifrInternals = { file: ExifrFileReader; options: unknown };

/** The option sets behind `exifr.thumbnail` and `exifr.rotation`, also untyped. */
const { thumbnailOnlyOptions, orientationOnlyOptions } = exifr as unknown as Record<
  "thumbnailOnlyOptions" | "orientationOnlyOptions",
  ExifrOptions
>;

/** exifr's tag number for the EXIF orientation. */
const TAG_ORIENTATION = 0x0112;

/**
 * Runs exifr over a file on disk and always closes the file afterwards.
 *
 * Given a path, `exifr.parse`, `.thumbnail` and `.rotation` open the file
 * themselves but only close it when all goes well: `thumbnail` leaves it open
 * for every JPEG without an EXIF block, and all three leave it open when a
 * short or damaged file makes the first reads throw. Node then closes the
 * handle at garbage collection, with a warning that is due to become an error.
 * So the reader is made here, where it can be closed on every path.
 */
const withExifr = async <T>(
  filePath: string,
  options: ExifrOptions,
  use: (exif: Exifr) => Promise<T>,
): Promise<T> => {
  const exif = new exifr.Exifr(options);
  const internals = exif as unknown as ExifrInternals;
  const FileReader = exifr.fileReaders.get("fs") as new (
    path: string,
    options: unknown,
  ) => ExifrFileReader;
  const file = new FileReader(filePath, internals.options);
  try {
    await file.read();
    internals.file = file;
    return await use(exif);
  } finally {
    await file.close();
  }
};

/** `exifr.parse` for a file path. */
export const parseExifFile = (filePath: string, options: ExifrOptions): Promise<unknown> =>
  withExifr(filePath, options, async (exif) => (await exif.parse()) as unknown);

/** `exifr.thumbnail` for a file path: the embedded JPEG, or undefined without one. */
export const readExifThumbnail = (filePath: string): Promise<Uint8Array | undefined> =>
  withExifr(filePath, thumbnailOnlyOptions, async (exif) => {
    const thumbnail = await exif.extractThumbnail();
    // Copied, because the bytes are a view of the chunk read from the file.
    return thumbnail ? Uint8Array.from(thumbnail) : undefined;
  });

/** `exifr.rotation` for a file path: how to turn the stored pixels upright. */
export const readExifRotation = (
  filePath: string,
): Promise<(typeof exifr.rotations)[number] | undefined> =>
  withExifr(filePath, orientationOnlyOptions, async (exif) => {
    const output = (await exif.parse()) as
      | { ifd0?: Record<number, number | undefined> }
      | undefined;
    const orientation = output?.ifd0?.[TAG_ORIENTATION];
    return orientation === undefined ? undefined : exifr.rotations[orientation];
  });
