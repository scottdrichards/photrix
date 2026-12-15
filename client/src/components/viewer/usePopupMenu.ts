import { useEffect, useRef, type KeyboardEvent } from "react";

/**
 * What a small pop-up menu needs beyond its markup: focus on its first item
 * when it (or one of its pages) opens, closed by a press outside `anchorRef`
 * or by Escape, which hands focus back to the button that opened it and stops
 * there so the viewer behind stays open, and arrow keys to move between items.
 *
 * `page` is whatever names the page showing, so focus moves on a page change.
 */
export const usePopupMenu = ({
  page,
  onClose,
}: {
  /** null while the menu is closed. */
  page: string | null;
  onClose: () => void;
}) => {
  const anchorRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (page === null) return undefined;
    menuRef.current?.querySelector<HTMLElement>("[role^=menuitem]")?.focus();
    const onPointerDown = (e: PointerEvent) => {
      if (!anchorRef.current?.contains(e.target as Node)) onCloseRef.current();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [page]);

  const onMenuKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onCloseRef.current();
      anchorRef.current?.querySelector<HTMLElement>("[aria-haspopup=menu]")?.focus();
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const items = [
      ...(menuRef.current?.querySelectorAll<HTMLElement>(
        "[role^=menuitem]:not(:disabled)",
      ) ?? []),
    ];
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next =
      e.key === "ArrowDown"
        ? (at + 1) % items.length
        : (at - 1 + items.length) % items.length;
    items[next]?.focus();
  };

  return { anchorRef, menuRef, onMenuKeyDown };
};
