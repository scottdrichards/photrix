import { useState } from "react";
import { SHARED_SEARCH_MAX_FILES } from "@photrix/filter-contract";
import { buildShareScope, fetchShareScopeCount, LARGE_SHARE_THRESHOLD, mintViewLink } from "./api";
import type { ShareScope } from "./api/share";
import { LargeShareWarningModal } from "./components/share/LargeShareWarningModal";
import { ShareLinkModal } from "./components/share/ShareLinkModal";
import type { FilterState } from "./components/filter/FilterContext";
import { copyToClipboard } from "./copyToClipboard";
import {
  buildAppUrl,
  NO_PEOPLE_SELECTION,
  type PeopleSelection,
  type ViewMode,
} from "./filterUrlState";
import { logFailure } from "./logFailure";
import { attempt } from "./result";
import type { ActiveInterpretation } from "./searchInterpretation";

/** One person's photos, inside whatever else is filtered. */
const withPerson = (filter: FilterState, personId: string): FilterState => ({
  ...filter,
  faceClusterFilter: [...new Set([...(filter.faceClusterFilter ?? []), personId])],
  faceClusterMatchMode: filter.faceClusterMatchMode === "only" ? "only" : "all",
});

/** Which tab is showing, and who is open in People. */
export type SharedTab = { view: ViewMode; people: PeopleSelection };
const LIBRARY_TAB: SharedTab = { view: "library", people: NO_PEOPLE_SELECTION };

type ViewShareInput = {
  filter: FilterState;
  interpretation: ActiveInterpretation | null;
  /** Defaults to the library. With a person open, the link holds only their photos. */
  tab?: SharedTab;
  /** Where the dialogs render; the fullscreen viewer passes its own. */
  portalRoot?: Element | DocumentFragment | null;
};

/**
 * Sharing what is on screen as a live link: its photos, and the view itself, so
 * whoever opens it lands on the same search, filters, folder and order. The view
 * travels inside the link's encrypted token and only sets up the page; what the
 * link may open is the scope, which the server enforces.
 */
export const useViewShare = ({
  filter,
  interpretation,
  tab = LIBRARY_TAB,
  portalRoot,
}: ViewShareInput) => {
  const [sharing, setSharing] = useState(false);
  const [link, setLink] = useState<{ url: string; copied: boolean } | null>(null);
  // A share whose size crossed the threshold and is waiting on confirmation.
  const [pendingLarge, setPendingLarge] = useState<{
    scope: ShareScope;
    /** Null when the size couldn't be measured. */
    count: number | null;
    /** The owner said yes and the link could not be made. */
    failed?: boolean;
  } | null>(null);

  /** The search as it was typed, before the AI step took filters out of it. */
  const search = interpretation?.query ?? (filter.semanticQuery?.trim() || undefined);
  const baseScope = buildShareScope(
    tab.people.personId ? withPerson(filter, tab.people.personId) : filter,
  );
  // Feedback #187: a view with no filter shares the whole library. That is
  // allowed, but always behind the large-share warning, and the server only
  // accepts it when the scope says so by name.
  const isWholeLibrary =
    !baseScope.semanticQuery &&
    typeof baseScope.filter === "object" &&
    baseScope.filter !== null &&
    Object.keys(baseScope.filter).length === 0;

  const mint = async (scope: ShareScope): Promise<boolean> => {
    const minted = await attempt(mintViewLink(scope));
    if (!minted.ok) {
      logFailure("share.mint.failed", "Could not create a share link")(minted.error);
      return false;
    }
    // The link dialog offers Copy again if the browser refuses this one.
    const copied = await attempt(copyToClipboard(minted.value));
    setLink({ url: minted.value, copied: copied.ok && copied.value });
    return true;
  };

  /**
   * Shares the view, with `preview` open on it if given. Resolves true once the
   * link, or the question whether to share that much, is on screen; false when
   * no link could be made.
   */
  const share = async (preview: string | null = null): Promise<boolean> => {
    const scope: ShareScope = {
      ...baseScope,
      ...(isWholeLibrary ? { wholeLibrary: true } : {}),
      view: buildAppUrl({ ...tab, filter, interpretation, preview }),
    };
    setSharing(true);
    try {
      // Size the share before minting. A failure here must not block sharing —
      // the count is a guardrail, not a gate — so fall through to the normal
      // path if it can't be determined.
      const counted = await attempt(fetchShareScopeCount(scope));
      if (!counted.ok) {
        logFailure("share.count.failed", "Could not size the share; sharing without the large-share check")(
          counted.error,
        );
      }
      if (isWholeLibrary || (counted.ok && counted.value > LARGE_SHARE_THRESHOLD)) {
        setPendingLarge({ scope, count: counted.ok ? counted.value : null });
        return true;
      }
      return await mint(scope);
    } finally {
      setSharing(false);
    }
  };

  const confirmLarge = async () => {
    if (!pendingLarge) return;
    setSharing(true);
    const minted = await mint(pendingLarge.scope);
    setSharing(false);
    setPendingLarge(minted ? null : { ...pendingLarge, failed: true });
  };

  const note = isWholeLibrary
    ? undefined
    : baseScope.semanticQuery
      ? `Anyone with the link sees your search${search ? ` “${search}”` : ""} just as you do, with its filters and order. It holds the best matches, up to ${SHARED_SEARCH_MAX_FILES.toLocaleString()}, and new photos can join them.`
      : "Anyone with the link sees this view just as you do, with its filters and order. New photos that match will appear in it.";

  return {
    share,
    sharing,
    isWholeLibrary,
    search,
    /** What the view holds, for offering a link to it. */
    holds: search ? `Everything your search “${search}” finds` : "Everything that matches your filters",
    dialogs: (
      <>
        {pendingLarge && (
          <LargeShareWarningModal
            count={pendingLarge.count}
            wholeLibrary={isWholeLibrary}
            sharing={sharing}
            failed={pendingLarge.failed}
            onConfirm={() => void confirmLarge()}
            onCancel={() => setPendingLarge(null)}
            portalRoot={portalRoot}
          />
        )}
        {link && (
          <ShareLinkModal
            url={link.url}
            copied={link.copied}
            note={note}
            onClose={() => setLink(null)}
            portalRoot={portalRoot}
          />
        )}
      </>
    ),
  };
};
