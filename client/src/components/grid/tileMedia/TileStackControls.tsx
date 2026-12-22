import { ImageStackRegular, MoreHorizontalRegular } from "@fluentui/react-icons";
import { buildMomentClusterPreviewUrl } from "../../../api";
import css from "../ThumbnailTile.module.css";

type TileStackControlsProps = {
  /** A couple of the cluster's other members, to peek out from behind the tile. */
  stackPreviewPaths: readonly string[];
  /** The tile is a collapsed moment stack. */
  isStack: boolean;
  /** The tile is one member of a stack the user expanded. */
  isRestackable: boolean;
  stackCount: number | undefined;
  restackCount: number | undefined;
  onToggleStack: (() => void) | undefined;
  onOpenStackActions: (() => void) | undefined;
};

/**
 * Click and Enter/Space handlers for a span acting as a button inside the tile.
 * Both stop propagation: the tile is itself a button, and without this the
 * press would also select or open the photo.
 */
const activate = (action: (() => void) | undefined) => ({
  onClick: (event: React.MouseEvent) => {
    event.stopPropagation();
    action?.();
  },
  onKeyDown: (event: React.KeyboardEvent) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    event.stopPropagation();
    action?.();
  },
});

/** The peeking photos, expand target and stack badges of a moment-stack tile. */
export const TileStackControls: React.FC<TileStackControlsProps> = ({
  stackPreviewPaths,
  isStack,
  isRestackable,
  stackCount,
  restackCount,
  onToggleStack,
  onOpenStackActions,
}) => (
  <>
    {stackPreviewPaths.length > 0 ? (
      // Purely decorative (the badge already carries the accessible
      // "N photos" label) — a couple of the cluster's other members
      // peeking out from a corner, fanned/rotated, so the collapsed tile
      // reads as a physical stack of photos. Rendered before (i.e. below,
      // in default paint order) the main image content, then lifted above
      // it with z-index — see .stackPreviewPeek's comment for why that's
      // necessary rather than actually layering behind.
      <span className={css.stackPreviewPeeks} aria-hidden="true">
        {stackPreviewPaths.slice(0, 2).map((path, index) => (
          <img
            key={path}
            src={buildMomentClusterPreviewUrl(path)}
            alt=""
            loading="lazy"
            className={css.stackPreviewPeek}
            style={
              {
                "--peek-index": index,
              } as React.CSSProperties
            }
          />
        ))}
      </span>
    ) : null}
    {isStack ? (
      // Primary expand action, bottom-right — clicking the stack itself
      // (where the peeking preview photos are) opens it, rather than a
      // small top-right icon (see feedback #81). Always rendered when this
      // tile is a stack, even without preview-peek images to sit over, so
      // the click/keyboard target exists unconditionally.
      // 2026-09-10: dropped the icon+count chip that used to render here —
      // the stack of peeking photos (.stackPreviewPeeks, below) is the
      // whole visual now, this is just its invisible hit/focus target, and
      // .stackPreviewPeek's hover/focus rule (keyed off this element via
      // :has()) fans the peeks out a bit as the "clickable" cue instead of
      // a badge.
      <span
        className={css.stackExpandControl}
        role="button"
        tabIndex={0}
        aria-label={`${stackCount} photos of this moment — show separately`}
        title={`${stackCount} photos of this moment — click to show separately`}
        {...activate(onToggleStack)}
      />
    ) : null}
    {isStack || isRestackable ? (
      <span className={css.stackControls}>
        {isRestackable ? (
          // Collapsing a stack keeps its previous top-right icon-only
          // affordance ("as before" — feedback #81 only asked to move the
          // *expand* trigger, not this one).
          <span
            className={css.stackBadge}
            role="button"
            tabIndex={0}
            aria-label={`Restack these ${restackCount} photos`}
            title="Restack these photos back into one tile"
            {...activate(onToggleStack)}
          >
            <ImageStackRegular fontSize={14} />
          </span>
        ) : null}
        <span
          className={css.stackActionsBadge}
          role="button"
          tabIndex={0}
          aria-label="More stack options — unstack permanently or change which photo is shown"
          title="More stack options"
          {...activate(onOpenStackActions)}
        >
          <MoreHorizontalRegular fontSize={14} />
        </span>
      </span>
    ) : null}
  </>
);
