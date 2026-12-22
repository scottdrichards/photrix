import css from "./NoGoodMatchNotice.module.css";

type NoGoodMatchNoticeProps = {
  query: string;
  /** How many results are showing. */
  shown: number;
  /** Only the closest few came back; offer the rest. */
  closestOnly: boolean;
  onShowAll: () => void;
};

/**
 * Shown above a search's results when nothing really matched: semantic search
 * always ranks the whole library, so without this a nonsense query looked like
 * it found two dozen photos.
 */
export const NoGoodMatchNotice = ({
  query,
  shown,
  closestOnly,
  onShowAll,
}: NoGoodMatchNoticeProps) => (
  <div className={css.notice} role="status" data-testid="no-good-match">
    <div className={css.text}>
      <strong>No good matches for “{query}”.</strong>{" "}
      {closestOnly
        ? shown === 1
          ? "This is the closest result."
          : `These are the ${shown} closest results.`
        : "Showing every result anyway."}
    </div>
    {closestOnly && (
      <button type="button" className="btn btn-subtle" onClick={onShowAll}>
        Show all results
      </button>
    )}
  </div>
);
