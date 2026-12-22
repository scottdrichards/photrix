import { useState, type FocusEvent, type PointerEvent } from "react";
import { Star24Filled, Star24Regular } from "@fluentui/react-icons";
import css from "./StarRating.module.css";

const STARS = [1, 2, 3, 4, 5] as const;

type StarRatingProps = {
  /** Current rating 1–5, or null/0/undefined for unrated. */
  value: number | null | undefined;
  /** Called with the new rating; clicking the current rating clears it (0). */
  onChange: (rating: number) => void;
  /** Pixel size of each star glyph. */
  size?: number;
  className?: string;
  /** Accessible label for the control group. */
  label?: string;
};

const starName = (star: number) => `${star} star${star === 1 ? "" : "s"}`;

/**
 * Two separate visual channels, so a hover never looks like a saved rating:
 * - the gold fill is the saved rating and only changes when `value` does;
 * - the outline is the preview: hovering (or keyboard-focusing) star N
 *   highlights the outlines of stars 1..N. When N is the saved rating, a click
 *   clears it, so the preview turns to the "clear" colour instead.
 * Touch has no hover, so touch pointers never set a preview: a tap just sets.
 */
export function StarRating({
  value,
  onChange,
  size = 22,
  className,
  label = "Star rating",
}: StarRatingProps) {
  const [preview, setPreview] = useState<number | null>(null);
  const current = typeof value === "number" && value > 0 ? value : 0;
  const clearing = preview !== null && preview === current;

  const handlePointerEnter = (star: number) => (e: PointerEvent<HTMLButtonElement>) => {
    if (e.pointerType !== "touch") setPreview(star);
  };
  const handleFocus = (star: number) => (e: FocusEvent<HTMLButtonElement>) => {
    // Only keyboard focus previews; a mouse click or a tap also focuses the
    // button, and that must not leave an outline behind.
    if (e.currentTarget.matches(":focus-visible")) setPreview(star);
  };

  return (
    <div
      className={className ? `${css.stars} ${className}` : css.stars}
      role="group"
      aria-label={label}
      onPointerLeave={() => setPreview(null)}
    >
      {STARS.map((star) => {
        const filled = star <= current;
        const previewed = preview !== null && star <= preview;
        const clears = star === current;
        return (
          <button
            key={star}
            type="button"
            className={css.star}
            data-filled={filled || undefined}
            data-preview={previewed ? (clearing ? "clear" : "set") : undefined}
            onClick={() => {
              // Clicking the star that already equals the rating clears it.
              onChange(clears ? 0 : star);
              // The new fill shows the result; drop the preview until the
              // pointer moves to another star, so the just-set star doesn't
              // immediately turn into a "clear" cue under the cursor.
              setPreview(null);
            }}
            onPointerEnter={handlePointerEnter(star)}
            onFocus={handleFocus(star)}
            onBlur={() => setPreview(null)}
            aria-label={starName(star)}
            aria-pressed={filled}
            title={clears ? `Clear rating (${starName(star)})` : `Rate ${starName(star)}`}
          >
            <span className={css.glyph} style={{ width: size, height: size }}>
              {filled && <Star24Filled fontSize={size} className={css.fill} />}
              <Star24Regular fontSize={size} className={css.outline} />
            </span>
          </button>
        );
      })}
    </div>
  );
}
