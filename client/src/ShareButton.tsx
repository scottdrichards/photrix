import { Share24Regular } from "@fluentui/react-icons";
import { useState } from "react";
import css from "./App.module.css";
import { ShareOptionsModal } from "./components/share/ShareOptionsModal";
import { useFilter } from "./components/filter/FilterContext";
import { useSelectionContext } from "./components/selection/SelectionContext";
import { useViewShare } from "./useViewShare";

const SHARE_FAILED_MESSAGE_MS = 4_000;

type Props = {
  /** The person open in the People tab, if any: Share then means their photos. */
  openPerson?: string | null;
};

export const ShareButton = ({ openPerson = null }: Props) => {
  const { filter, interpretation } = useFilter();
  const { selectionMode, checkedPaths, items } = useSelectionContext();
  const viewShare = useViewShare({ filter, interpretation, openPerson });
  // With photos checked, Share means those photos (a fixed link, or the files);
  // with none, it means the view, as a live link.
  const [selectionSheetOpen, setSelectionSheetOpen] = useState(false);
  const checkedPhotos =
    selectionMode && checkedPaths.size > 0 ? items.filter((item) => checkedPaths.has(item.path)) : [];
  const [failed, setFailed] = useState(false);

  const handleShare = async () => {
    if (checkedPhotos.length > 0) {
      setSelectionSheetOpen(true);
      return;
    }
    // Says on the button when the link couldn't be made.
    if (await viewShare.share()) return;
    setFailed(true);
    setTimeout(() => setFailed(false), SHARE_FAILED_MESSAGE_MS);
  };

  return (
    <>
      <button
        title={
          checkedPhotos.length > 0
            ? "Share selected"
            : viewShare.isWholeLibrary
              ? "Share your whole library"
              : "Share current view"
        }
        className="btn btn-subtle"
        onClick={() => void handleShare()}
        disabled={viewShare.sharing}
      >
        <Share24Regular fontSize={20} />
        <span className={css.btnLabel} role="status">
          {viewShare.sharing ? "Sharing…" : failed ? "Couldn't share" : "Share"}
        </span>
      </button>

      {selectionSheetOpen && checkedPhotos.length > 0 && (
        <ShareOptionsModal
          photos={checkedPhotos}
          search={viewShare.search}
          viewLink={
            viewShare.isWholeLibrary
              ? undefined
              : { holds: viewShare.holds, share: () => viewShare.share() }
          }
          onClose={() => setSelectionSheetOpen(false)}
        />
      )}

      {viewShare.dialogs}
    </>
  );
};
