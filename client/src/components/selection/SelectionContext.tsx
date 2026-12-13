import { createContext, useCallback, useContext, useMemo, useState, ReactNode, useEffect, useRef } from "react";
import type { PhotoItem } from "../../api";
import { photoViewTransitionName, runWithViewTransition } from "../viewTransition";

export type PhotoMetadataOverride = {
  rating?: number | null;
  tags?: string[];
  description?: string | null;
};

type SelectionContextValue = {
  items: PhotoItem[];
  /** The open photo's path, even while it can't be resolved to an item yet. */
  selectedPath: string | null;
  selected: PhotoItem | null;
  setSelected: (photo: PhotoItem | null) => void;
  /**
   * Selects (or clears, given `null`) by path rather than a `PhotoItem`
   * object, and skips the view-transition morph `setSelected` does — there
   * is no origin tile to animate from when the URL itself is the trigger
   * (initial load with `?preview=`, or browser back/forward). See
   * useSyncUrlWithFilter's `previewPath` (feedback #120).
   *
   * `item` is that photo fetched on its own, for a path the loaded items
   * don't contain (a deep link): the viewer shows it until, and unless, the
   * grid's own copy arrives.
   */
  selectByPath: (path: string | null, item?: PhotoItem) => void;
  setItems: (items: PhotoItem[]) => void;
  selectNext: () => void;
  selectPrevious: () => void;
  selectionMode: boolean;
  checkedPaths: Set<string>;
  enterSelectionMode: () => void;
  exitSelectionMode: () => void;
  toggleChecked: (photo: PhotoItem) => void;
  /**
   * Optimistically merges a tagging patch (rating/tags) onto the given paths.
   * Overrides are kept in a side map so they survive the grid re-pushing its
   * item list (e.g. on pagination) until the next full refetch reflects them.
   */
  applyMetadataOverride: (paths: string[], patch: PhotoMetadataOverride) => void;
};

const SelectionContext = createContext<SelectionContextValue | null>(null);

export const useSelectionContext = (): SelectionContextValue => {
  const ctx = useContext(SelectionContext);
  if (!ctx) {
    throw new Error("useSelectionContext must be used within a SelectionProvider");
  }
  return ctx;
};

export const SelectionProvider = ({ children }: { children: ReactNode }) => {
  const [rawItems, setRawItems] = useState<PhotoItem[]>([]);
  const [overrides, setOverrides] = useState<Record<string, PhotoMetadataOverride>>({});
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [standalone, setStandalone] = useState<PhotoItem | null>(null);
  const [selectionMode, setSelectionMode] = useState(false);
  const [checkedPaths, setCheckedPaths] = useState<Set<string>>(new Set());

  // Merge any optimistic tagging overrides onto the grid-provided items so the
  // viewer/tiles reflect edits immediately without waiting for a refetch.
  const items = useMemo(() => {
    if (Object.keys(overrides).length === 0) return rawItems;
    return rawItems.map((item) => {
      const override = overrides[item.path];
      if (!override) return item;
      return { ...item, metadata: { ...item.metadata, ...override } };
    });
  }, [rawItems, overrides]);

  const setItems = useCallback((next: PhotoItem[]) => {
    setRawItems(next);
  }, []);

  const applyMetadataOverride = useCallback(
    (paths: string[], patch: PhotoMetadataOverride) => {
      if (paths.length === 0) return;
      setOverrides((prev) => {
        const next = { ...prev };
        for (const path of paths) {
          next[path] = { ...next[path], ...patch };
        }
        return next;
      });
    },
    [],
  );

  const selected = useMemo(() => {
    if (!selectedPath) return null;
    const fromItems = items.find((item) => item.path === selectedPath);
    if (fromItems) return fromItems;
    if (standalone?.path !== selectedPath) return null;
    const override = overrides[standalone.path];
    return override ? { ...standalone, metadata: { ...standalone.metadata, ...override } } : standalone;
  }, [items, selectedPath, standalone, overrides]);

  // Wrapped in a View Transition so opening a photo/video (a tile becoming
  // the fullscreen viewer's media) or closing it (the reverse) animates the
  // shared element expanding/collapsing into place instead of a hard cut —
  // see components/viewTransition.ts and FullscreenViewer's use of the same
  // per-photo name on its media element.
  // Only the photo being opened or closed takes part in the transition (see
  // runWithViewTransition): on close that is the one still selected.
  const selectedPathRef = useRef(selectedPath);
  useEffect(() => {
    selectedPathRef.current = selectedPath;
  }, [selectedPath]);
  const setSelected = useCallback((photo: PhotoItem | null) => {
    const morphing = photo?.path ?? selectedPathRef.current;
    runWithViewTransition(
      () => setSelectedPath(photo?.path ?? null),
      morphing ? photoViewTransitionName(morphing) : undefined,
    );
  }, []);

  const selectByPath = useCallback((path: string | null, item?: PhotoItem) => {
    setSelectedPath(path);
    if (item) setStandalone(item);
  }, []);

  const selectNext = useCallback(() => {
    if (!selectedPath) return;
    const index = items.findIndex((item) => item.path === selectedPath);
    if (index === -1 || index >= items.length - 1) return;
    setSelectedPath(items[index + 1].path);
  }, [items, selectedPath]);

  const selectPrevious = useCallback(() => {
    if (!selectedPath) return;
    const index = items.findIndex((item) => item.path === selectedPath);
    if (index <= 0) return;
    setSelectedPath(items[index - 1].path);
  }, [items, selectedPath]);

  const enterSelectionMode = useCallback(() => {
    setSelectionMode(true);
  }, []);

  const exitSelectionMode = useCallback(() => {
    setSelectionMode(false);
    setCheckedPaths(new Set());
  }, []);

  const toggleChecked = useCallback((photo: PhotoItem) => {
    setCheckedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(photo.path)) {
        next.delete(photo.path);
      } else {
        next.add(photo.path);
      }
      return next;
    });
  }, []);

  const value = useMemo(
    () => ({
      items,
      selectedPath,
      selected,
      setSelected,
      selectByPath,
      setItems,
      selectNext,
      selectPrevious,
      selectionMode,
      checkedPaths,
      enterSelectionMode,
      exitSelectionMode,
      toggleChecked,
      applyMetadataOverride,
    }),
    [
      items,
      selectedPath,
      selected,
      setSelected,
      selectByPath,
      setItems,
      selectNext,
      selectPrevious,
      selectionMode,
      checkedPaths,
      enterSelectionMode,
      exitSelectionMode,
      toggleChecked,
      applyMetadataOverride,
    ],
  );

  return <SelectionContext.Provider value={value}>{children}</SelectionContext.Provider>;
};
