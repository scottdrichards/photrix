import { Star24Regular } from "@fluentui/react-icons";
import { useEffect, useMemo, useState } from "react";
import { Spinner } from "../../Spinner";
import { fetchSuggestionsWithCounts } from "../../api";
import css from "./Filter.module.css";
import { useFilter } from "./FilterContext";
import { OptionListWithCounts } from "./OptionListWithCounts";
import { useFilterScope } from "./useFilterScope";

const STARS = [1, 2, 3, 4, 5];

/** How many items carry each star rating under every other active filter. */
const useRatingCounts = () => {
  const {
    includeSubfolders,
    path,
    mediaTypeFilter,
    locationBounds,
    dateRange,
    peopleInImageFilter,
    faceClusterFilter,
    faceClusterMatchMode,
    faceAttributeFilter,
    cameraModelFilter,
    lensFilter,
  } = useFilterScope();
  const [counts, setCounts] = useState<Record<number, number>>({});
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    const abortController = new AbortController();
    const timeoutId = window.setTimeout(async () => {
      setLoading(true);
      try {
        const result = await fetchSuggestionsWithCounts({
          field: "rating",
          q: "",
          allowBlankQuery: true,
          includeCounts: true,
          limit: 5,
          includeSubfolders,
          path,
          ratingFilter: null,
          mediaTypeFilter,
          locationBounds,
          dateRange,
          peopleInImageFilter,
          faceClusterFilter,
          faceClusterMatchMode,
          faceAttributeFilter,
          cameraModelFilter,
          lensFilter,
          signal: abortController.signal,
        });

        const nextCounts = result.reduce<Record<number, number>>((acc, suggestion) => {
          const rating = Number.parseInt(suggestion.value, 10);
          if (Number.isFinite(rating) && rating >= 1 && rating <= 5) {
            acc[rating] = suggestion.count;
          }
          return acc;
        }, {});
        setCounts(nextCounts);
      } catch (error) {
        if ((error as Error).name === "AbortError") {
          return;
        }
        setCounts({});
      } finally {
        if (!abortController.signal.aborted) {
          setLoading(false);
        }
      }
    }, 200);

    return () => {
      window.clearTimeout(timeoutId);
      abortController.abort();
    };
  }, [
    includeSubfolders,
    path,
    mediaTypeFilter,
    locationBounds,
    dateRange,
    peopleInImageFilter,
    faceClusterFilter,
    faceClusterMatchMode,
    faceAttributeFilter,
    cameraModelFilter,
    lensFilter,
  ]);

  return { counts, loading };
};

export const RatingFilterPanel = () => {
  const { filter, setFilter } = useFilter();
  const { ratingFilter } = filter;
  const ratingValue = ratingFilter?.rating ?? null;
  const ratingAtLeast = ratingFilter?.atLeast ?? true;
  const { counts, loading } = useRatingCounts();

  const clearRating = () => {
    setFilter((prev) => {
      const { ratingFilter: _ratingFilter, ...rest } = prev;
      return rest;
    });
  };

  const handleRatingClick = (star: number) => {
    if (ratingValue === star) {
      clearRating();
      return;
    }
    setFilter({ ratingFilter: { rating: star, atLeast: ratingAtLeast } });
  };

  const options = useMemo(
    () =>
      [...STARS].reverse().map((star) => ({
        key: String(star),
        label: `${"★".repeat(star)}${"☆".repeat(5 - star)}`,
        count: counts[star] ?? 0,
        selected: ratingValue === star,
      })),
    [counts, ratingValue],
  );

  return (
    <div className={css.panelSection}>
      <h3>Rating</h3>
      <div className={css.ratingFilter}>
        {STARS.map((star) => (
          <button
            key={star}
            className={css.starButton}
            onClick={() => handleRatingClick(star)}
            title={`${star} star${star > 1 ? "s" : ""}`}
          >
            {ratingValue !== null && star <= ratingValue ? (
              <Star24Regular fontSize={24} primaryFill="currentColor" />
            ) : (
              <Star24Regular fontSize={24} />
            )}
          </button>
        ))}
        {ratingFilter ? (
          <button
            title={ratingAtLeast ? "At least this rating" : "Exactly this rating"}
            className={`btn btn-sm ${css.atLeastButton} ${ratingAtLeast ? "btn-primary" : "btn-subtle"}`}
            onClick={() =>
              setFilter({
                ratingFilter: { ...ratingFilter, atLeast: !ratingFilter.atLeast },
              })
            }
          >
            ≥
          </button>
        ) : null}
        {ratingFilter ? (
          <button className="btn btn-sm btn-subtle" onClick={clearRating}>
            Clear
          </button>
        ) : null}
      </div>
      {loading ? <Spinner size="tiny" label="Loading rating counts..." /> : null}
      <OptionListWithCounts
        options={options}
        onSelect={(optionKey) => {
          const selectedStar = Number.parseInt(optionKey, 10);
          if (Number.isFinite(selectedStar)) {
            handleRatingClick(selectedStar);
          }
        }}
      />
    </div>
  );
};
