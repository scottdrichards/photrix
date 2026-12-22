import { useRef, useState } from "react";
import { fetchMomentClusterDetail, type MomentClusterMember } from "../../api";
import { runWithViewTransition } from "../viewTransition";

/**
 * The grid's moment stacks: which are opened inline, the members fetched for
 * them, which were dissolved for good, and which stack's "more options" modal
 * is open. Inline stacks are a "this view" affordance, so a new filter or
 * search closes them and drops the fetched members.
 */
export const useMomentStacks = (filter: unknown) => {
  // The moment cluster whose "more options" modal (permanently unstack / pick
  // a different representative) is currently open, or null. This is now a
  // secondary path reached via the tile's kebab — the primary click (the
  // stack/restack badge) toggles inline unstacking directly, below.
  const [expandedStackClusterId, setExpandedStackClusterId] = useState<string | null>(
    null,
  );
  // Clusters currently shown inline-unstacked (every member as its own tile,
  // in place of the single collapsed representative) — client-only, never
  // persisted, toggled by clicking the stack/restack badge. Cleared on
  // navigation away (new filter/search) since it's explicitly a "this view"
  // affordance, not a saved preference.
  const [openStackClusterIds, setOpenStackClusterIds] = useState<Set<string>>(new Set());
  // Fetched member lists, keyed by clusterId, kept around independently of
  // openStackClusterIds so toggling a stack closed and back open again reuses
  // the fetch instead of re-requesting it every time.
  const [clusterMembersCache, setClusterMembersCache] = useState<
    Map<string, MomentClusterMember[]>
  >(new Map());
  // Clusters permanently dissolved via the modal. The gallery query result
  // still has the (now-stale) representative row with its old
  // momentClusterId/momentClusterSize until the next fetch; tracking this
  // client-side makes the badge disappear immediately instead of waiting on a
  // refetch.
  const [dissolvedClusterIds, setDissolvedClusterIds] = useState<Set<string>>(new Set());

  // Toggles a cluster between collapsed and inline-unstacked. Shared by both
  // the stack badge (collapsed -> unstacked, fetching+caching members on
  // first use) and the restack badge on an unstacked member (unstacked ->
  // collapsed, no fetch needed) — which one happens falls out of whether
  // `clusterId` is already open, so both badges can wire up the exact same
  // callback.
  //
  // Animates via the View Transitions API (runWithViewTransition) whenever
  // the DOM shape change is *synchronous* — closing (collapsing back down)
  // and re-opening from the cache both qualify, since nothing has to wait on
  // a network round trip. The very first expand of a given cluster
  // deliberately does NOT animate: the API supports an async callback (it'll
  // wait for a returned promise before capturing the "after" state), but
  // that would mean the browser holds a static screenshot of the page for
  // however long the fetch takes — a worse trade than just skipping the
  // animation on this one (first-time-only, forever-after-cached) path.
  const handleToggleStack = (clusterId: string) => {
    const isCurrentlyOpen = openStackClusterIds.has(clusterId);

    if (isCurrentlyOpen) {
      runWithViewTransition(() => {
        setOpenStackClusterIds((prev) => {
          const next = new Set(prev);
          next.delete(clusterId);
          return next;
        });
      });
      return;
    }

    if (clusterMembersCache.has(clusterId)) {
      runWithViewTransition(() => {
        setOpenStackClusterIds((prev) => new Set(prev).add(clusterId));
      });
      return;
    }

    setOpenStackClusterIds((prev) => new Set(prev).add(clusterId));
    fetchMomentClusterDetail(clusterId)
      .then((detail) => {
        setClusterMembersCache((prev) =>
          new Map(prev).set(clusterId, detail?.members ?? []),
        );
      })
      .catch(() => {
        // Revert the optimistic open on failure — otherwise the tile looks
        // toggled but silently shows nothing, with no way to tell why.
        setOpenStackClusterIds((prev) => {
          const next = new Set(prev);
          next.delete(clusterId);
          return next;
        });
      });
  };

  const lastFilterRef = useRef(filter);
  if (lastFilterRef.current !== filter) {
    lastFilterRef.current = filter;
    if (openStackClusterIds.size > 0) setOpenStackClusterIds(new Set());
    if (clusterMembersCache.size > 0) setClusterMembersCache(new Map());
  }

  // Dissolved for good from the modal: drop its badge now rather than wait for
  // a refetch, and close it if it was open inline.
  const markDissolved = (clusterId: string) => {
    setDissolvedClusterIds((prev) => new Set(prev).add(clusterId));
    setOpenStackClusterIds((prev) => {
      if (!prev.has(clusterId)) return prev;
      const next = new Set(prev);
      next.delete(clusterId);
      return next;
    });
  };

  return {
    expandedStackClusterId,
    setExpandedStackClusterId,
    openStackClusterIds,
    clusterMembersCache,
    dissolvedClusterIds,
    markDissolved,
    handleToggleStack,
  };
};
