import { useEffect, type RefObject } from "react";

/**
 * Stops the viewer's video the moment the app leaves the screen: switched
 * away from, put behind another app, or the phone locked. An installed app
 * kept playing then, sound and all, with the screen off. On a touch screen
 * the app losing focus (the app switcher opening) pauses it too. A video the
 * user put in picture-in-picture is the one exception: that is how they keep
 * watching with the app away.
 */
export const usePauseWhenAppHidden = (videoRef: RefObject<HTMLVideoElement | null>) => {
  useEffect(() => {
    const keepsPlaying = (video: HTMLVideoElement) => document.pictureInPictureElement === video;
    const pause = () => {
      const video = videoRef.current;
      if (video && !video.paused && !keepsPlaying(video)) video.pause();
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") pause();
    };
    // Playback that starts while the app is away (a stream that finished
    // negotiating, a seek's play) stops again at once.
    const onPlay = (e: Event) => {
      const video = videoRef.current;
      if (!video || e.target !== video) return;
      if (document.visibilityState === "hidden" && !keepsPlaying(video)) video.pause();
    };
    const touch = window.matchMedia?.("(pointer: coarse)").matches ?? false;
    document.addEventListener("visibilitychange", onVisibility);
    // Media events don't bubble, so this listens in the capture phase.
    document.addEventListener("play", onPlay, true);
    window.addEventListener("pagehide", pause);
    if (touch) window.addEventListener("blur", pause);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      document.removeEventListener("play", onPlay, true);
      window.removeEventListener("pagehide", pause);
      window.removeEventListener("blur", pause);
    };
  }, [videoRef]);
};
