import type { FilterState } from "./FilterContext";

/**
 * Which kinds of filter narrow the library right now, one flag per icon in
 * the filter bar. Search and sort aren't filters here: the search box shows
 * its own query, and sorting hides nothing.
 */
export const activeFilters = (filter: FilterState) => {
  const mediaType = filter.mediaTypeFilter ?? "all";
  return {
    folder: Boolean(filter.path?.replace(/\/$/, "")) || filter.includeSubfolders === false,
    mediaType: mediaType !== "all",
    // Both halves of the face filter: specific people picked, and/or a "photo
    // ready" attribute with no person selected. Either alone narrows results.
    faceCluster:
      (filter.faceClusterFilter ?? []).length > 0 ||
      (filter.faceAttributeFilter?.attributes.length ?? 0) > 0,
    people: (filter.peopleInImageFilter ?? []).length > 0,
    gear: (filter.cameraModelFilter ?? []).length > 0 || (filter.lensFilter ?? []).length > 0,
    // null is a real filter ("unrated"), so only undefined means off.
    rating: filter.ratingFilter !== undefined,
    date: filter.dateRange !== undefined,
    map: filter.locationBounds !== undefined,
  };
};

export const countActiveFilters = (filter: FilterState) =>
  Object.values(activeFilters(filter)).filter(Boolean).length;

/** The update that turns every filter in {@link activeFilters} off. */
export const CLEARED_FILTERS: Partial<FilterState> = {
  path: "",
  includeSubfolders: true,
  mediaTypeFilter: "all",
  faceClusterFilter: undefined,
  faceAttributeFilter: undefined,
  peopleInImageFilter: undefined,
  cameraModelFilter: undefined,
  lensFilter: undefined,
  ratingFilter: undefined,
  dateRange: undefined,
  locationBounds: undefined,
};
