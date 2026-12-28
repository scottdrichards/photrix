import { VIDEO_TRACK_SIMILARITY } from "../../faceDetection/videoTrackSimilarity.ts";
import { toUnitFloat32 } from "./clusterCentroid.ts";
import { FACE_CLUSTER_SIMILARITY_THRESHOLD } from "./faceClusterEngine.ts";

type CenterBox = { x: number; y: number; width: number; height: number };

/** In a photo, a box must overlap a stored face this much (intersection over union) to be that face again. */
const REDETECTED_FACE_MIN_IOU = 0.5;

const overlap = (a: CenterBox, b: CenterBox) => {
  const width = Math.min(a.x + a.width / 2, b.x + b.width / 2) - Math.max(a.x - a.width / 2, b.x - b.width / 2);
  const height = Math.min(a.y + a.height / 2, b.y + b.height / 2) - Math.max(a.y - a.height / 2, b.y - b.height / 2);
  if (width <= 0 || height <= 0) return 0;
  const intersection = width * height;
  return intersection / (a.width * a.height + b.width * b.height - intersection);
};

const cosine = (stored: Float32Array, fresh: Float64Array) => {
  if (stored.length !== fresh.length) return 0;
  let dot = 0;
  let norm = 0;
  for (let i = 0; i < fresh.length; i += 1) {
    dot += stored[i] * fresh[i];
    norm += fresh[i] * fresh[i];
  }
  return norm > 0 ? dot / Math.sqrt(norm) : 0;
};

/**
 * Pairs a file's fresh detections with the face rows it already has, so a
 * re-detection (after the file's bytes changed, say another program saved
 * metadata into it) keeps the rows the user's work hangs on: their ids carry
 * the face verdicts, and their cluster ids carry manual assignments.
 *
 * In a photo a pair needs the same place in the frame (IoU of at least
 * {@link REDETECTED_FACE_MIN_IOU}) and the same person by embedding (cosine at
 * least the clustering threshold), so a different photo saved under the same
 * name keeps nothing. A video stores one face per person, from whichever
 * sampled frame showed them best, and that frame can differ on a re-read. So
 * place and time say nothing there, and a pair needs only the same person, as
 * alike as two faces the video's own frames would be joined by. Each stored
 * face pairs at most once, best match first. Returns fresh index to stored
 * face id.
 */
export const matchRedetectedFaces = (
  stored: ReadonlyArray<{ id: number; box: CenterBox; frameTimeMs: number | null; embedding: Buffer | null }>,
  fresh: ReadonlyArray<{ box: CenterBox; frameTimeMs?: number; embedding: Float64Array }>,
): Map<number, number> => {
  const candidates = stored
    .filter((face) => face.embedding)
    .map((face) => ({
      id: face.id,
      box: face.box,
      inVideo: face.frameTimeMs !== null,
      unit: toUnitFloat32(face.embedding!),
    }));
  const pairs: Array<{ freshIndex: number; storedId: number; score: number }> = [];
  fresh.forEach((face, freshIndex) => {
    const inVideo = face.frameTimeMs !== undefined;
    for (const candidate of candidates) {
      if (!candidate.unit || candidate.inVideo !== inVideo) continue;
      const similarity = cosine(candidate.unit, face.embedding);
      if (inVideo) {
        if (similarity < VIDEO_TRACK_SIMILARITY) continue;
        pairs.push({ freshIndex, storedId: candidate.id, score: similarity });
        continue;
      }
      const iou = overlap(candidate.box, face.box);
      if (iou < REDETECTED_FACE_MIN_IOU || similarity < FACE_CLUSTER_SIMILARITY_THRESHOLD) continue;
      pairs.push({ freshIndex, storedId: candidate.id, score: iou });
    }
  });
  const matched = new Map<number, number>();
  const taken = new Set<number>();
  for (const pair of pairs.sort((a, b) => b.score - a.score)) {
    if (matched.has(pair.freshIndex) || taken.has(pair.storedId)) continue;
    matched.set(pair.freshIndex, pair.storedId);
    taken.add(pair.storedId);
  }
  return matched;
};
