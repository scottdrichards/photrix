import { Folder24Regular } from "@fluentui/react-icons";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Spinner } from "../../Spinner";
import { fetchFolders, type FolderSummary } from "../../api";
import css from "./Filter.module.css";
import { useFilter } from "./FilterContext";
import { useFilterScope } from "./useFilterScope";

/** The current folder, with no trailing slash, or undefined at the top. */
export const useCurrentFolder = () => useFilter().filter.path?.replace(/\/$/, "");

/**
 * The subfolders of the current folder, counted under every other active
 * filter. Loaded while the panel is closed too, so it opens already filled.
 */
export const useFolderList = () => {
  const currentPath = useCurrentFolder();
  const {
    ratingFilter,
    mediaTypeFilter,
    locationBounds,
    dateRange,
    peopleInImageFilter,
    faceClusterFilter,
    faceClusterMatchMode,
    faceAttributeFilter,
    cameraModelFilter,
    lensFilter,
  } = useFilterScope();
  const [folders, setFolders] = useState<FolderSummary[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    const abortController = new AbortController();

    const loadFolders = async () => {
      setLoading(true);
      try {
        const folderList = await fetchFolders({
          path: currentPath,
          signal: abortController.signal,
          ratingFilter,
          mediaTypeFilter,
          locationBounds,
          dateRange,
          peopleInImageFilter,
          faceClusterFilter,
          faceClusterMatchMode,
          faceAttributeFilter,
          cameraModelFilter,
          lensFilter,
        });
        setFolders(folderList);
      } catch (err) {
        if ((err as Error).name === "AbortError") return;
      } finally {
        if (!abortController.signal.aborted) {
          setLoading(false);
        }
      }
    };

    void loadFolders();
    return () => abortController.abort();
  }, [
    currentPath,
    ratingFilter,
    mediaTypeFilter,
    locationBounds,
    dateRange,
    peopleInImageFilter,
    faceClusterFilter,
    faceClusterMatchMode,
    faceAttributeFilter,
    cameraModelFilter,
    lensFilter,
  ]);

  return { folders, loading };
};

type FolderFilterPanelProps = {
  folders: FolderSummary[];
  loading: boolean;
  isFilterActive: boolean;
};

export const FolderFilterPanel = ({
  folders,
  loading,
  isFilterActive,
}: FolderFilterPanelProps) => {
  const { filter, setFilter } = useFilter();
  const currentPath = useCurrentFolder();
  const countFormatter = useMemo(() => new Intl.NumberFormat(), []);

  const breadcrumbs = useMemo(
    () => (currentPath ? currentPath.split("/") : []),
    [currentPath],
  );

  const handleFolderClick = useCallback(
    (folderName: string) => {
      const newPath = currentPath ? `${currentPath}/${folderName}` : folderName;
      setFilter({ path: `${newPath}/` });
    },
    [currentPath, setFilter],
  );

  const handleBreadcrumbClick = (index: number) => {
    const newPath = breadcrumbs.slice(0, index + 1).join("/");
    setFilter({ path: newPath ? `${newPath}/` : "" });
  };

  return (
    <div className={css.panelSection}>
      <div className={css.panelHeaderRow}>
        <h3>Folders</h3>
        <div className={css.panelHeaderActions}>
          <label className="switch-label">
            <input
              type="checkbox"
              role="switch"
              className="switch-track"
              checked={filter.includeSubfolders}
              onChange={(e) => setFilter({ includeSubfolders: e.target.checked })}
            />
            <span>Include subfolders</span>
          </label>
          {/* Feedback #180: same top-right Clear as the other filter panels. */}
          {isFilterActive ? (
            <button
              type="button"
              className="btn btn-sm btn-subtle"
              onClick={() => setFilter({ path: "", includeSubfolders: true })}
            >
              Clear
            </button>
          ) : null}
        </div>
      </div>
      {currentPath ? (
        <div className={css.breadcrumbRow}>
          <button className="btn btn-transparent" onClick={() => setFilter({ path: "" })}>
            Home
          </button>
          {breadcrumbs.map((part, index) => (
            <span key={index}>
              <span>/</span>
              <button
                className="btn btn-transparent"
                onClick={() => handleBreadcrumbClick(index)}
              >
                {part}
              </button>
            </span>
          ))}
        </div>
      ) : null}
      {loading ? (
        <Spinner size="small" label="Loading folders..." />
      ) : folders.length > 0 ? (
        <div className={css.folderGrid}>
          {folders.map((folder) => (
            <div
              key={folder.name}
              className={css.folderCard}
              onClick={() => handleFolderClick(folder.name)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  handleFolderClick(folder.name);
                }
              }}
              role="button"
              tabIndex={0}
            >
              <span className={css.folderIcon}>
                <Folder24Regular fontSize={20} />
              </span>
              <span>
                {folder.name}
                <span
                  className={css.folderCount}
                >{` (${countFormatter.format(folder.count)})`}</span>
              </span>
            </div>
          ))}
        </div>
      ) : (
        <small>No folders found.</small>
      )}
    </div>
  );
};
