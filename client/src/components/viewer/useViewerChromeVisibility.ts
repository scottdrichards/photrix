import { useCallback, useEffect, useRef, useState, type RefObject } from "react";

/** How long a playing video's controls stay up after the last touch. */
export const CONTROLS_AUTO_HIDE_MS = 3000;

type Options = {
  /** A phone-sized viewer, or one showing a video, hides its controls. */
  enabled: boolean;
  /** Which item is open; null when the viewer is closed. */
  photoPath: string | null;
  isVideo: boolean;
  videoRef: RefObject<HTMLVideoElement | null>;
  /** Something the user opened (a menu) keeps the controls up. */
  holdOpen: boolean;
};

/**
 * Whether the viewer's own controls are hidden, the way phone photo and video
 * apps do it: a tap on a photo shows or hides them, and a playing video hides
 * them a few seconds after the last touch or mouse movement, its player's
 * controls with them, and shows them again on a touch or when it pauses.
 */
export const useViewerChromeVisibility = ({
  enabled,
  photoPath,
  isVideo,
  videoRef,
  holdOpen,
}: Options) => {
  const [hidden, setHidden] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const holdOpenRef = useRef(holdOpen);
  holdOpenRef.current = holdOpen;

  const cancel = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };

  // Hides the controls a little after now, while a video is playing.
  const scheduleHide = useCallback(() => {
    cancel();
    const video = videoRef.current;
    if (
      !enabled ||
      !isVideo ||
      !video ||
      video.paused ||
      video.ended ||
      holdOpenRef.current
    )
      return;
    timer.current = setTimeout(() => setHidden(true), CONTROLS_AUTO_HIDE_MS);
  }, [enabled, isVideo, videoRef]);

  /** A touch anywhere: bring the controls back, and start the countdown again. */
  const reveal = useCallback(() => {
    setHidden(false);
    scheduleHide();
  }, [scheduleHide]);

  /** A tap on a photo shows or hides them. */
  const toggle = useCallback(() => {
    if (!enabled) return;
    cancel();
    setHidden((current) => !current);
  }, [enabled]);

  // Closing the viewer, or a desktop-sized window, always brings them back.
  useEffect(() => {
    if (!enabled || photoPath == null) {
      cancel();
      setHidden(false);
    }
  }, [enabled, photoPath]);

  useEffect(() => {
    if (holdOpen) {
      cancel();
      setHidden(false);
    } else {
      scheduleHide();
    }
  }, [holdOpen, scheduleHide]);

  useEffect(() => {
    const video = videoRef.current;
    if (!enabled || !isVideo || !video) return undefined;
    const show = () => {
      cancel();
      setHidden(false);
    };
    video.addEventListener("playing", scheduleHide);
    video.addEventListener("pause", show);
    video.addEventListener("ended", show);
    scheduleHide();
    return () => {
      cancel();
      video.removeEventListener("playing", scheduleHide);
      video.removeEventListener("pause", show);
      video.removeEventListener("ended", show);
    };
    // The <video> is a new element per item, keyed on its path.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, isVideo, photoPath, scheduleHide]);

  return { hidden: enabled && hidden, reveal, toggle };
};
