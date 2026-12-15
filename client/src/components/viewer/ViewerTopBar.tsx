import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import {
  ArrowLeft24Regular,
  Checkmark20Regular,
  ChevronLeft20Regular,
  ChevronRight20Regular,
  MoreHorizontal24Regular,
} from "@fluentui/react-icons";
import { qualityChoices, viewerActions, type ViewerActionProps } from "./viewerActions";
import css from "./FullscreenViewer.module.css";

type Props = ViewerActionProps & {
  /** The live-photo toggle, for a still with a motion clip. */
  live?: { showing: boolean; onToggle: () => void; icon: ReactNode };
  hidden: boolean;
  onMenuOpenChange: (open: boolean) => void;
};

/**
 * The viewer's controls on a phone, laid out the way phone photo apps do it:
 * back on the left, the one or two actions used most on the right, and the
 * rest in an overflow menu, all over a fade so they read on any photo.
 */
export const ViewerTopBar = ({ live, hidden, onMenuOpenChange, ...props }: Props) => {
  const [menu, setMenu] = useState<"closed" | "main" | "quality">("closed");
  const barRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const actions = viewerActions(props);
  const share = actions.find((action) => action.id === "share");
  // A greyed-out row in a menu only adds noise (no faces found, say), so the
  // menu leaves out what can't be used right now.
  const inMenu = actions.filter((action) => action.id !== "share" && !action.disabled);
  const qualities = qualityChoices(props);
  const currentQuality = qualities?.find(
    (choice) => choice.value === props.video.manualLevel,
  );

  const open = menu !== "closed";
  useEffect(() => onMenuOpenChange(open), [open, onMenuOpenChange]);
  // Another item, or the controls hiding, closes the menu.
  useEffect(() => setMenu("closed"), [props.photo.path, hidden]);

  // Focus the first item when the menu (or its quality page) opens, and close
  // it on a press anywhere outside the bar.
  useEffect(() => {
    if (!open) return undefined;
    menuRef.current?.querySelector<HTMLElement>("[role^=menuitem]")?.focus();
    const onPointerDown = (e: PointerEvent) => {
      if (!barRef.current?.contains(e.target as Node)) setMenu("closed");
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [open, menu]);

  const onMenuKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      // Close the menu, not the viewer behind it.
      e.preventDefault();
      e.stopPropagation();
      setMenu("closed");
      barRef.current?.querySelector<HTMLElement>("[aria-haspopup=menu]")?.focus();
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

  const choose = (run: () => void) => () => {
    setMenu("closed");
    run();
  };

  return (
    <div ref={barRef} className={css.topBar} data-viewer-chrome inert={hidden}>
      <button
        type="button"
        className={css.barButton}
        onClick={props.onClose}
        aria-label="Close"
        title="Close"
      >
        <ArrowLeft24Regular />
      </button>
      <span className={css.topBarSpacer} />
      {live && (
        <button
          type="button"
          className={css.barButton}
          onClick={live.onToggle}
          aria-pressed={live.showing}
          aria-label={live.showing ? "Show photo" : "Play live photo"}
          title={live.showing ? "Show photo" : "Play live photo"}
        >
          {live.icon}
        </button>
      )}
      {share && (
        <button
          type="button"
          className={css.barButton}
          onClick={share.onClick}
          aria-label={share.label}
          title={share.label}
        >
          {share.icon}
        </button>
      )}
      <button
        type="button"
        className={css.barButton}
        aria-label="More options"
        title="More options"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setMenu(open ? "closed" : "main")}
      >
        <MoreHorizontal24Regular />
      </button>
      {menu === "main" && (
        // eslint-disable-next-line jsx-a11y/interactive-supports-focus
        <div
          ref={menuRef}
          className={css.menu}
          role="menu"
          aria-label="More options"
          onKeyDown={onMenuKeyDown}
        >
          {inMenu.map((action) => (
            <button
              key={action.id}
              type="button"
              role="menuitem"
              className={css.menuItem}
              onClick={choose(action.onClick)}
              disabled={action.disabled}
              data-active={action.active || action.pressed || undefined}
            >
              {action.icon}
              <span>{action.menuLabel}</span>
            </button>
          ))}
          {qualities && (
            <button
              type="button"
              role="menuitem"
              className={css.menuItem}
              aria-haspopup="menu"
              onClick={() => setMenu("quality")}
            >
              <span className={css.menuIconSpacer} aria-hidden="true" />
              <span>Quality</span>
              <span className={css.menuItemDetail}>{currentQuality?.label}</span>
              <ChevronRight20Regular />
            </button>
          )}
        </div>
      )}
      {menu === "quality" && qualities && (
        // eslint-disable-next-line jsx-a11y/interactive-supports-focus
        <div
          ref={menuRef}
          className={css.menu}
          role="menu"
          aria-label="Video quality"
          onKeyDown={onMenuKeyDown}
        >
          <button
            type="button"
            role="menuitem"
            className={css.menuItem}
            onClick={() => setMenu("main")}
          >
            <ChevronLeft20Regular />
            <span>Quality</span>
          </button>
          <div className={css.menuDivider} role="separator" />
          {qualities.map((choice) => (
            <button
              key={choice.value}
              type="button"
              role="menuitemradio"
              aria-checked={choice.value === props.video.manualLevel}
              className={css.menuItem}
              onClick={choose(() => props.video.chooseLevel(choice.value))}
            >
              <span className={css.menuIconSpacer} aria-hidden="true">
                {choice.value === props.video.manualLevel && <Checkmark20Regular />}
              </span>
              <span>{choice.label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
};
