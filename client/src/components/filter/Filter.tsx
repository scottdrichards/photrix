import {
  Calendar24Regular,
  Camera24Regular,
  Filmstrip24Regular,
  Filter24Regular,
  Folder24Regular,
  FolderMultiple24Regular,
  Image24Regular,
  Location24Regular,
  Person24Regular,
  ScanPerson24Regular,
  Star24Regular,
} from "@fluentui/react-icons";
import { Suspense, useEffect, useRef, useState } from "react";
import css from "./Filter.module.css";
import type { MediaTypeFilter } from "@photrix/filter-contract";
import { DateHistogram } from "./DateHistogram";
import { lazyPart } from "../../lazyPart";
import { useFilter } from "./FilterContext";
import { SuggestionFilterField } from "./SuggestionFilterField";
import { FaceFilterPanel } from "./FaceFilterPanel";
import { activeFilters, countActiveFilters } from "./activeFilters";
import { FilterPanelSlot } from "./FilterPanelSlot";
import { useSortSheetSlot } from "../../SortDockPortal";
import { FolderFilterPanel, useFolderList } from "./FolderFilterPanel";
import { RatingFilterPanel } from "./RatingFilterPanel";
import { useFilterScope } from "./useFilterScope";
import { useFloatingPanel } from "./useFloatingPanel";

// The map library is a sixth of the app's code and only this panel draws a map.
const { Part: MapFilter } = lazyPart("map filter", () =>
  import("../map/MapFilter").then((module) => module.MapFilter),
);

type FilterPanel =
  | "folders"
  | "mediaType"
  | "faceCluster"
  | "people"
  | "gear"
  | "rating"
  | "date"
  | "map";

const panelWidth = (panel: FilterPanel) => (panel === "map" ? 620 : 440);

const mediaTypeLabels: Record<MediaTypeFilter, string> = {
  all: "Photos and videos",
  photo: "Photos only",
  video: "Videos only",
  other: "Other files only",
};

