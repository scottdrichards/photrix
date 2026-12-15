import { useEffect, useState, type ReactNode } from "react";
import { ArrowLeft24Regular, MoreHorizontal24Regular } from "@fluentui/react-icons";
import { usePopupMenu } from "./usePopupMenu";
import { viewerActions, type ViewerActionProps } from "./viewerActions";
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
 * rest in an overflow menu, all over a fade so they read on any photo. A
 * video's own settings (quality, captions, speed) are in its player instead.
 */
export const ViewerTopBar = ({ live, hidden, onMenuOpenChange, ...props }: Props) => {
  const [open, setOpen] = useState(false);
  const { anchorRef, menuRef, onMenuKeyDown } = usePopupMenu({
    page: open ? "main" : null,
    onClose: () => setOpen(false),
  });
  const actions = viewerActions(props);
  const share = actions.find((action) => action.id === "share");
  // A greyed-out row in a menu only adds noise (no faces found, say), so the
  // menu leaves out what can't be used right now.
  const inMenu = actions.filter((action) => action.id !== "share" && !action.disabled);

  useEffect(() => onMenuOpenChange(open), [open, onMenuOpenChange]);
  // Another item, or the controls hiding, closes the menu.
  useEffect(() => setOpen(false), [props.photo.path, hidden]);

  const choose = (run: () => void) => () => {
    setOpen(false);
    run();
  };

  return (
    <div ref={anchorRef} className={css.topBar} data-viewer-chrome inert={hidden}>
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
        onClick={() => setOpen(!open)}
      >
        <MoreHorizontal24Regular />
      </button>
      {open && (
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
        </div>
      )}
    </div>
  );
};
