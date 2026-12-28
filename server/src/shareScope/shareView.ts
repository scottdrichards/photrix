/** Far above any real view, and small enough that the token still fits in a request header. */
export const MAX_SHARE_VIEW_LENGTH = 4_000;

/** Only gives relative views something to be parsed against; never requested. */
const BASE = "http://view.invalid";

/**
 * Parts of the app's URL a share never sets: the link's own token goes in when
 * the link is opened, and a share link may not use the People tab.
 */
const OWNER_ONLY_PARAMS = ["token", "view", "cluster", "group"];

/**
 * An app path and query a share link may open at (`/2024/trip?q=beach`), or null
 * when `raw` isn't one. Anything that could lead off this site is refused.
 */
export const normalizeShareView = (raw: string): string | null => {
  if (!raw.startsWith("/") || !URL.canParse(raw, BASE)) return null;
  const url = new URL(raw, BASE);
  if (url.origin !== BASE) return null;
  for (const param of OWNER_ONLY_PARAMS) url.searchParams.delete(param);
  return `${url.pathname}${url.search}`;
};

/**
 * Where a share link's page sends its visitor: the app with the link's token,
 * set up as the view it was shared from. Relative, so an app mounted under a
 * base path keeps it. A link without a view opens the plain grid.
 */
export const sharedViewHref = (token: string, view = "/"): string => {
  const url = new URL(view, BASE);
  const params = new URLSearchParams([["token", token], ...url.searchParams]);
  return `.${url.pathname}?${params.toString()}`;
};
