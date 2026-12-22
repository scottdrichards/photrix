/** `segment_NNN.ts`, as ffmpeg names them (min width 3, grows past 999). */
export const segmentFileName = (index: number): string =>
  `segment_${String(index).padStart(3, "0")}.ts`;

/**
 * The index N of a segment name, or null unless it is exactly the name
 * {@link segmentFileName} gives that index.
 */
export const parseSegmentIndex = (segment: string): number | null => {
  const match = /^segment_(\d+)\.ts$/.exec(segment);
  if (!match) return null;
  const index = Number(match[1]);
  return segmentFileName(index) === segment ? index : null;
};

/** True for a `variant` value: a rung height in digits, such as "720". */
export const isVariantName = (variant: string): boolean => /^\d+$/.test(variant);
