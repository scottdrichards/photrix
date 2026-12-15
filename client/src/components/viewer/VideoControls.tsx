import { useEffect, useState, type RefObject } from "react";
import {
  Checkmark20Regular,
  ChevronLeft20Regular,
  ChevronRight20Regular,
  ClosedCaption20Regular,
  DocumentSearch20Regular,
  FullScreenMaximize24Regular,
  FullScreenMinimize24Regular,
  Pause24Filled,
  PictureInPicture20Regular,
  Play24Filled,
  Play48Filled,
  Settings24Regular,
  Speaker224Regular,
  SpeakerMute24Regular,
  TopSpeed20Regular,
} from "@fluentui/react-icons";
import { logFailure } from "../../logFailure";
import { Spinner } from "../../Spinner";
import { playVideo } from "../playVideo";
import {
  formatTime,
  PLAYBACK_SPEEDS,
  qualityChoices,
  speedLabel,
} from "./playerSettings";
import { usePopupMenu } from "./usePopupMenu";
import type { PlaybackState } from "./VideoLoadingOverlay";
import type { useVideoPlayback } from "./useVideoPlayback";
import type { useViewerTranscript } from "./useViewerTranscript";
import css from "./VideoControls.module.css";

type Page = "main" | "quality" | "speed";

type Props = {
  videoRef: RefObject<HTMLVideoElement | null>;
  /** Which item is open: a new one starts with the menu closed. */
  path: string;
  /** The length from the file's metadata, until the stream reports its own. */
  durationHint: number | null | undefined;
  video: Pick<
    ReturnType<typeof useVideoPlayback>,
    "videoStatus" | "hlsLevels" | "manualLevel" | "activeLevelHeight" | "chooseLevel"
  >;
  transcript: ReturnType<typeof useViewerTranscript>;
  /** Where getting the stream going has got to. */
  phase: PlaybackState["phase"];
  /** The viewer's controls are hidden (a tap, or a few idle seconds of playback). */
  hidden: boolean;
  /** On a phone a tap on the picture shows or hides the controls; elsewhere it plays or pauses. */
  onTapVideo?: () => void;
  onMenuOpenChange: (open: boolean) => void;
};

type WebkitVideo = HTMLVideoElement & { webkitEnterFullscreen?: () => void };

const isTyping = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(target.tagName));

/**
 * photrix's own controls for a video, in place of the browser's, so that the
 * video's settings (quality, captions, speed, finding a line in the captions)
 * sit in the player's own menu, as YouTube and phone players do it, rather
 * than in the viewer's toolbar. The scrub bar shows how much has downloaded,
 * which on a slow link says why playback is about to stop.
 */
