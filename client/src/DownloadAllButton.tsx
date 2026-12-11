import { useState } from "react";
import { ArrowDownload24Regular } from "@fluentui/react-icons";
import { fetchPhotos, type PhotoItem } from "./api";
import { useSelectionContext } from "./components/selection/SelectionContext";
import { logFailure } from "./logFailure";
import { attempt } from "./result";
import { ShareOptionsModal } from "./components/share/ShareOptionsModal";

const PAGE_SIZE = 500;

/** Every file the link grants, past the grid's first page if need be. */
const fetchAllShared = async (total: number): Promise<PhotoItem[]> => {
  const all: PhotoItem[] = [];
  for (let page = 1; all.length < total; page++) {
    const { items } = await fetchPhotos({
      page,
      pageSize: PAGE_SIZE,
      includeSubfolders: true,
      collapseMomentClusters: false,
    });
    if (items.length === 0) break;
    all.push(...items);
  }
  return all;
};

type Props = {
  /** How many files the link holds, once the grid knows. */
  total: number | null;
  className?: string;
  labelClassName?: string;
};

/**
 * "Download all" for a link to chosen photos. Opens the usual download sheet
 * (original / web-safe / smaller) for every file in the link.
 */
export const DownloadAllButton = ({ total, className, labelClassName }: Props) => {
  const { items } = useSelectionContext();
  const [photos, setPhotos] = useState<PhotoItem[] | null>(null);
  const [loading, setLoading] = useState(false);

  const open = async () => {
    if (total === null || loading) return;
    if (items.length >= total) {
      setPhotos(items);
      return;
    }
    setLoading(true);
    const fetched = await attempt(fetchAllShared(total));
    setLoading(false);
    if (!fetched.ok) {
      logFailure("share.downloadAll.failed", "Could not list the shared files")(fetched.error);
      return;
    }
    setPhotos(fetched.value);
  };

  return (
    <>
      <button
        type="button"
        className={className ?? "btn btn-subtle"}
        onClick={() => void open()}
        disabled={total === null || total === 0 || loading}
        title="Download all"
      >
        <ArrowDownload24Regular fontSize={20} />
        <span className={labelClassName}>{loading ? "Preparing…" : "Download all"}</span>
      </button>
      {photos && (
        <ShareOptionsModal photos={photos} mode="download" onClose={() => setPhotos(null)} />
      )}
    </>
  );
};
