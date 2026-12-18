import { useEffect, useState } from "react";
import { plural } from "../../plural";
import {
  FACE_ATTRIBUTE_KEYS,
  type FaceAttributeKey,
  type FaceClusterMatchMode,
} from "@photrix/filter-contract";
import type { PersonCluster } from "../../api";
import { fetchPeopleClusters, fetchStatus } from "../../api";
import { Spinner } from "../../Spinner";
import { useFilter } from "./FilterContext";
import css from "./FaceFilterPanel.module.css";
import { FaceCropImage } from "../people/FaceCropImage";

type FaceFilterPanelProps = {
  isActive: boolean;
};

// Must match the `name` the server registers the backfill task under in
// server/src/main.ts. There is no shared constant for this today (the same
// string-matching pattern is used server-side in statusRequestHandler.ts to
// spot the EXIF task), so keep the two in sync by hand if either changes.
const FACE_ATTRIBUTES_TASK_NAME = "Face attributes (photo ready)";

const ATTRIBUTE_LABELS: Record<FaceAttributeKey, string> = {
  smiling: "Smiling",
  eyesOpen: "Eyes open",
  inFocus: "In focus",
  wellExposed: "Well exposed",
};

const ATTRIBUTE_HINTS: Record<FaceAttributeKey, string> = {
  smiling: "Mouth corners raised and widened",
  eyesOpen: "Neither eye caught mid-blink",
  inFocus: "Sharp for the size the face appears at",
  wellExposed: "Not lost to shadow or blown-out highlights",
};

/**
 * Lets the user filter the library by a face, picking from the same clustered
 * faces the People tab shows, and optionally by how that face looks.
 *
 * The two halves compose into one constraint: picking Ana plus "Smiling"
 * matches photos where *Ana's own face* is smiling, not photos of Ana that
 * merely also contain somebody smiling.
 */
