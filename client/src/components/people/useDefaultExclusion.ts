import { useEffect, useState } from "react";
import { fetchDefaultExclusionFilter, setDefaultExclusionFilter } from "../../api";

const numericPersonId = (clusterId: string) => Number(clusterId.replace(/^person-/, ""));

/**
 * Feedback #95: which person (if any) is the standing default exclusion.
 * Loaded once; a numeric faceCluster id is the only shape this UI writes,
 * even though the server-side setting can hold any FilterElement.
 */
export const useDefaultExclusion = (readOnly: boolean) => {
  // `null` means none set, `undefined` means "not loaded yet".
  const [personId, setPersonId] = useState<number | null | undefined>(undefined);

  useEffect(() => {
    if (readOnly) return;
    fetchDefaultExclusionFilter()
      .then((f) => {
        const id = f && typeof f.faceCluster === "number" ? f.faceCluster : null;
        setPersonId(id);
      })
      .catch(() => setPersonId(null));
  }, [readOnly]);

  const isExcluded = (clusterId: string) => personId === numericPersonId(clusterId);

  const toggle = async (clusterId: string) => {
    const numericId = numericPersonId(clusterId);
    if (!Number.isFinite(numericId)) return;
    const currentlyExcluded = personId === numericId;
    try {
      await setDefaultExclusionFilter(
        currentlyExcluded ? null : { faceCluster: numericId },
      );
      setPersonId(currentlyExcluded ? null : numericId);
    } catch (err) {
      console.error("Failed to toggle default exclusion:", err);
    }
  };

  return { isExcluded, toggle };
};
