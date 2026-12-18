import {
  createContext,
  useContext,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

// Feedback #122/#123 put SortControl in the same floating dock as ViewToggle
// (see TopRailPortal), but that made the two boxes stack instead of sit in a
// row (each is its own block-level box; ViewToggle's own display:flex only
// governs its own children, not how it sits next to a sibling), and — a
// user comment, not a queue item — SortControl's clicks landed nowhere,
// since nothing in that chain set pointer-events back to `auto` for it.
// Anchoring it to its own dock, pinned to the bottom-right instead of
// bottom-center, sidesteps both: it never shares a box with ViewToggle, so
// there's no shared width to fight over, and its own CSS is free to set its
// own pointer-events without depending on a sibling's wrapper for it.
//
// On a phone that left two floating bars stacked at the bottom of the screen
// (sort above the Thumbnails/People switch), covering the grid. There the
// sort control moves into the Filters sheet instead (see Filter.tsx, which
// registers its slot with useSortSheetSlot), so only the switch floats.

/** Kept in step with the narrow-layout query in Filter.module.css. */
const SORT_IN_SHEET_QUERY = "(max-width: 720px)";

const sheetQuery = () =>
  typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia(SORT_IN_SHEET_QUERY)
    : null;

const subscribe = (onChange: () => void) => {
  const list = sheetQuery();
  list?.addEventListener?.("change", onChange);
  return () => list?.removeEventListener?.("change", onChange);
};

const useNarrowScreen = (): boolean =>
  useSyncExternalStore(
    subscribe,
    () => sheetQuery()?.matches ?? false,
    () => false,
  );

type SortDockContextValue = {
  dockHost: HTMLElement | null;
  sheetHost: HTMLElement | null;
  setSheetHost: (host: HTMLElement | null) => void;
};

const SortDockContext = createContext<SortDockContextValue>({
  dockHost: null,
  sheetHost: null,
  setSheetHost: () => {},
});

type SortDockProviderProps = {
  host: HTMLElement | null;
  children: ReactNode;
};

export const SortDockProvider = ({ host, children }: SortDockProviderProps) => {
  const [sheetHost, setSheetHost] = useState<HTMLElement | null>(null);
  return (
    <SortDockContext.Provider value={{ dockHost: host, sheetHost, setSheetHost }}>
      {children}
    </SortDockContext.Provider>
  );
};

/** Ref callback for the slot inside the Filters sheet that holds sort on phones. */
export const useSortSheetSlot = () => useContext(SortDockContext).setSheetHost;

export const SortDockPortal = ({ children }: { children: ReactNode }) => {
  const { dockHost, sheetHost } = useContext(SortDockContext);
  const narrow = useNarrowScreen();
  const host = narrow && sheetHost ? sheetHost : dockHost;
  return host ? createPortal(children, host) : null;
};
