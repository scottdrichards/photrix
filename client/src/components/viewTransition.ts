import { flushSync } from "react-dom";

/**
 * Stable per-photo identity for the View Transitions API — lets the browser
 * match a photo's element across a DOM change (a grid tile becoming the
 * fullscreen viewer's media, a stack's representative becoming one of its
 * unstacked members, or the reverse of either) and animate it
 * expanding/collapsing into place instead of just cutting over. Not
 * guaranteed globally unique across pathologically-similar paths (two
 * different real characters both collapsing to the same `-`), but a
 * collision is only possible between elements that would be visible
 * *simultaneously* in the same transition — negligible for real photo
 * filenames.
 */
export const photoViewTransitionName = (path: string): string =>
  `photrix-tile-${path.replace(/[^a-zA-Z0-9_-]/g, "-")}`;

/**
 * Feature-detects the View Transitions API and runs `update` through it when
 * available, falling back to a plain (unanimated) update otherwise. Safari
 * added support in 18.2 (late 2024); older Safari/Firefox silently get the
 * plain path with no error.
 */
export const runWithViewTransition = (update: () => void, onlyName?: string): void => {
  const startViewTransition = document.startViewTransition?.bind(document);
  if (!startViewTransition) {
    update();
    return;
  }
  const restore = onlyName ? suppressOtherTransitionNames(onlyName) : null;
  const transition = startViewTransition(() => flushSync(update));
  if (restore) void transition.finished.then(restore, restore);
};

const NAME = "view-transition-name";

/**
 * Every grid tile carries a view-transition-name, so a transition captures and
 * animates every tile on screen as its own group. Opening a photo on a phone
 * then spent ~0.1 s of style recalculation per frame (0.4 s at 4x CPU
 * throttling) on hundreds of transition pseudo-elements. Opening or closing
 * the viewer only morphs one photo, so the other names are switched off for
 * the length of the transition and put back afterwards.
 */
const suppressOtherTransitionNames = (keep: string): (() => void) => {
  const suppressed: Array<{ el: HTMLElement; name: string }> = [];
  document.querySelectorAll<HTMLElement>(`[style*="${NAME}"]`).forEach((el) => {
    const name = el.style.getPropertyValue(NAME);
    if (!name || name === "none" || name === keep) return;
    el.style.setProperty(NAME, "none");
    suppressed.push({ el, name });
  });
  return () => {
    for (const { el, name } of suppressed) {
      // React may have re-rendered the element with another name meanwhile.
      if (el.isConnected && el.style.getPropertyValue(NAME) === "none") {
        el.style.setProperty(NAME, name);
      }
    }
  };
};
