// True if this page was opened from a share link (token was present in the URL).
export const isSharedView = (): boolean => {
  if (typeof window === "undefined") return false;
  return new URLSearchParams(window.location.search).has("token");
};

/**
 * A selection link carries a short id for a fixed set of files (the server
 * keeps the list). A filter link carries its whole encrypted scope.
 */
export const isSelectionShareToken = (token: string): boolean =>
  token.startsWith("photrix-sel-v1.");

/** True if this page was opened from a link to a fixed selection of photos. */
export const isSelectionShareView = (): boolean => {
  if (typeof window === "undefined") return false;
  const token = new URLSearchParams(window.location.search).get("token");
  return token !== null && isSelectionShareToken(token);
};

export const buildShareUrl = (token: string): string => {
  const url = new URL("share", new URL(import.meta.env.BASE_URL, window.location.origin));
  url.searchParams.set("token", token);
  return url.toString();
};
