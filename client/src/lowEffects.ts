import { attemptSync } from "./result";

/**
 * Low-effects mode: every `backdrop-filter` in the app is switched off and the
 * glass surfaces behind it become near-opaque, so the bars stay legible.
 *
 * Why: the header, the view toggle and the sort pill blur whatever scrolls
 * under them, so every scroll frame re-blurs the photos. On a small GPU (a
 * single-board computer driving a portrait wall display) that alone halved the
 * frame rate. A full-page phone or desktop browser keeps the glass.
 *
 * It turns on when the page is embedded in an iframe (a dashboard showing a
 * share link), when the URL carries `?lowfx=1` (kept for the browser session,
 * so in-app navigation that drops the query keeps it; `?lowfx=0` clears it),
 * or when the user prefers reduced transparency. It only mirrors that onto
 * `<html data-lowfx>`; styles.css does the rest.
 */

const SESSION_KEY = "photrix_lowfx";
const PARAM = "lowfx";
export const REDUCED_TRANSPARENCY_QUERY = "(prefers-reduced-transparency: reduce)";

/** True inside any frame. A cross-origin parent can make `top` throw; that is still a frame. */
export const isEmbedded = (win: Window): boolean => {
  const framed = attemptSync(() => win.self !== win.top);
  return framed.ok ? framed.value : true;
};

/** `?lowfx` / `?lowfx=1` asks for the mode, `?lowfx=0` / `false` / `off` declines it, absent is null. */
export const readLowFxParam = (search: string): boolean | null => {
  const value = new URLSearchParams(search).get(PARAM);
  if (value === null) return null;
  return !["0", "false", "off", "no"].includes(value.trim().toLowerCase());
};

type SessionStore = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const sessionStore = (): SessionStore | null => {
  const store = attemptSync(() => window.sessionStorage);
  return store.ok ? store.value : null;
};

/**
 * Whether the URL asks for the mode now or did earlier this session. Writes the
 * URL's answer to the session so it survives navigation. Storage that is
 * unavailable just means the request lasts as long as the query does.
 */
export const resolveLowFxRequest = (
  search: string,
  store: SessionStore | null,
): boolean => {
  const fromUrl = readLowFxParam(search);
  if (fromUrl !== null) {
    attemptSync(() =>
      fromUrl ? store?.setItem(SESSION_KEY, "1") : store?.removeItem(SESSION_KEY),
    );
    return fromUrl;
  }
  const stored = attemptSync(() => store?.getItem(SESSION_KEY) ?? null);
  return stored.ok && stored.value === "1";
};

/** Set `<html data-lowfx>` from the three triggers and follow the media query; returns the unsubscribe. */
export const initLowEffects = (): (() => void) => {
  if (typeof window === "undefined" || typeof document === "undefined") return () => {};
  const root = document.documentElement;
  const forced =
    isEmbedded(window) || resolveLowFxRequest(window.location.search, sessionStore());
  const query =
    typeof window.matchMedia === "function"
      ? window.matchMedia(REDUCED_TRANSPARENCY_QUERY)
      : null;
  const sync = () => {
    if (forced || query?.matches) root.dataset.lowfx = "";
    else delete root.dataset.lowfx;
  };
  sync();
  query?.addEventListener?.("change", sync);
  return () => {
    query?.removeEventListener?.("change", sync);
    delete root.dataset.lowfx;
  };
};
