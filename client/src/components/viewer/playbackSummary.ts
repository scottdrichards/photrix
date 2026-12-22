import {
  summarizeSegments,
  type BottleneckReport,
  type SegmentSample,
} from "./playbackBottleneck";

/** Per-attempt numbers for the `video.playback.summary` diagnostics event. */
export type PlaybackStats = {
  startedAt: number;
  mode: string | null;
  reason: string | null;
  firstFrameAt: number | null;
  stalls: number;
  stalledMs: number;
  stallStartedAt: number | null;
  levelSwitches: number;
  bottleneckMs: Record<BottleneckReport["kind"], number>;
};

export const createPlaybackStats = (startedAt: number): PlaybackStats => ({
  startedAt,
  mode: null,
  reason: null,
  firstFrameAt: null,
  stalls: 0,
  stalledMs: 0,
  stallStartedAt: null,
  levelSwitches: 0,
  bottleneckMs: { network: 0, encoder: 0 },
});

/**
 * The data of the one event per attempt that answers "was it slow, and why":
 * startup time (or how long the user waited before giving up), stalls, ABR
 * switches and frames the browser dropped. Time still running (a stall, a
 * bottleneck on screen) counts up to `now`.
 */
export const playbackSummaryData = ({
  stats,
  segments,
  shownBottleneck,
  video,
  path,
  sizeInBytes,
  durationS,
  now,
}: {
  stats: PlaybackStats;
  segments: SegmentSample[];
  shownBottleneck: { report: BottleneckReport; since: number } | null;
  video: HTMLVideoElement;
  path: string;
  sizeInBytes: number | undefined;
  durationS: number | undefined;
  now: number;
}) => {
  const quality = video.getVideoPlaybackQuality?.();
  const shownMs = (kind: BottleneckReport["kind"]) =>
    shownBottleneck?.report.kind === kind ? now - shownBottleneck.since : 0;
  return {
    path,
    mode: stats.mode,
    reason: stats.reason,
    bytesPerSecondOfVideo:
      sizeInBytes && durationS ? Math.round(sizeInBytes / durationS) : null,
    timeToFirstFrameMs: stats.firstFrameAt ? stats.firstFrameAt - stats.startedAt : null,
    gaveUpWaitingAfterMs: stats.firstFrameAt ? null : now - stats.startedAt,
    stalls: stats.stalls,
    stalledMs: stats.stalledMs + (stats.stallStartedAt ? now - stats.stallStartedAt : 0),
    levelSwitches: stats.levelSwitches,
    // Server wait against download time, per segment (feedback #178).
    ...summarizeSegments(segments),
    bottleneckMs: {
      network: stats.bottleneckMs.network + shownMs("network"),
      encoder: stats.bottleneckMs.encoder + shownMs("encoder"),
    },
    watchedS: Math.round(video.currentTime),
    droppedFrames: quality?.droppedVideoFrames ?? null,
    totalFrames: quality?.totalVideoFrames ?? null,
  };
};
