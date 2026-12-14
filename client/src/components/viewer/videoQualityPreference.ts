import { readStorage, writeStorage } from "../../storage";

// The video quality the user last picked, as a height ("auto" or absent means
// ABR). Stored by height, not level index, because each video has its own
// ladder of variants.
const VIDEO_QUALITY_KEY = "photrix.videoQuality";

export const readPreferredVideoHeight = (): number | null => {
  const height = Number(readStorage(VIDEO_QUALITY_KEY));
  return Number.isFinite(height) && height > 0 ? height : null;
};

export const writePreferredVideoHeight = (height: number | null): void =>
  writeStorage(VIDEO_QUALITY_KEY, height ? String(height) : "auto");

// The tallest variant at or below the preferred height, else the shortest one,
// so a 1080p preference still applies to a video whose top rung is 720p.
export const pickLevelForHeight = (
  levels: { height: number }[],
  preferred: number,
): number => {
  let best = -1;
  levels.forEach((level, index) => {
    if (level.height <= preferred && (best < 0 || level.height > levels[best].height)) {
      best = index;
    }
  });
  if (best >= 0) return best;
  return levels.reduce(
    (low, level, index) => (level.height < levels[low].height ? index : low),
    0,
  );
};