export const FaceFilterPanel = ({ isActive }: FaceFilterPanelProps) => {
  const { filter, setFilter } = useFilter();
  const selected = filter.faceClusterFilter ?? [];
  const clusterMatchMode = filter.faceClusterMatchMode ?? "all";
  const attributeFilter = filter.faceAttributeFilter ?? null;
  const activeAttributes = attributeFilter?.attributes ?? [];
  // Absent means the default: unscored faces still match.
  const includeUnknown = attributeFilter?.includeUnknown !== false;
  const allAttributesActive = FACE_ATTRIBUTE_KEYS.every((key) =>
    activeAttributes.includes(key),
  );
  const [clusters, setClusters] = useState<PersonCluster[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Feedback #192: typed text that narrows the grid to matching names.
  const [nameQuery, setNameQuery] = useState("");
  // How many faces the "photo ready" backfill still has left to score, or
  // `null` once we know there is no backlog (or haven't checked yet). The
  // backfill task only appears in /api/status while it actually has unscored
  // faces to work through — see registerBackgroundTasks.ts's reentrant
  // wrapper — so its absence from the list *is* the "nothing left to do"
  // signal, not just a missing value.
  const [pendingFaceAttributes, setPendingFaceAttributes] = useState<number | null>(
    null,
  );

  const applyAttributes = (
    attributes: readonly FaceAttributeKey[],
    nextIncludeUnknown = includeUnknown,
  ) => {
    setFilter({
      // Feedback #138: `null` is the filter-contract's NONE sentinel ("match
      // faces with no attribute data"), not "no filter" -- this panel has no
      // way to express that first thing, so an empty selection must clear to
      // `undefined` or a stray attr=_none-shaped param and an active icon
      // survive "clearing" every attribute.
      faceAttributeFilter:
        attributes.length > 0
          ? {
              attributes: [...attributes],
              // Only carry the flag when it is not the default, so the filter
              // state stays minimal and comparable.
              ...(nextIncludeUnknown ? {} : { includeUnknown: false }),
            }
          : undefined,
    });
  };

  const toggleAttribute = (key: FaceAttributeKey) => {
    applyAttributes(
      activeAttributes.includes(key)
        ? activeAttributes.filter((active) => active !== key)
        : FACE_ATTRIBUTE_KEYS.filter(
            (candidate) => candidate === key || activeAttributes.includes(candidate),
          ),
    );
  };

  const togglePhotoReady = () => {
    applyAttributes(allAttributesActive ? [] : FACE_ATTRIBUTE_KEYS);
  };

  const hasAnyFilter = selected.length > 0 || activeAttributes.length > 0;

  const getClusterLabel = (cluster: PersonCluster) => cluster.name ?? plural(cluster.count, "face");

  // In OR mode the picker must stay broad: the current face selection should
  // not prune away other candidate people the user might want to add. In Only
  // mode it lists who appears alongside the selection (as for All): read
  // strictly, the photos left have nobody else in them to add.
  const clusterQueryFilter =
    clusterMatchMode === "any"
      ? { ...filter, faceClusterFilter: undefined, faceClusterMatchMode: undefined }
      : clusterMatchMode === "only"
        ? { ...filter, faceClusterMatchMode: undefined }
        : filter;
  const queryKey = JSON.stringify(clusterQueryFilter);

  useEffect(() => {
    if (!isActive) return;
    const abortController = new AbortController();
    setLoading(true);
    setError(null);

    fetchPeopleClusters({ signal: abortController.signal, ...clusterQueryFilter })
      .then((result) => {
        const sorted = [...result.clusters].sort(
          (a, b) => (b.name != null ? 1 : 0) - (a.name != null ? 1 : 0) || b.count - a.count,
        );
        setClusters(sorted);
      })
      .catch((err) => {
        if (err?.name === "AbortError") return;
        setError("Failed to load faces");
      })
      .finally(() => {
        if (!abortController.signal.aborted) setLoading(false);
      });

    return () => abortController.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isActive, queryKey]);

  // Only relevant once the "hide unscored" control is actually on screen (an
  // attribute filter is active). Checked once when it appears rather than
  // polled, since this is a one-line disclaimer, not a live progress bar —
  // the Server Status panel already covers live progress.
  const showUnknownControl = activeAttributes.length > 0;
  useEffect(() => {
    if (!isActive || !showUnknownControl) return;
    let cancelled = false;

    fetchStatus()
      .then((status) => {
        if (cancelled) return;
        const task = status.backgroundTasks.find(
          (candidate) => candidate.name === FACE_ATTRIBUTES_TASK_NAME,
        );
        const remaining =
          task?.total != null && task?.itemsProcessed != null
            ? Math.max(0, task.total - task.itemsProcessed)
            : null;
        setPendingFaceAttributes(remaining && remaining > 0 ? remaining : null);
      })
      .catch(() => {
        if (!cancelled) setPendingFaceAttributes(null);
      });

    return () => {
      cancelled = true;
    };
  }, [isActive, showUnknownControl]);

  // Every typed word must appear in the name, in any order, so "rich sco"
  // finds "Scott Richards". Unnamed faces have nothing to match and drop out
  // while a search is typed.
  const queryWords = nameQuery.toLowerCase().split(/\s+/).filter(Boolean);
  const visibleClusters =
    queryWords.length === 0
      ? clusters
      : clusters.filter((cluster) => {
          const name = cluster.name?.toLowerCase();
          return name !== undefined && queryWords.every((word) => name.includes(word));
        });

  const toggleCluster = (clusterId: string) => {
    const next = selected.includes(clusterId)
      ? selected.filter((id) => id !== clusterId)
      : [...selected, clusterId];
    // Feedback #138: same NONE-sentinel-vs-clear mix-up as above -- an empty
    // selection must clear to `undefined`, not the sentinel for "match faces
    // belonging to no cluster at all".
    setFilter({ faceClusterFilter: next.length > 0 ? next : undefined });
  };

  const setClusterMode = (nextMode: FaceClusterMatchMode) => {
    setFilter({ faceClusterMatchMode: nextMode === "all" ? undefined : nextMode });
  };

  return (
    <div className={css.panelSection}>
      <div className={css.header}>
        <h3>People face</h3>
        <div className={css.headerActions}>
          <div className={css.modeToggle} role="group" aria-label="Match selected faces">
            <button
              type="button"
              className={`${css.modeButton} ${clusterMatchMode === "all" ? css.modeButtonSelected : ""}`}
              onClick={() => setClusterMode("all")}
              aria-pressed={clusterMatchMode === "all"}
            >
              All
            </button>
            <button
              type="button"
              className={`${css.modeButton} ${clusterMatchMode === "any" ? css.modeButtonSelected : ""}`}
              onClick={() => setClusterMode("any")}
              aria-pressed={clusterMatchMode === "any"}
            >
              Any
            </button>
            <button
              type="button"
              className={`${css.modeButton} ${clusterMatchMode === "only" ? css.modeButtonSelected : ""}`}
              onClick={() => setClusterMode("only")}
              aria-pressed={clusterMatchMode === "only"}
              title="Only the selected people, and nobody else in the photo. Small or blurry faces in the background don't count."
            >
              Only
            </button>
          </div>
          {hasAnyFilter ? (
            <button
              type="button"
              className="btn btn-sm btn-subtle"
              onClick={() =>
                setFilter({
                  faceClusterFilter: undefined,
                  faceClusterMatchMode: undefined,
                  faceAttributeFilter: undefined,
                })
              }
            >
              Clear
            </button>
          ) : null}
        </div>
      </div>

      {loading ? <Spinner size="small" label="Loading faces..." /> : null}
      {error ? <small>{error}</small> : null}

      {!loading && !error && clusters.length === 0 ? (
        <small>No people found in these photos.</small>
      ) : null}

      {clusters.length > 0 ? (
        <input
          type="search"
          className={`input ${css.nameSearch}`}
          value={nameQuery}
          onChange={(event) => setNameQuery(event.target.value)}
          placeholder="Search names"
          aria-label="Search faces by name"
        />
      ) : null}

      {clusters.length > 0 && visibleClusters.length === 0 ? (
        <small>No named face matches “{nameQuery.trim()}”.</small>
      ) : null}

      {visibleClusters.length > 0 ? (
        <div className={css.faceGrid}>
          {visibleClusters.map((cluster) => {
            const isSelected = selected.includes(cluster.id);
            const label = getClusterLabel(cluster);
            const description = cluster.name ? `${cluster.name}, ${cluster.count} faces` : label;
            return (
              <button
                key={cluster.id}
                type="button"
                className={`${css.faceButton} ${isSelected ? css.faceButtonSelected : ""}`}
                onClick={() => toggleCluster(cluster.id)}
                aria-pressed={isSelected}
                aria-label={description}
                title={description}
              >
                <div className={css.faceWrap}>
                  <FaceCropImage
                    face={cluster.representative}
                    alt=""
                    className={css.faceImage}
                    loading="lazy"
                  />
                </div>
                <span className={css.faceLabel}>{label}</span>
                {cluster.name ? <span className={css.faceMeta}>{cluster.count} faces</span> : null}
              </button>
            );
          })}
        </div>
      ) : null}

      <div className={css.attributeSection}>
        <div className={css.attributeHeader}>
          <span className={css.attributeTitle}>
            {selected.length > 0 ? "Only when they are" : "Only faces that are"}
          </span>
          <button
            type="button"
            className={`${css.chip} ${css.photoReadyChip} ${
              allAttributesActive ? css.chipSelected : ""
            }`}
            onClick={togglePhotoReady}
            aria-pressed={allAttributesActive}
            title="Smiling, eyes open, in focus and well exposed"
          >
            Photo ready
          </button>
        </div>

        <div className={css.chipRow}>
          {FACE_ATTRIBUTE_KEYS.map((key) => {
            const isSelected = activeAttributes.includes(key);
            return (
              <button
                key={key}
                type="button"
                className={`${css.chip} ${isSelected ? css.chipSelected : ""}`}
                onClick={() => toggleAttribute(key)}
                aria-pressed={isSelected}
                title={ATTRIBUTE_HINTS[key]}
              >
                {ATTRIBUTE_LABELS[key]}
              </button>
            );
          })}
        </div>

        {activeAttributes.length > 0 ? (
          <label className={css.unknownRow}>
            <input
              type="checkbox"
              checked={!includeUnknown}
              onChange={(event) =>
                applyAttributes(activeAttributes, !event.target.checked)
              }
            />
            <span>
              Hide faces not yet analysed
              {pendingFaceAttributes ? (
                <small className={css.note}>
                  {pendingFaceAttributes.toLocaleString()} older face
                  {pendingFaceAttributes === 1 ? "" : "s"} still need scoring in the
                  background (see Status for progress). Until scored, a face counts as
                  a match — unknown is not the same as no.
                </small>
              ) : (
                <small className={css.note}>
                  Unknown is not the same as no, so an unscored face still counts as a
                  match by default.
                </small>
              )}
            </span>
          </label>
        ) : null}
      </div>
    </div>
  );
};
