import { config } from "../config/config.ts";
import {
  faceAttributeConditions,
  IN_FOCUS_MINIMUM,
  isFaceAttributeKey,
  type FaceAttributeKey,
} from "../faceDetection/faceAttributes.ts";
import type { SQLPart } from "./filterToSQL.ts";

// Filter fields answered from the faces and faceClusters tables: whether a
// photo has faces, which people are in it (with face attributes such as
// smiling), and people's tags.

/** The filter fields `faceFieldToSQL` compiles. */
export const faceFields = new Set([
  "hasFaces",
  "faceCluster",
  "faceMatch",
  "faceClusterOnly",
  "personTag",
  "faceCount",
]);

const toClusterIds = (constraint: unknown): number[] =>
  (Array.isArray(constraint) ? constraint : [constraint]).filter(
    (id): id is number => typeof id === "number" && Number.isFinite(id),
  );

/**
 * Builds the correlated-EXISTS face predicate.
 *
 * Two properties matter here and are easy to lose:
 *
 * 1. The attribute conditions go *inside* the same EXISTS as the person match,
 *    not alongside it. "These people, smiling" means the selected person's own
 *    face is smiling — not that the photo contains that person and, separately,
 *    somebody who happens to be smiling.
 * 2. Every column referenced (folder, fileName, clusterId, and the four score
 *    columns) is carried by the `by_file_v5` index, so each EXISTS stays an
 *    index-only probe. Referencing any other face column would make SQLite fetch
 *    the face row and drag its ~4 KB embedding BLOB page along — the difference
 *    between sub-second and tens of seconds across the library.
 */
const faceMatchToSQL = (
  clusterIds: number[],
  attributes: readonly FaceAttributeKey[],
  includeUnknown: boolean,
): SQLPart | null => {
  const { conditions: attributeConditions, params: attributeParams } =
    faceAttributeConditions(attributes, { includeUnknown });

  if (clusterIds.length === 0) {
    if (attributeConditions.length === 0) return null;
    // No person selected: any one face in the photo has to satisfy the
    // attributes.
    return {
      where: `EXISTS (SELECT 1 FROM faces WHERE faces.folder = files.folder AND faces.fileName = files.fileName AND ${attributeConditions.join(" AND ")})`,
      params: [...attributeParams],
    };
  }

  // AND semantics across people: the file must contain a matching face from
  // *every* selected person. A person can span multiple adopted clusters, so
  // match the effective person id rather than the raw face cluster id.
  const clauses = clusterIds.map(
    () =>
      `EXISTS (SELECT 1 FROM faces JOIN faceClusters ON faceClusters.id = faces.clusterId WHERE faces.folder = files.folder AND faces.fileName = files.fileName AND COALESCE(faceClusters.personId, faces.clusterId) = ?${attributeConditions.map((condition) => ` AND ${condition}`).join("")})`,
  );

  return {
    where: clauses.join(" AND "),
    params: clusterIds.flatMap((clusterId) => [clusterId, ...attributeParams]),
  };
};

const faceMatchConstraintToSQL = (constraint: unknown): SQLPart | null => {
  if (!constraint || typeof constraint !== "object" || Array.isArray(constraint)) {
    return null;
  }
  const source = constraint as {
    clusterIds?: unknown;
    attributes?: unknown;
    includeUnknown?: unknown;
  };
  const clusterIds = toClusterIds(source.clusterIds);
  const attributes = (Array.isArray(source.attributes) ? source.attributes : []).filter(
    isFaceAttributeKey,
  );
  // Unknown counts as a match unless the caller explicitly says otherwise, so a
  // half-backfilled library does not silently look empty.
  const includeUnknown = source.includeUnknown !== false;
  return faceMatchToSQL(clusterIds, attributes, includeUnknown);
};

const MAX_FACE_COUNT = 10_000;
const isCount = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isInteger(value) &&
  value >= 0 &&
  value <= MAX_FACE_COUNT;

/**
 * How many face rows a file has, within `{ min, max }` (either may be left out).
 * Counts detections, so a video counts each sampled frame's faces: callers that
 * mean "people in the picture" should also restrict to images. The count reads
 * only `by_file_v5`'s leading columns, so it stays an index-only probe.
 */
const faceCountToSQL = (constraint: unknown): SQLPart | null => {
  if (!constraint || typeof constraint !== "object" || Array.isArray(constraint)) {
    return null;
  }
  const { min, max } = constraint as { min?: unknown; max?: unknown };
  if (min !== undefined && !isCount(min)) return null;
  if (max !== undefined && !isCount(max)) return null;
  if (min === undefined && max === undefined) return null;
  if (min !== undefined && max !== undefined && min > max) return null;
  const count =
    "(SELECT COUNT(*) FROM faces WHERE faces.folder = files.folder AND faces.fileName = files.fileName)";
  const clauses: string[] = [];
  const params: number[] = [];
  if (min !== undefined) {
    clauses.push(`${count} >= ?`);
    params.push(min);
  }
  if (max !== undefined) {
    clauses.push(`${count} <= ?`);
    params.push(max);
  }
  return { where: clauses.join(" AND "), params };
};

