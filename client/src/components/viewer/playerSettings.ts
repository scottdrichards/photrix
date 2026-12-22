import type { useVideoPlayback } from "./useVideoPlayback";

type QualitySource = Pick<
  ReturnType<typeof useVideoPlayback>,
  "videoStatus" | "hlsLevels" | "activeLevelHeight"
>;

/** The quality choices, best first, when the stream offers more than one. */
export const qualityChoices = ({
  videoStatus,
  hlsLevels,
  activeLevelHeight,
}: QualitySource) => {
  if (videoStatus !== "hls" || hlsLevels.length <= 1) return null;
  return [
    { value: -1, label: `Auto${activeLevelHeight ? ` (${activeLevelHeight}p)` : ""}` },
    ...[...hlsLevels].reverse().map((level) => ({
      value: level.index,
      label: level.height >= 2160 ? "4K" : `${level.height}p`,
    })),
  ];
};

/** The playback speeds offered, as YouTube and phone players offer them. */
export const PLAYBACK_SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;

export const speedLabel = (rate: number): string => (rate === 1 ? "Normal" : `${rate}×`);

/** 75 → "1:15", 3725 → "1:02:05". */
export const formatTime = (seconds: number): string => {
  const whole = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = String(whole % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
};
