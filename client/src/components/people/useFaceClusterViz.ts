import { useEffect, useRef, useState } from "react";
import { fetchFaceClustersPCA, type FaceClusterPCAPoint } from "../../api";

/**
 * The 3D face-embedding view's data: `points` is null while it's closed. Each
 * `show` aborts the previous load, so a quick refocus never shows stale points.
 */
export const useFaceClusterViz = () => {
  const [points, setPoints] = useState<FaceClusterPCAPoint[] | null>(null);
  const [loading, setLoading] = useState(false);
  const requestRef = useRef<AbortController | null>(null);

  useEffect(() => () => requestRef.current?.abort(), []);

  /** Load the overview, or one cluster's neighbourhood when given its id. */
  const show = (clusterId?: string) => {
    requestRef.current?.abort();
    const abortController = new AbortController();
    requestRef.current = abortController;
    setLoading(true);
    fetchFaceClustersPCA({ clusterId, signal: abortController.signal })
      .then((next) => {
        if (!abortController.signal.aborted) setPoints(next);
      })
      .catch((err) => {
        if (err.name === "AbortError") return;
        console.error("Failed to load face PCA:", err);
      })
      .finally(() => {
        if (requestRef.current === abortController) {
          requestRef.current = null;
          setLoading(false);
        }
      });
  };

  const close = () => {
    requestRef.current?.abort();
    requestRef.current = null;
    setLoading(false);
    setPoints(null);
  };

  return { points, loading, show, close };
};