export const VideoControls = ({
  videoRef,
  path,
  durationHint,
  video,
  transcript,
  phase,
  hidden,
  onTapVideo,
  onMenuOpenChange,
}: Props) => {
  const [paused, setPaused] = useState(true);
  // The element is waiting for data it doesn't have yet.
  const [waiting, setWaiting] = useState(false);
  const [current, setCurrent] = useState(0);
  const [duration, setDuration] = useState(0);
  const [buffered, setBuffered] = useState(0);
  const [muted, setMuted] = useState(false);
  const [rate, setRate] = useState(1);
  const [fullscreen, setFullscreen] = useState(false);
  const [page, setPage] = useState<Page | null>(null);
  const { anchorRef, menuRef, onMenuKeyDown } = usePopupMenu({
    page,
    onClose: () => setPage(null),
  });

  const qualities = qualityChoices(video);
  const currentQuality = qualities?.find((choice) => choice.value === video.manualLevel);
  const canPip =
    typeof document !== "undefined" && document.pictureInPictureEnabled === true;
  const total = duration > 0 ? duration : (durationHint ?? 0);

  // A menu open when the video turns out unplayable goes with the controls.
  const menuOpen = page !== null && phase !== "unavailable";
  useEffect(() => onMenuOpenChange(menuOpen), [menuOpen, onMenuOpenChange]);
  useEffect(() => setPage(null), [path, hidden]);

  const togglePlay = () => {
    const el = videoRef.current;
    if (!el) return;
    if (el.paused || el.ended) playVideo(el);
    else el.pause();
  };

  const toggleFullscreen = () => {
    const el = videoRef.current as WebkitVideo | null;
    const player = el?.parentElement;
    if (!el || !player) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen();
    } else if (player.requestFullscreen) {
      void player.requestFullscreen().catch(() => el.webkitEnterFullscreen?.());
    } else {
      // An iPhone only lets the video itself go full screen, with its own controls.
      el.webkitEnterFullscreen?.();
    }
  };

  // Mirror the element: everything here follows what the video reports, so a
  // key, a seek from the people timeline or the stream's own stalls all show.
  useEffect(() => {
    const el = videoRef.current;
    if (!el) return undefined;
    const sync = () => {
      setPaused(el.paused || el.ended);
      setCurrent(el.currentTime);
      setDuration(Number.isFinite(el.duration) ? el.duration : 0);
      setMuted(el.muted);
      setRate(el.playbackRate);
      const ranges = el.buffered;
      let end = 0;
      for (let i = 0; i < ranges.length; i++) {
        if (ranges.start(i) <= el.currentTime + 0.5) end = Math.max(end, ranges.end(i));
      }
      setBuffered(end);
    };
    const onClick = () => (onTapVideo ? onTapVideo() : togglePlay());
    const onWaiting = () => setWaiting(true);
    const onFlowing = () => setWaiting(false);
    const flowing = ["playing", "canplay", "pause", "emptied"];
    el.addEventListener("waiting", onWaiting);
    for (const name of flowing) el.addEventListener(name, onFlowing);
    const events = [
      "play",
      "pause",
      "ended",
      "timeupdate",
      "durationchange",
      "loadedmetadata",
      "progress",
      "volumechange",
      "ratechange",
      "seeking",
      "emptied",
    ];
    for (const name of events) el.addEventListener(name, sync);
    el.addEventListener("click", onClick);
    sync();
    return () => {
      for (const name of events) el.removeEventListener(name, sync);
      el.removeEventListener("click", onClick);
      el.removeEventListener("waiting", onWaiting);
      for (const name of flowing) el.removeEventListener(name, onFlowing);
    };
    // togglePlay only reads the ref.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [videoRef, path, onTapVideo]);

  useEffect(() => {
    const onChange = () => setFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  // The keys the browser's own player answered: space or k, f and m.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || isTyping(e.target))
        return;
      const el = videoRef.current;
      if (!el) return;
      const key = e.key.toLowerCase();
      if (key === " " || key === "k") togglePlay();
      else if (key === "f") toggleFullscreen();
      else if (key === "m") el.muted = !el.muted;
      else return;
      e.preventDefault();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
    // Both handlers only read the ref.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [videoRef]);

  const choose = (run: () => void) => () => {
    setPage(null);
    run();
  };
  // A video that can't play has its own message and retry button, and nothing
  // here would do anything, so the player shows no controls at all.
  if (phase === "unavailable") return null;
  // The middle of the picture: a spinner while the stream is being set up or
  // runs dry, which the browser's own controls used to show; otherwise a play
  // button while paused.
  const centre =
    phase === "measuring" || phase === "negotiating"
      ? "loading"
      : paused
        ? "play"
        : waiting || phase === "buffering" || phase === "starting"
          ? "loading"
          : null;
  const percent = (value: number) =>
    total > 0 ? Math.min(100, (value / total) * 100) : 0;

  return (
    <>
      {centre === "loading" && (
        <span className={css.loading} role="status" aria-label="Loading">
          <Spinner />
        </span>
      )}
      {centre === "play" && (
        <button
          type="button"
          className={css.bigPlay}
          data-viewer-chrome
          inert={hidden}
          onClick={togglePlay}
          aria-label="Play"
        >
          <Play48Filled />
        </button>
      )}
      <div ref={anchorRef} className={css.controls} data-viewer-chrome inert={hidden}>
        <input
          type="range"
          className={css.seek}
          min={0}
          max={total || 0}
          step="any"
          value={Math.min(current, total || current)}
          aria-label="Seek"
          aria-valuetext={`${formatTime(current)} of ${formatTime(total)}`}
          style={
            {
              "--played": `${percent(current)}%`,
              "--buffered": `${percent(buffered)}%`,
            } as React.CSSProperties
          }
          onChange={(e) => {
            const el = videoRef.current;
            if (el) el.currentTime = Number(e.target.value);
          }}
        />
        <div className={css.row}>
          <button
            type="button"
            className={css.button}
            onClick={togglePlay}
            aria-label={paused ? "Play" : "Pause"}
            title={paused ? "Play (k)" : "Pause (k)"}
          >
            {paused ? <Play24Filled /> : <Pause24Filled />}
          </button>
          <button
            type="button"
            className={css.button}
            onClick={() => {
              const el = videoRef.current;
              if (el) el.muted = !el.muted;
            }}
            aria-label={muted ? "Unmute" : "Mute"}
            title={muted ? "Unmute (m)" : "Mute (m)"}
          >
            {muted ? <SpeakerMute24Regular /> : <Speaker224Regular />}
          </button>
          <span className={css.time}>
            {formatTime(current)} / {formatTime(total)}
          </span>
          <span className={css.spacer} />
          <button
            type="button"
            className={css.button}
            aria-label="Settings"
            title="Settings"
            aria-haspopup="menu"
            aria-expanded={page !== null}
            onClick={() => setPage(page ? null : "main")}
          >
            <Settings24Regular />
          </button>
          <button
            type="button"
            className={css.button}
            onClick={toggleFullscreen}
            aria-label={fullscreen ? "Exit full screen" : "Full screen"}
            title={fullscreen ? "Exit full screen (f)" : "Full screen (f)"}
          >
            {fullscreen ? (
              <FullScreenMinimize24Regular />
            ) : (
              <FullScreenMaximize24Regular />
            )}
          </button>
        </div>
        {page === "main" && (
          // eslint-disable-next-line jsx-a11y/interactive-supports-focus
          <div
            ref={menuRef}
            className={css.menu}
            role="menu"
            aria-label="Settings"
            onKeyDown={onMenuKeyDown}
          >
            {qualities && (
              <button
                type="button"
                role="menuitem"
                className={css.item}
                aria-haspopup="menu"
                onClick={() => setPage("quality")}
              >
                <span className={css.icon} aria-hidden="true" />
                <span>Quality</span>
                <span className={css.detail}>{currentQuality?.label}</span>
                <ChevronRight20Regular />
              </button>
            )}
            {transcript.transcriptTrackUrl && (
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={transcript.showCaptions}
                className={css.item}
                onClick={choose(() => transcript.setShowCaptions((on) => !on))}
              >
                <ClosedCaption20Regular />
                <span>Captions</span>
                <span className={css.detail}>
                  {transcript.showCaptions ? "On" : "Off"}
                </span>
              </button>
            )}
            {transcript.transcriptSegments.length > 0 && (
              <button
                type="button"
                role="menuitem"
                className={css.item}
                onClick={choose(() => transcript.setShowTranscriptSearch(true))}
              >
                <DocumentSearch20Regular />
                <span>Find in captions</span>
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              className={css.item}
              aria-haspopup="menu"
              onClick={() => setPage("speed")}
            >
              <TopSpeed20Regular />
              <span>Speed</span>
              <span className={css.detail}>{speedLabel(rate)}</span>
              <ChevronRight20Regular />
            </button>
            {canPip && (
              <button
                type="button"
                role="menuitem"
                className={css.item}
                onClick={choose(() => {
                  const el = videoRef.current;
                  if (!el) return;
                  void (
                    document.pictureInPictureElement
                      ? document.exitPictureInPicture()
                      : el.requestPictureInPicture()
                  ).catch(logFailure("video.pip.failed", "Picture in picture failed"));
                })}
              >
                <PictureInPicture20Regular />
                <span>Picture in picture</span>
              </button>
            )}
          </div>
        )}
        {page !== null && page !== "main" && (
          // eslint-disable-next-line jsx-a11y/interactive-supports-focus
          <div
            ref={menuRef}
            className={css.menu}
            role="menu"
            aria-label={page === "quality" ? "Video quality" : "Playback speed"}
            onKeyDown={onMenuKeyDown}
          >
            <button
              type="button"
              role="menuitem"
              className={css.item}
              onClick={() => setPage("main")}
            >
              <ChevronLeft20Regular />
              <span>{page === "quality" ? "Quality" : "Speed"}</span>
            </button>
            <div className={css.divider} role="separator" />
            {(page === "quality"
              ? (qualities ?? []).map((choice) => ({
                  key: choice.value,
                  label: choice.label,
                  checked: choice.value === video.manualLevel,
                  pick: () => video.chooseLevel(choice.value),
                }))
              : PLAYBACK_SPEEDS.map((speed) => ({
                  key: speed,
                  label: speedLabel(speed),
                  checked: speed === rate,
                  pick: () => {
                    const el = videoRef.current;
                    if (!el) return;
                    // Loading a source (the stream starting, a fallback to a
                    // converted stream, Retry) resets the speed to the default,
                    // so set both: a speed picked early is kept.
                    el.defaultPlaybackRate = speed;
                    el.playbackRate = speed;
                  },
                }))
            ).map((choice) => (
              <button
                key={choice.key}
                type="button"
                role="menuitemradio"
                aria-checked={choice.checked}
                className={css.item}
                onClick={choose(choice.pick)}
              >
                <span className={css.icon} aria-hidden="true">
                  {choice.checked && <Checkmark20Regular />}
                </span>
                <span>{choice.label}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    </>
  );
};
