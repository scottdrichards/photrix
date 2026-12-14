import Hls from "hls.js";
import { getToken } from "../../auth";
import { logClientEvent } from "../../diagnostics";
import { attachHlsAbrUpswitchGuard } from "./hlsAbrGuard";
import { onTheFlyHlsConfig } from "./encoderAwareHls";
import {
  applyMediaSourceDuration,
  attachHlsErrorRecovery,
  createDurationCapturingLoader,
  responseOf,
} from "./hlsStreamSetup";
import { readSegmentHeaders, type SegmentSample } from "./playbackBottleneck";
import { pickLevelForHeight, readPreferredVideoHeight } from "./videoQualityPreference";
import { playVideo } from "../playVideo";

type HlsPlayerOptions = {
  video: HTMLVideoElement;
  url: string;
  path: string;
  clientOperationId: string;
  bandwidthMbps: number | null;
  /** Where to open, handed to hls.js as `startPosition`; null starts at 0. */
  startAt: number | null;
  /** The length metadata gives, until the server reports its own. */
  knownDuration: number | undefined;
  /** True once the viewer has moved on; no state updates after that. */
  isCancelled: () => boolean;
  /** Any fragment arrived, audio or video: the link is moving bytes. */
  onFragmentLoaded: () => void;
  /** A main (video) fragment arrived, with its timings. */
  onSegment: (sample: SegmentSample) => void;
  /** The variants to offer (ascending height) and the level locked to, if any. */
  onLevels: (
    levels: { index: number; height: number }[],
    lockedLevel: number | null,
  ) => void;
  onLevelSwitched: (height: number | null) => void;
  onUnavailable: (reason: string) => void;
};

/**
 * Starts hls.js on the viewer's video: auth on every request, the start
 * position, the full length on the scrubber, the user's preferred quality,
 * in-place error recovery and the ABR upswitch guard. Returns the player and
 * a function that detaches the guard; the caller destroys the player.
 */
export const startHlsPlayer = ({
  video,
  url,
  path,
  clientOperationId,
  bandwidthMbps,
  startAt,
  knownDuration,
  isCancelled,
  onFragmentLoaded,
  onSegment,
  onLevels,
  onLevelSwitched,
  onUnavailable,
}: HlsPlayerOptions): { hls: Hls; detachAbrGuard: () => void } => {
  // Custom loader to capture duration header
  let serverDuration: number | undefined;

  // Buffer settings plus ABR that tells encoder wait from network
  // slowness (see encoderAwareHls.ts).
  const onTheFly = onTheFlyHlsConfig(Hls, bandwidthMbps);

  const DurationCapturingLoader = createDurationCapturingLoader(
    onTheFly.loader,
    (durationS) => {
      serverDuration = durationS;
    },
  );

  const authToken = getToken();
  const hls = new Hls({
    ...onTheFly,
    ...(startAt !== null ? { startPosition: startAt } : {}),
    loader: DurationCapturingLoader,
    // Inject auth token into every XHR hls.js makes (manifest, playlists, segments)
    ...(authToken
      ? {
          xhrSetup: (xhr: XMLHttpRequest) => {
            xhr.setRequestHeader("Authorization", `Bearer ${authToken}`);
          },
        }
      : {}),
  });

  hls.loadSource(url);
  hls.attachMedia(video);

  hls.on(Hls.Events.FRAG_LOADED, (_event, data) => {
    onFragmentLoaded();
    if (data.frag.type !== "main") return;
    const { loading, loaded } = data.frag.stats;
    const server = readSegmentHeaders(responseOf(data.networkDetails));
    onSegment({
      durationS: data.frag.duration,
      waitMs: server.waitMs,
      transferMs: Math.max(0, loading.end - loading.first),
      encodeSpeed: server.encodeSpeed,
      bytes: loaded,
    });
  });

  const getDuration = () => serverDuration ?? knownDuration ?? video.duration;

  // Apply known duration to the MediaSource so the scrubber shows total length
  // even while the event playlist is still growing (no #EXT-X-ENDLIST yet).
  // Called after buffer appends (when updating is guaranteed false) and after
  // each variant playlist load — both are more reliable than a polling interval.
  // Unsubscribes once duration is successfully set to avoid redundant invocations.
  const applyKnownDuration = () => {
    if (!applyMediaSourceDuration(hls, getDuration())) return;
    hls.off(Hls.Events.MANIFEST_PARSED, manifestParsedHandler);
    hls.off(Hls.Events.LEVEL_LOADED, applyKnownDuration);
    hls.off(Hls.Events.BUFFER_APPENDED, applyKnownDuration);
  };

  const manifestParsedHandler = () => {
    if (!isCancelled()) {
      // Feedback #149: start at the quality the user last chose. Nothing
      // is buffered yet, so locking the level here costs no flush.
      const preferredHeight = readPreferredVideoHeight();
      let lockedLevel: number | null = null;
      if (preferredHeight && hls.levels.length > 1) {
        lockedLevel = pickLevelForHeight(hls.levels, preferredHeight);
        hls.currentLevel = lockedLevel;
      }
      onLevels(
        hls.levels.map((level, index) => ({ index, height: level.height })),
        lockedLevel,
      );
    }
    logClientEvent({
      level: "info",
      event: "video.hls.manifest.parsed",
      message: `Parsed HLS manifest for ${path}`,
      clientOperationId,
      data: { path, levels: hls.levels.length },
    });
    playVideo(video);
    applyKnownDuration();
  };

  hls.on(Hls.Events.MANIFEST_PARSED, manifestParsedHandler);
  hls.on(Hls.Events.LEVEL_LOADED, applyKnownDuration);
  hls.on(Hls.Events.BUFFER_APPENDED, applyKnownDuration);

  // Reflect the level ABR has settled on so the "Auto" option can show it.
  hls.on(Hls.Events.LEVEL_SWITCHED, (_event, data) => {
    onLevelSwitched(hls.levels[data.level]?.height ?? null);
  });

  hls.on(Hls.Events.ERROR, (_event, data) => {
    logClientEvent({
      level: data.fatal ? "error" : "warn",
      event: "video.hls.error",
      message: `HLS ${data.fatal ? "fatal" : "non-fatal"} error`,
      clientOperationId,
      data: {
        path,
        type: data.type,
        details: data.details,
        fatal: data.fatal,
      },
      immediate: data.fatal,
    });
  });
  // Recover in place; no raw fallback: an unrecoverable HLS error fails
  // visibly rather than dropping to the full-size original.
  attachHlsErrorRecovery(hls, (details) =>
    onUnavailable(`The stream failed (${details}).`),
  );
  // Asymmetric ABR: downswitches stay on hls.js's own fast, untouched
  // path; upswitches are gated behind a dwell period + sustained
  // bandwidth headroom so a bad link settles instead of hunting (see
  // hlsAbrGuard.ts for the GPU-cost rationale).
  const detachAbrGuard = attachHlsAbrUpswitchGuard(hls);
  return { hls, detachAbrGuard };
};
