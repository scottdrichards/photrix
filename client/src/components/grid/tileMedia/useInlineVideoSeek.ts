import { useEffect, useRef, useState, type RefObject } from "react";

/**
 * The seek bar over a tile's inline video preview: how far playback has got,
 * and dragging along the bar to seek. Every bar handler stops propagation:
 * the bar sits inside the tile <button>, and without this a drag would also
 * toggle selection or open the fullscreen viewer via the tile's own handlers.
 */
export const useInlineVideoSeek = ({
  videoRef,
  durationSeconds,
  isPlaying,
}: {
  videoRef: RefObject<HTMLVideoElement | null>;
  durationSeconds: number | null | undefined;
  isPlaying: boolean;
}) => {
  // A ref rather than state for "is the user dragging": it's read inside the
  // preview's onTimeUpdate handler purely to suppress a progress-bar fight
  // between playback and an in-progress drag, and doesn't need a re-render.
  const isScrubbingRef = useRef(false);
  const [progress, setProgress] = useState(0);

  // Reset the scrub position once playback stops so the next play (a fresh
  // <video> element, starting at time 0) doesn't briefly show a stale fill.
  useEffect(() => {
    if (!isPlaying) setProgress(0);
  }, [isPlaying]);

  const handleTimeUpdate = (e: React.SyntheticEvent<HTMLVideoElement>) => {
    if (isScrubbingRef.current) return;
    const video = e.currentTarget;
    const dur = video.duration || durationSeconds || 0;
    if (dur > 0 && Number.isFinite(video.currentTime)) {
      setProgress(Math.min(1, Math.max(0, video.currentTime / dur)));
    }
  };

  const seekFromClientX = (clientX: number, bar: HTMLElement) => {
    const video = videoRef.current;
    if (!video) return;
    const rect = bar.getBoundingClientRect();
    const ratio =
      rect.width > 0 ? Math.min(1, Math.max(0, (clientX - rect.left) / rect.width)) : 0;
    const dur = video.duration || durationSeconds || 0;
    if (dur > 0) video.currentTime = ratio * dur;
    setProgress(ratio);
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    e.preventDefault();
    isScrubbingRef.current = true;
    // Optional call: jsdom has no pointer capture.
    e.currentTarget.setPointerCapture?.(e.pointerId);
    seekFromClientX(e.clientX, e.currentTarget);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    if (!isScrubbingRef.current) return;
    seekFromClientX(e.clientX, e.currentTarget);
  };

  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    isScrubbingRef.current = false;
  };

  const onClick = (e: React.MouseEvent) => {
    e.stopPropagation();
  };

  return {
    progress,
    handleTimeUpdate,
    barProps: {
      onClick,
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel: onPointerUp,
    },
  };
};
