import { useEffect, useMemo, useState } from "react";
import type {
  ClientFilterState,
  GeoBoundsLike as GeoBounds,
} from "@photrix/filter-contract";
import { fetchGeotaggedPhotos, type GeoPoint } from "../../api";

/**
 * Bucket size, in degrees, for the clustering the server does.
 *
 * Sized off the visible span so a bucket stays a fixed fraction of the view
 * rather than a fixed distance on the ground: pins then read the same whether
 * the map shows a city block or a continent.
 *
 * With no bounds the whole world is on screen, so the span is the world's. That
 * case used to send no bucket at all, leaving the server on its ~2 m default —
 * which turned an unfiltered root load into 18k pins and ~4 MB of JSON for a map
 * on which they all overlapped anyway.
 */
const clusterSizeForBounds = (bounds: GeoBounds | undefined) => {
  const latSpan = bounds ? Math.abs(bounds.north - bounds.south) : 180;
  const lonSpan = bounds ? Math.abs(bounds.east - bounds.west) : 360;
  const targetCells = 400_000;
  const cellSize = Math.max(latSpan, lonSpan, 1e-9) / Math.sqrt(targetCells);
  return Math.max(cellSize, 0.00000001);
};

/**
 * The map's pins for the current filter and visible bounds, refetched (and the
 * previous request cancelled) whenever either changes.
 */
export const useGeotaggedPoints = (
  filter: ClientFilterState,
  normalizedLocationBounds: GeoBounds | undefined,
) => {
  const [points, setPoints] = useState<GeoPoint[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [totalPins, setTotalPins] = useState(0);
  const [truncated, setTruncated] = useState(false);

  useEffect(() => {
    const controller = new AbortController();

    const loadPoints = async () => {
      setLoading(true);
      setError(null);
      try {
        const result = await fetchGeotaggedPhotos({
          ...filter,
          locationBounds: normalizedLocationBounds,
          clusterSize: clusterSizeForBounds(normalizedLocationBounds),
          signal: controller.signal,
        });
        setPoints(result.points);
        setTotalPins(result.total);
        setTruncated(result.truncated);
      } catch (err) {
        if ((err as Error).name === "AbortError") {
          return;
        }
        setError((err as Error).message ?? "Failed to load map data");
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      }
    };

    loadPoints();

    return () => controller.abort();
  }, [filter, normalizedLocationBounds]);

  const pinSummary = useMemo(() => {
    const displayed = points.length;
    if (typeof totalPins === "number") {
      return truncated
        ? `${displayed} of ${totalPins} pins (limited)`
        : `${displayed} of ${totalPins} pins`;
    }
    return `${displayed} pins`;
  }, [points.length, totalPins, truncated]);

  return { points, loading, error, truncated, pinSummary };
};
