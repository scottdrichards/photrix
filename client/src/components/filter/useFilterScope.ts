import { useMemo } from "react";
import { useFilter } from "./FilterContext";

/**
 * The current filter, shaped as the scope every count or suggestion query in
 * the filter bar narrows by. The optional lists default to stable empty
 * arrays, so an unset list doesn't re-run those queries on each render.
 */
export const useFilterScope = () => {
  const { filter } = useFilter();
  const { peopleInImageFilter, cameraModelFilter, lensFilter } = filter;

  const people = useMemo(() => peopleInImageFilter ?? [], [peopleInImageFilter]);
  const cameraModels = useMemo(() => cameraModelFilter ?? [], [cameraModelFilter]);
  const lenses = useMemo(() => lensFilter ?? [], [lensFilter]);

  return {
    includeSubfolders: filter.includeSubfolders,
    path: filter.path,
    ratingFilter: filter.ratingFilter,
    mediaTypeFilter: filter.mediaTypeFilter,
    locationBounds: filter.locationBounds,
    dateRange: filter.dateRange,
    peopleInImageFilter: people,
    cameraModelFilter: cameraModels,
    lensFilter: lenses,
    faceClusterFilter: filter.faceClusterFilter,
    faceClusterMatchMode: filter.faceClusterMatchMode,
    faceAttributeFilter: filter.faceAttributeFilter,
  };
};