/**
 * "Nobody but these people": no face in the photo belongs to anyone else,
 * except faces that are plainly background.
 *
 * Somebody else is a face of another person or a face with no cluster yet (it
 * may be anyone). Such a face is background, and doesn't count, when it is
 * smaller than every picked face and either
 * - shorter than PHOTRIX_ONLY_FACES_BACKGROUND_RATIO times the smallest picked
 *   face (a stranger far behind the group), or
 * - blurry, while every picked face is sharp (the camera focused on the group).
 * A face as big as a picked one always counts, however blurry: that is somebody
 * in the foreground. Unscored focus counts as neither blurry nor sharp, so it
 * never lets a face through.
 *
 * Every faces column read here is in the `by_file_v5` index.
 */
const onlyTheseFacesToSQL = (clusterIds: number[]): SQLPart => {
  const ids = clusterIds.map(() => "?").join(", ");
  const pickedFaces = `FROM faces AS picked JOIN faceClusters AS pickedCluster ON pickedCluster.id = picked.clusterId WHERE picked.folder = files.folder AND picked.fileName = files.fileName AND COALESCE(pickedCluster.personId, picked.clusterId) IN (${ids})`;
  const smallestPicked = `(SELECT MIN(picked.boxHeight) ${pickedFaces})`;

  const backgroundRules: string[] = [];
  const backgroundParams: number[] = [];
  const ratio = config().search.onlyFacesBackgroundRatio;
  if (ratio > 0) {
    backgroundRules.push(`other.boxHeight < ? * ${smallestPicked}`);
    backgroundParams.push(ratio, ...clusterIds);
  }
  backgroundRules.push(
    `(other.focusScore < ? AND other.boxHeight < ${smallestPicked} AND NOT EXISTS (SELECT 1 ${pickedFaces} AND (picked.focusScore IS NULL OR picked.focusScore < ?)))`,
  );
  backgroundParams.push(IN_FOCUS_MINIMUM, ...clusterIds, ...clusterIds, IN_FOCUS_MINIMUM);

  // COALESCE: a rule that can't be judged (a NULL box or score) is not met,
  // so the face counts.
  return {
    where: `NOT EXISTS (SELECT 1 FROM faces AS other LEFT JOIN faceClusters AS otherCluster ON otherCluster.id = other.clusterId WHERE other.folder = files.folder AND other.fileName = files.fileName AND (other.clusterId IS NULL OR COALESCE(otherCluster.personId, other.clusterId) NOT IN (${ids})) AND NOT COALESCE(${backgroundRules.join(" OR ")}, 0))`,
    params: [...clusterIds, ...backgroundParams],
  };
};

/** SQL for one of `faceFields`; null when the constraint is invalid. */
export const faceFieldToSQL = (field: string, constraint: unknown): SQLPart | null => {
  if (field === "hasFaces") {
    if (constraint === true) {
      return {
        where:
          "EXISTS (SELECT 1 FROM faces WHERE faces.folder = files.folder AND faces.fileName = files.fileName)",
        params: [],
      };
    }

    if (constraint === false) {
      return {
        where:
          "NOT EXISTS (SELECT 1 FROM faces WHERE faces.folder = files.folder AND faces.fileName = files.fileName)",
        params: [],
      };
    }

    return null;
  }

  if (field === "faceCluster") {
    const clusterIds = toClusterIds(constraint);
    if (clusterIds.length === 0) {
      return null;
    }
    return faceMatchToSQL(clusterIds, [], true);
  }

  if (field === "faceMatch") {
    return faceMatchConstraintToSQL(constraint);
  }

  if (field === "faceCount") {
    return faceCountToSQL(constraint);
  }

  if (field === "faceClusterOnly") {
    const clusterIds = toClusterIds(constraint);
    if (clusterIds.length === 0) return null;
    return onlyTheseFacesToSQL(clusterIds);
  }

  if (field === "personTag") {
    if (typeof constraint !== "string" || !constraint) return null;
    // Tags live on the person root row (faceClusters.tags, JSON array — see
    // tables.ts), so this walks the same personId-resolution join as
    // faceMatchToSQL/personInImage rather than reading faces.clusterId's own
    // row directly.
    return {
      where: `EXISTS (
        SELECT 1 FROM faces
        JOIN faceClusters AS cluster ON cluster.id = faces.clusterId
        JOIN faceClusters AS person ON person.id = COALESCE(cluster.personId, faces.clusterId)
        WHERE faces.folder = files.folder AND faces.fileName = files.fileName
          AND EXISTS (SELECT 1 FROM json_each(person.tags) WHERE value = ?)
      )`,
      params: [constraint],
    };
  }

  return null;
};
