import { useSyncExternalStore } from "react";

/**
 * A phone-sized screen, either way up: the viewer then uses a top bar with an
 * overflow menu, and its controls hide on a tap. Kept in step with the same
 * query in FullscreenViewer.module.css.
 */
export const COMPACT_VIEWER_QUERY = "(max-width: 900px), (max-height: 500px)";

const query = () =>
  typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia(COMPACT_VIEWER_QUERY)
    : null;

const subscribe = (onChange: () => void) => {
  const list = query();
  list?.addEventListener?.("change", onChange);
  return () => list?.removeEventListener?.("change", onChange);
};

export const useCompactViewer = (): boolean =>
  useSyncExternalStore(
    subscribe,
    () => query()?.matches ?? false,
    () => false,
  );
