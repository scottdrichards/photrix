import type { PhotoItem } from "../../../api";

/** What a tile can tell about a photo's shape and type from its metadata alone. */

const DEFAULT_RATIO = 1;
export const clampRatio = (value: number): number => Math.min(Math.max(value, 0.25), 4);

export const toFiniteNumber = (value: unknown): number | null => {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }

  if (typeof value === "string") {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  return null;
};

export const getAspectRatio = (photo: PhotoItem): number => {
  const width = toFiniteNumber(photo.metadata?.dimensionWidth);
  const height = toFiniteNumber(photo.metadata?.dimensionHeight);

  if (width && height) {
    return clampRatio(width / height);
  }

  return DEFAULT_RATIO;
};

// Whether we have authoritative dimensions from metadata. When we do, the tile
// ratio is fixed up front and never re-derived from a decoded image, so the
// justified row never reflows as thumbnails progressively load.
export const hasMetadataDimensions = (photo: PhotoItem): boolean => {
  const width = toFiniteNumber(photo.metadata?.dimensionWidth);
  const height = toFiniteNumber(photo.metadata?.dimensionHeight);
  return Boolean(width && height);
};

// `mimeType: null` is the server saying it doesn't know the type (a sidecar, a
// raw format it can't decode yet), so the tile shows the generic file glyph
// instead of an <img> that can only 415. Only an absent field (metadata not
// requested, or a fallback item) is still assumed to be a photo.
export const isDisplayableImage = (photo: PhotoItem): boolean => {
  const mimeType = photo.metadata?.mimeType;
  if (mimeType === undefined) {
    return true;
  }
  return typeof mimeType === "string" && mimeType.toLowerCase().startsWith("image/");
};