export const Filter = () => {
  const filterBarRef = useRef<HTMLDivElement>(null);
  const { filter, setFilter } = useFilter();
  const scope = useFilterScope();
  // Feedback #130: on a narrow window the full row of filter icons has no
  // room to breathe (it used to just become a horizontally-scrolling strip,
  // easy to not notice at all). Collapsed behind a single toggle there
  // instead; on a wide window .filterCollapseToggle is hidden via CSS and
  // this is simply always true, so nothing changes for desktop.
  const [isBarOpen, setIsBarOpen] = useState(false);
  const setSortSheetSlot = useSortSheetSlot();
  const { activePanel, panelStyle, toggle } = useFloatingPanel<FilterPanel>(
    filterBarRef,
    panelWidth,
  );
  const folderList = useFolderList();
  const { peopleInImageFilter, cameraModelFilter, lensFilter } = scope;

  // Same outside-click-closes behavior as an individual filter panel, for
  // the collapsed (narrow-window) icon row itself.
  useEffect(() => {
    if (!isBarOpen) return;
    const handle = (e: MouseEvent) => {
      if (!filterBarRef.current?.contains(e.target as Node)) {
        setIsBarOpen(false);
      }
    };
    document.addEventListener("mousedown", handle);
    return () => document.removeEventListener("mousedown", handle);
  }, [isBarOpen]);

  const mediaType = filter.mediaTypeFilter ?? "all";
  const photoMediaVisible = mediaType === "all" || mediaType === "photo";
  const videoMediaVisible = mediaType === "all" || mediaType === "video";

  const active = activeFilters(filter);
  const isExpandToFolderActive = Boolean(filter.expandToFolder);

  // Feedback #190: with the row collapsed behind the Filters toggle, nothing
  // said a filter was on. One per lit icon, so the bubble and the row agree.
  const activeFilterCount = countActiveFilters(filter);

  // Feedback #181: a checkbox sub-panel instead of a cycle button, so going
  // straight to videos is one click rather than a heavy photos-only query
  // first. Both ticked is "all"; unticking the last remaining kind falls back
  // to "all" rather than an empty library.
  const handleMediaTypeToggle = (kind: "photo" | "video") => {
    const photo = kind === "photo" ? !photoMediaVisible : photoMediaVisible;
    const video = kind === "video" ? !videoMediaVisible : videoMediaVisible;
    const next: MediaTypeFilter = photo === video ? "all" : photo ? "photo" : "video";
    setFilter({ mediaTypeFilter: next });
  };

  const setListFilter =
    (key: "peopleInImageFilter" | "cameraModelFilter" | "lensFilter") =>
    (nextValues: string[]) =>
      setFilter({ [key]: nextValues });

  /** The parts every panel slot shares: which panel it opens, and its place. */
  const slot = (panel: FilterPanel) => ({
    isOpen: activePanel === panel,
    onClick: (trigger: HTMLButtonElement) => toggle(panel, trigger),
    panelStyle,
  });

  return (
    <div ref={filterBarRef} className={css.iconBar}>
      <button
        type="button"
        className={`btn btn-icon ${css.filterIconButton} ${css.filterCollapseToggle} ${isBarOpen ? "btn-primary" : "btn-subtle"}`}
        onClick={() => setIsBarOpen((current) => !current)}
        aria-expanded={isBarOpen}
        aria-label={
          activeFilterCount > 0 ? `Filters, ${activeFilterCount} active` : "Filters"
        }
        title={
          activeFilterCount > 0 ? `Filters (${activeFilterCount} active)` : "Filters"
        }
      >
        <Filter24Regular fontSize={20} />
        {activeFilterCount > 0 ? (
          <span className={css.filterCountBadge} aria-hidden="true">
            {activeFilterCount}
          </span>
        ) : null}
      </button>
      <div className={`${css.iconBarButtons} ${isBarOpen ? css.iconBarButtonsOpen : ""}`}>
        <FilterPanelSlot
          title="Folders"
          label="Folders filter"
          icon={<Folder24Regular fontSize={20} />}
          isActive={active.folder}
          {...slot("folders")}
        >
          <FolderFilterPanel {...folderList} isFilterActive={active.folder} />
        </FilterPanelSlot>

        <FilterPanelSlot
          title={`Media type: ${mediaTypeLabels[mediaType]}`}
          label="Media type filter"
          icon={
            <span className={css.mediaTypeIconStack} aria-hidden="true">
              <span
                className={`${css.mediaTypeGlyph} ${css.mediaTypePhotoGlyph} ${photoMediaVisible ? css.mediaTypeGlyphActive : css.mediaTypeGlyphInactive}`}
              >
                <Image24Regular fontSize={13} />
              </span>
              <span
                className={`${css.mediaTypeGlyph} ${css.mediaTypeVideoGlyph} ${videoMediaVisible ? css.mediaTypeGlyphActive : css.mediaTypeGlyphInactive}`}
              >
                <Filmstrip24Regular fontSize={13} />
              </span>
            </span>
          }
          isActive={active.mediaType}
          {...slot("mediaType")}
        >
          <div className={css.panelSection}>
            <div className={css.panelHeaderRow}>
              <h3>Media type</h3>
              {active.mediaType ? (
                <button
                  type="button"
                  className="btn btn-sm btn-subtle"
                  onClick={() => setFilter({ mediaTypeFilter: "all" })}
                >
                  Clear
                </button>
              ) : null}
            </div>
            <label className="switch-label">
              <input
                type="checkbox"
                checked={photoMediaVisible}
                onChange={() => handleMediaTypeToggle("photo")}
              />
              <span>Photos</span>
            </label>
            <label className="switch-label">
              <input
                type="checkbox"
                checked={videoMediaVisible}
                onChange={() => handleMediaTypeToggle("video")}
              />
              <span>Videos</span>
            </label>
          </div>
        </FilterPanelSlot>

        <FilterPanelSlot
          title="People face"
          label="People face filter"
          icon={<ScanPerson24Regular fontSize={20} />}
          isActive={active.faceCluster}
          {...slot("faceCluster")}
        >
          <FaceFilterPanel isActive />
        </FilterPanelSlot>

        <FilterPanelSlot
          title="People in image"
          label="People in image filter"
          icon={<Person24Regular fontSize={20} />}
          isActive={active.people}
          {...slot("people")}
        >
          <SuggestionFilterField
            {...scope}
            title="People in image"
            placeholder="Search names (e.g. Scott)"
            loadingLabel="Finding people..."
            field="personInImage"
            selectedValues={peopleInImageFilter}
            onSelectedValuesChange={setListFilter("peopleInImageFilter")}
            isActive
          />
        </FilterPanelSlot>

        <FilterPanelSlot
          title="Camera and lens"
          label="Camera and lens filter"
          icon={<Camera24Regular fontSize={20} />}
          isActive={active.gear}
          {...slot("gear")}
        >
          <SuggestionFilterField
            {...scope}
            title="Camera model"
            placeholder="Search camera model (e.g. R6 Mark II)"
            loadingLabel="Finding camera models..."
            field="cameraModel"
            selectedValues={cameraModelFilter}
            onSelectedValuesChange={setListFilter("cameraModelFilter")}
            isActive
          />
          <SuggestionFilterField
            {...scope}
            title="Lens model"
            placeholder="Search lens model (e.g. RF 24-70mm F2.8)"
            loadingLabel="Finding lenses..."
            field="lens"
            selectedValues={lensFilter}
            onSelectedValuesChange={setListFilter("lensFilter")}
            isActive
          />
        </FilterPanelSlot>

        <FilterPanelSlot
          title="Rating"
          label="Rating filter"
          icon={<Star24Regular fontSize={20} />}
          isActive={active.rating}
          {...slot("rating")}
        >
          <RatingFilterPanel />
        </FilterPanelSlot>

        <FilterPanelSlot
          title="Date"
          label="Date filter"
          icon={<Calendar24Regular fontSize={20} />}
          isActive={active.date}
          {...slot("date")}
        >
          <DateHistogram label="Date taken" />
        </FilterPanelSlot>

        <FilterPanelSlot
          title="Map"
          label="Map filter"
          icon={<Location24Regular fontSize={20} />}
          isActive={active.map}
          surfaceClassName={css.mapPanelSurface}
          {...slot("map")}
        >
          <Suspense fallback={null}>
            <MapFilter compact />
          </Suspense>
        </FilterPanelSlot>

        <FilterPanelSlot
          title="Expand to folder — include all files in folders containing a match"
          label="Expand to folder"
          icon={<FolderMultiple24Regular fontSize={20} />}
          isActive={isExpandToFolderActive}
          onClick={() => setFilter({ expandToFolder: !isExpandToFolderActive })}
        />

        {/* On phones the grid's sort control lives here rather than floating
            over the photos (see SortDockPortal). Empty, and hidden, anywhere
            the grid isn't showing one. */}
        <div ref={setSortSheetSlot} className={css.sortSheetSlot} />
      </div>
    </div>
  );
};
