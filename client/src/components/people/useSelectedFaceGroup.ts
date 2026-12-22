import { useEffect, useRef, useState, type RefObject } from "react";
import { fetchClusterDetail } from "../../api";
import type { PeopleSelection } from "../../filterUrlState";
import type { SelectedFaceGroup } from "./PersonDetail";

/** The library filter the group's faces are narrowed by. */
type ClusterFilter = Omit<
  Parameters<typeof fetchClusterDetail>[0],
  "clusterId" | "exactCluster" | "signal"
>;

type Navigate = (next: PeopleSelection, options?: { replace?: boolean }) => void;

/**
 * The match group named by the URL inside an open person: its faces under the
 * current filter. A group that no longer exists drops back to the person.
 */
export const useSelectedFaceGroup = (
  personId: string | null,
  groupId: string | null,
  filter: ClusterFilter,
  onNavigateRef: RefObject<Navigate>,
) => {
  const [group, setGroup] = useState<SelectedFaceGroup | null>(null);
  const [loading, setLoading] = useState(false);
  const requestRef = useRef<AbortController | null>(null);

  useEffect(() => () => requestRef.current?.abort(), []);

  // Load the match group named by the URL. Re-runs on filter changes so the
  // group's faces never outlive the filter they were fetched under.
  useEffect(() => {
    requestRef.current?.abort();
    requestRef.current = null;

    if (!personId || !groupId) {
      setGroup(null);
      setLoading(false);
      return;
    }

    const abortController = new AbortController();
    requestRef.current = abortController;
    setGroup({ id: groupId, faces: [] });
    setLoading(true);

    fetchClusterDetail({
      clusterId: groupId,
      exactCluster: true,
      signal: abortController.signal,
      ...filter,
    })
      .then((result) => {
        if (abortController.signal.aborted) return;
        if (!result.cluster) {
          onNavigateRef.current({ personId, groupId: null }, { replace: true });
          return;
        }
        setGroup({ id: groupId, faces: result.cluster.faces });
      })
      .catch((err) => {
        if (err === "disposed" || (err as { name?: string })?.name === "AbortError")
          return;
        console.error("Failed to load related group faces:", err);
        onNavigateRef.current({ personId, groupId: null }, { replace: true });
      })
      .finally(() => {
        if (requestRef.current === abortController) {
          requestRef.current = null;
          setLoading(false);
        }
      });

    return () => abortController.abort();
  }, [personId, groupId, filter, onNavigateRef]);

  return { group, loading };
};
