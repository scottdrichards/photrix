import type { UnreadableContent, UnreadableFile } from "@photrix/api-contract";

const CONTENT_NAMES: Record<UnreadableContent, string> = {
  jpeg: "a JPEG photo",
  png: "a PNG image",
  gif: "a GIF image",
  webp: "a WebP image",
  heic: "a HEIC photo",
  video: "a video",
};

/** Why a file can't be shown, in a sentence for someone who doesn't know file formats. */
export const describeUnreadable = ({
  reason,
  contains,
}: Pick<UnreadableFile, "reason" | "contains">): string => {
  const mismatch = contains
    ? ` It holds ${CONTENT_NAMES[contains]}, which doesn't match its name.`
    : "";
  switch (reason) {
    case "empty":
      return "The file is empty.";
    case "incomplete":
      return `The file is cut short: part of it is missing.${mismatch}`;
    case "wrong-type":
      return contains
        ? `The file holds ${CONTENT_NAMES[contains]}, which doesn't match its name.`
        : "The file's contents don't match its name.";
    case "too-large":
      return "The picture has too many pixels to open safely.";
    case "damaged":
      return `The file's contents are damaged.${mismatch}`;
    case "analysis":
      return "Face and search analysis couldn't read this file.";
  }
};
