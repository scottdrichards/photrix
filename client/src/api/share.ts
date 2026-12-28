import { getAuthHeaders } from "../auth";
import { buildShareUrl } from "../hooks/useShareFilter";
import type { ShareScope } from "@photrix/filter-contract";

/**
 * A share above this many items is treated as "large" and asks for explicit
 * confirmation first. Sharing a whole library by accident is the failure this
 * guards: the Share button captures the *current view*, and an unfiltered view
 * is a valid — but rarely intended — share of everything.
 */
export const LARGE_SHARE_THRESHOLD = 1000;

/**
 * How many items a share scope would actually grant, without minting a token.
 *
 * The server counts this through the same filter resolution the enforcement
 * path uses, so a semantic share reports what it really matches rather than its
 * unresolved base filter.
 */
export const fetchShareScopeCount = async (
  shareScope: unknown,
  signal?: AbortSignal,
): Promise<number> => {
  const res = await fetch("/api/auth/share-token?dryRun=1", {
    method: "POST",
    headers: { ...getAuthHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify(shareScope),
    ...(signal ? { signal } : {}),
  });
  if (!res.ok) throw new Error("Failed to size share");
  const { count } = (await res.json()) as { count: number };
  return count;
};

export type { ShareScope };

export type SelectionLink = {
  url: string;
  /** "12 photos · Jun 12 – 14, 2024 · Los Angeles", made by the server without a model. */
  label: string;
  /** How many of the paths the server found and put in the link. */
  count: number;
};

/** Mint a live link to a scope, opening at `shareScope.view`. */
export const mintViewLink = async (shareScope: ShareScope): Promise<string> => {
  const res = await fetch("/api/auth/share-token", {
    method: "POST",
    headers: { ...getAuthHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify(shareScope),
  });
  if (!res.ok) throw new Error("Failed to issue share token");
  const { token } = (await res.json()) as { token: string };
  return buildShareUrl(token);
};

/**
 * Mint a link to exactly these files. The server stores the list and the URL
 * carries only a short id, so the link is the same length for 1 file or 1,000,
 * and nothing added to the library later ever appears in it.
 * `search`, the words the files were picked from, goes in the link's title.
 */
export const mintSelectionLink = async (
  paths: string[],
  search?: string,
): Promise<SelectionLink> => {
  const res = await fetch("/api/auth/share-selection", {
    method: "POST",
    headers: { ...getAuthHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify({ paths, ...(search ? { search } : {}) }),
  });
  if (!res.ok) throw new Error("Failed to create a selection link");
  const { token, label, count } = (await res.json()) as {
    token: string;
    label: string;
    count: number;
  };
  return { url: buildShareUrl(token), label, count };
};

export type ShareInfo = {
  /** `null` for a signed-in owner, who holds no share link. */
  kind: "selection" | "view" | null;
  label: string | null;
};

/** What kind of share link this page was opened from, and its title. */
export const fetchShareInfo = async (signal?: AbortSignal): Promise<ShareInfo> => {
  const res = await fetch("/api/share-info", {
    headers: getAuthHeaders(),
    ...(signal ? { signal } : {}),
  });
  if (!res.ok) throw new Error("Failed to read the share link");
  return (await res.json()) as ShareInfo;
};
