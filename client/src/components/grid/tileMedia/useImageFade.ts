import { useCallback, useEffect, useRef, useState } from "react";
import { prefersReducedMotion } from "./tilePlaybackCoordinator";

/**
 * A load that resolves faster than this gets no fade. Cross-fading a thumbnail
 * that was already in the browser cache doesn't smooth anything — it just puts
 * 200ms of translucency between the user and a picture that was ready
 * instantly, which is what "the fade makes it feel slow" is describing.
 */
const INSTANT_LOAD_MS = 120;
export const FADE_MS = 200;

const nowMs = (): number =>
  typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();

type ImageFade = {
  ref: React.RefObject<HTMLImageElement | null>;
  onLoad: (event: React.SyntheticEvent<HTMLImageElement>) => void;
  style: React.CSSProperties;
  /** The image has loaded and is no longer held at opacity 0. */
  shown: boolean;
  /** It was revealed with the opacity transition rather than instantly. */
  faded: boolean;
};

type ImageFadeOptions = {
  /**
   * Read when the image loads: whether this layer may fade at all. A layer
   * that lands on top of an image the tile is already showing should not:
   * fading it only adds a translucent composite per tile for no visible gain.
   */
  mayFade?: () => boolean;
};

/**
 * Reveal state for one thumbnail <img>.
 *
 * Beyond "has it loaded", this handles two things the plain onLoad flag got
 * wrong. An image already in the browser cache can finish before React attaches
 * its onLoad listener, which left the tile stuck at opacity 0 — a permanently
 * blank tile; the effect below re-checks `complete` whenever the src changes.
 * And an image that arrives instantly is shown instantly, with the fade
 * reserved for loads slow enough that a pop-in would be jarring. Under
 * prefers-reduced-motion nothing fades, and `mayFade` lets a caller turn the
 * fade off for a layer that replaces an image already on screen.
 */
export const useImageFade = (
  src: string | undefined,
  onDecoded: (img: HTMLImageElement) => void,
  options: ImageFadeOptions = {},
): ImageFade => {
  const [status, setStatus] = useState<"pending" | "instant" | "faded">("pending");
  const ref = useRef<HTMLImageElement | null>(null);
  const requestedAtRef = useRef<number | null>(null);
  const onDecodedRef = useRef(onDecoded);
  onDecodedRef.current = onDecoded;
  const mayFadeRef = useRef(options.mayFade);
  mayFadeRef.current = options.mayFade;

  useEffect(() => {
    requestedAtRef.current = src ? nowMs() : null;
    const img = ref.current;
    if (src && img?.complete && img.naturalWidth > 0) {
      // Served from cache before React could hear about it.
      onDecodedRef.current(img);
      setStatus("instant");
      return;
    }
    setStatus("pending");
  }, [src]);

  const onLoad = useCallback((event: React.SyntheticEvent<HTMLImageElement>) => {
    const startedAt = requestedAtRef.current;
    onDecodedRef.current(event.currentTarget);
    const slow = startedAt !== null && nowMs() - startedAt >= INSTANT_LOAD_MS;
    const fade = slow && !prefersReducedMotion() && (mayFadeRef.current?.() ?? true);
    setStatus(fade ? "faded" : "instant");
  }, []);

  return {
    ref,
    onLoad,
    shown: status !== "pending",
    faded: status === "faded",
    style: {
      opacity: status === "pending" ? 0 : 1,
      // `none` rather than a 0ms duration so the instant path never creates a
      // compositor layer at all. A screenful of tiles revealing at once is the
      // moment we can least afford one throwaway layer per image.
      transition: status === "faded" ? `opacity ${FADE_MS}ms ease-in` : "none",
    },
  };
};
