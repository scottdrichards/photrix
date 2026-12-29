import {
  createContext,
  useContext,
  useState,
  useMemo,
  useCallback,
  type ReactNode,
} from "react";
import type { ClientFilterState } from "@photrix/filter-contract";
import { createFilterStateFromUrl, createInterpretationFromUrl } from "../../filterUrlState";
import type { ActiveInterpretation } from "../../searchInterpretation";
export type { MediaTypeFilter } from "@photrix/filter-contract";

/**
 * null values means "find items with no value for this field".
 */
export type FilterState = ClientFilterState;

type FilterContextValue = {
  filter: FilterState;
  setFilter: (
    update: Partial<FilterState> | ((prev: FilterState) => FilterState),
  ) => void;
  /**
   * The typed search behind some of the filters, which the search bar shows as
   * chips. Beside the filter rather than in it: changing it alone re-runs nothing.
   */
  interpretation: ActiveInterpretation | null;
  setInterpretation: (next: ActiveInterpretation | null) => void;
};

const FilterContext = createContext<FilterContextValue | null>(null);

export const useFilter = () => {
  const context = useContext(FilterContext);
  if (!context) {
    throw new Error("useFilterContext must be used within a FilterProvider");
  }
  return context;
};

/**
 * The filter context, or null outside a FilterProvider: for components that
 * offer filter shortcuts but must also render standalone (the viewer's tests).
 */
export const useOptionalFilter = () => useContext(FilterContext);

const createInitialFilterFromURL = (): FilterState => {
  return {
    mediaTypeFilter: "all",
    ...createFilterStateFromUrl(window.location),
  };
};

type FilterProviderProps = {
  children: ReactNode;
};

export const FilterProvider = ({ children }: FilterProviderProps) => {
  const [filter, setFilterState] = useState<FilterState>(createInitialFilterFromURL);

  type SetFilterUpdate = Partial<FilterState> | ((prev: FilterState) => FilterState);
  const setFilter = useCallback((update: SetFilterUpdate) => {
    setFilterState((prev) =>
      typeof update === "function" ? update(prev) : { ...prev, ...update },
    );
  }, []);

  const [interpretation, setInterpretation] = useState<ActiveInterpretation | null>(() =>
    createInterpretationFromUrl(window.location),
  );

  const value = useMemo(
    () => ({ filter, setFilter, interpretation, setInterpretation }),
    [filter, setFilter, interpretation],
  );

  return <FilterContext.Provider value={value}>{children}</FilterContext.Provider>;
};
