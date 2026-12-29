import { useMemo, useState } from "react";
import { ArrowDownload24Regular, Dismiss24Regular, Share24Regular } from "@fluentui/react-icons";
import { useSelectionContext } from "../selection/SelectionContext";
import { ShareOptionsModal } from "../share/ShareOptionsModal";
import { StarRating } from "../StarRating";
import { TagEditor } from "../TagEditor";
import css from "./SelectionActionBar.module.css";
import { useMetadataSave } from "../selection/useMetadataSave";
import { isSharedView } from "../../hooks/useShareFilter";
import { useFilter } from "../filter/FilterContext";
import { useViewShare } from "../../useViewShare";

// A share-link visitor can send the files but can't mint links of their own.
const SHARED_VIEW = isSharedView();

/**
 * Floating bar shown while items are checked in selection mode. Applies a star
 * rating or a label to every checked photo at once (optimistic + persisted),
 * and — feedback #142 — is also the one place Share and Download live for the
 * selection: they used to sit in a second, independent floating bar
 * (ViewToggle's own "N selected" pill) with no connection to this one, so a
 * selection had two different bars both claiming to say how many items were
 * checked.
 */
export function SelectionActionBar() {
  const { selectionMode, checkedPaths, items, exitSelectionMode } = useSelectionContext();
  const { filter, interpretation } = useFilter();
  const viewShare = useViewShare({ filter, interpretation });
  const { save: saveMetadata, error: saveError } = useMetadataSave();
  const [exportMode, setExportMode] = useState<"share" | "download" | null>(null);

  const selectedPhotos = useMemo(
    () => items.filter((item) => checkedPaths.has(item.path)),
    [items, checkedPaths],
  );

  if (!selectionMode) return null;

  const paths = [...checkedPaths];
  const byPath = new Map(items.map((item) => [item.path, item]));

  // Reflect a common rating across the selection; mixed ratings show as unrated.
  const ratings = new Set(
    paths.map((path) => {
      const r = byPath.get(path)?.metadata?.rating;
      return typeof r === "number" && r > 0 ? r : 0;
    }),
  );
  const commonRating = ratings.size === 1 ? [...ratings][0] : 0;

  const setRating = (rating: number) => {
    saveMetadata(
      paths.map((path) => {
        const r = byPath.get(path)?.metadata?.rating;
        return {
          path,
          patch: { rating },
          shown: { rating: rating > 0 ? rating : null },
          previous: { rating: typeof r === "number" && r > 0 ? r : null },
        };
      }),
    );
  };

  const addLabel = (label: string) => {
    const trimmed = label.trim();
    if (!trimmed) return;
    saveMetadata(
      paths.flatMap((path) => {
        const existing = byPath.get(path)?.metadata?.tags;
        const tags = Array.isArray(existing) ? (existing as string[]) : [];
        if (tags.some((t) => t.toLowerCase() === trimmed.toLowerCase())) return [];
        const next = [...tags, trimmed];
        return [{ path, patch: { tags: next }, shown: { tags: next }, previous: { tags } }];
      }),
    );
  };

  return (
    <>
      {exportMode && (
        <ShareOptionsModal
          photos={selectedPhotos}
          mode={exportMode}
          canLink={!SHARED_VIEW}
          search={viewShare.search}
          viewLink={
            viewShare.isWholeLibrary
              ? undefined
              : { holds: viewShare.holds, share: () => viewShare.share() }
          }
          onClose={() => setExportMode(null)}
        />
      )}
      {viewShare.dialogs}
      <div className={css.bar} role="toolbar" aria-label="Selection tagging actions">
        <span className={css.count}>{checkedPaths.size} selected</span>
        {saveError && (
          <span className={css.error} role="alert">
            {saveError}
          </span>
        )}
        <span className={css.divider} aria-hidden="true" />
        <StarRating
          value={commonRating}
          onChange={setRating}
          label="Rate selected photos"
        />
        <span className={css.divider} aria-hidden="true" />
        <TagEditor
          tags={[]}
          onChange={(next) => {
            const added = next[next.length - 1];
            if (added) addLabel(added);
          }}
          placeholder="Label selected…"
        />
        <span className={css.divider} aria-hidden="true" />
        <button
          type="button"
          className={css.iconAction}
          onClick={() => setExportMode("share")}
          aria-label="Share selected"
          title="Share selected"
        >
          <Share24Regular fontSize={18} />
        </button>
        <button
          type="button"
          className={css.iconAction}
          onClick={() => setExportMode("download")}
          aria-label="Download selected"
          title="Download selected"
        >
          <ArrowDownload24Regular fontSize={18} />
        </button>
        <button
          type="button"
          className={css.close}
          onClick={exitSelectionMode}
          aria-label="Exit selection"
          title="Exit selection"
        >
          <Dismiss24Regular />
        </button>
      </div>
    </>
  );
}
