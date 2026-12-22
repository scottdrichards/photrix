import type { FaceAnomalyFlag as AnomalyFlag, FaceCutoffSuggestion as CutoffSuggestion } from "@photrix/api-contract";
import { clamp01 } from "../../common/clamp01.ts";
import { haversineKm } from "../../common/geo.ts";

/**
 * Pure review/repair logic for face clusters.
 *
 * Clustering is greedy and order-dependent, so a person's group reliably
 * accumulates a few faces that don't belong. Everything here exists to make
 * those findable and removable *in bulk* rather than one "this isn't them"
 * click at a time, and it is deliberately free of DB and engine types: every
 * function takes plain numbers and returns plain numbers, so the interesting
 * decisions are unit-testable without a database, an embedding, or a request.
 *
 * The three ideas, in the order the UI uses them:
 *
 * 1. `suggestCutoff` — a person's faces sorted by similarity to their centroid
 *    are not uniformly distributed. Genuine sightings form a dense band and
 *    intruders trail off below it, usually with a visible gap between the two.
 *    Finding that gap gives the review UI a pre-placed cut line instead of
 *    asking the user to invent a threshold out of nothing.
 * 2. `scoreAnomalies` — similarity is not the only evidence. A face shot 400 km
 *    from anywhere else this person has ever been, eleven years outside their
 *    date range, in a folder they otherwise never appear in, is suspect even at
 *    a respectable similarity. These signals are independent of the embedding,
 *    so they catch the failure mode similarity can't: a genuine look-alike.
 * 3. `planOptimization` (in planOptimization.ts) — over the whole library, which people should be merged
 *    (two centroids that are really one person), which should be split (one
 *    cluster that is really two), and which want a radius.
 */

/** Below this many members a distribution is too small to read anything into. */
const MIN_FACES_FOR_CUTOFF = 8;

/**
 * A gap only counts as the boundary between "them" and "not them" if it is both
 * absolutely meaningful and large against the distribution's own *spread*. The
 * absolute floor stops a tight, clean cluster being cut at a 0.002 ripple; the
 * IQR multiple stops a naturally broad cluster being cut at whatever its
 * largest ordinary step happens to be.
 *
 * The scale has to be the IQR, not the median distance between neighbours.
 * Measured against the real library (55 named people, 2026-09-20): at n=17k the
 * median neighbour gap is ~1e-5, so *any* tail gap clears a multiple of it and
 * the test does nothing. The IQR is a density-robust spread — it does not
 * shrink as members are added — so the same constant means the same thing for
 * a 20-face person and a 17,000-face one.
 *
 * Tuned on that measurement: 0.75 rejects every suggestion that was visibly
 * junk (Alice gap 0.04 on IQR 0.18, Amelia 0.03/0.14, Scott 0.05/0.17, Douglas
 * 0.03/0.21, Rosie 0.05/0.36 — all sub-0.4 gap/IQR) while keeping every clean
 * one (Diane 4.7, Eric 5.0, Rachel 6.4, Nathan 4.8, Micah 3.7, Lily 2.1).
 */
const MIN_CUTOFF_GAP = 0.03;
const CUTOFF_GAP_IQR_MULTIPLE = 0.75;

/**
 * Only the lower part of the sorted list is eligible to be cut. A cut high up
 * would discard most of the person, which is never the intent of this tool —
 * that case is a split (see `planSplit`), not a cutoff.
 */
const CUTOFF_SEARCH_START_FRACTION = 0.5;

/** Linear-interpolated quantile over an *ascending* array. */
const quantile = (sorted: number[], q: number): number => {
  if (!sorted.length) return NaN;
  const position = (sorted.length - 1) * q;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
};

/**
 * Finds the natural break in a person's similarity distribution.
 *
 * `similarities` must be sorted descending (the caller already orders faces
 * that way for display). Returns null when there is no break worth proposing,
 * which is the common and correct answer for a clean cluster — the UI then
 * shows no pre-placed line rather than inventing one.
 */
export const suggestCutoff = (similarities: number[]): CutoffSuggestion | null => {
  if (similarities.length < MIN_FACES_FOR_CUTOFF) return null;

  // `similarities` arrives descending; quantile() wants ascending.
  const ascending = [...similarities].reverse();
  const iqr = quantile(ascending, 0.75) - quantile(ascending, 0.25);

  const searchStart = Math.max(
    1,
    Math.ceil(similarities.length * CUTOFF_SEARCH_START_FRACTION),
  );

  let bestIndex = -1;
  let bestGap = 0;
  for (let i = searchStart; i < similarities.length; i += 1) {
    const gap = similarities[i - 1] - similarities[i];
    if (gap > bestGap) {
      bestGap = gap;
      bestIndex = i;
    }
  }
  if (bestIndex < 0) return null;

  const required = Math.max(MIN_CUTOFF_GAP, iqr * CUTOFF_GAP_IQR_MULTIPLE);
  if (bestGap < required) return null;

  return {
    keepCount: bestIndex,
    threshold: (similarities[bestIndex - 1] + similarities[bestIndex]) / 2,
    gap: bestGap,
  };
};

export type AnomalyInput = {
  faceId: number;
  /** Cosine similarity to the person's centroid. */
  similarity: number;
  /** Capture time in epoch ms; null when the photo carries no usable date. */
  takenAt: number | null;
  latitude: number | null;
  longitude: number | null;
  /** The containing folder, used as a weak "was this person ever here" signal. */
  folder: string;
};


type AnomalyResult = {
  faceId: number;
  /** 0..1; the strongest single signal, not a sum — see `scoreAnomalies`. */
  score: number;
  flags: AnomalyFlag[];
  /** Human-readable evidence for each flag, for the UI's tooltip. */
  reasons: string[];
};

/**
 * Faces more than this far (km) from the nearest *other* geotagged sighting of
 * the same person are flagged. A day trip is well inside it; a different
 * continent is not. Scaled to 1.0 at ten times the distance, so "wrong country"
 * and "wrong city" are distinguishable rather than both pinning at maximum.
 */
const GEO_OUTLIER_KM = 150;

/**
 * The date signal uses a Tukey fence on the person's own capture times, so a
 * person photographed across twenty years has a correspondingly wide fence and
 * nothing is flagged merely for being old.
 */
const DATE_FENCE_MULTIPLE = 1.5;

/** Similarity that maps to a full-strength low-similarity flag. */
const SIMILARITY_FLOOR = 0.45;
const SIMILARITY_FLAG_BELOW = 0.6;

/**
 * Per-signal ceilings, and the reason the context signals sit below 1.0.
 *
 * Similarity measures identity directly, so it is allowed the full range. Date,
 * location and folder measure *circumstance*, and circumstance has an innocent
 * explanation far more often than not: a holiday is simultaneously a new place,
 * a new folder and often the edge of a date range, and it is still the right
 * person. Capping them keeps a suspicious context below a face the embedding
 * itself disowns, which is the ordering the review queue needs. They stay high
 * enough to outrank a merely *slightly* low similarity, because a face on
 * another continent genuinely does deserve a look.
 */
const SIGNAL_CEILING = {
  similarity: 1,
  location: 0.8,
  date: 0.7,
  folder: 0.3,
} as const;


const formatKm = (km: number): string =>
  km >= 100 ? `${Math.round(km)}` : km.toFixed(1);

const formatYear = (epochMs: number): string =>
  new Date(epochMs).toISOString().slice(0, 10);

/**
 * Scores every face of one person against the *rest of that person's own*
 * photos — a face is only anomalous relative to its peers, never against some
 * library-wide constant.
 *
 * The score is the **maximum** of the individual signals rather than their sum.
 * Summing would let three mild, mutually-correlated signals (a holiday abroad
 * is simultaneously a new place, a new folder and often a date edge) outrank
 * one damning one, which inverts the ordering exactly where it matters. The max
 * keeps the queue ordered by "strongest single reason to doubt this".
 */
export const scoreAnomalies = (faces: AnomalyInput[]): AnomalyResult[] => {
  const dated = faces
    .map((face) => face.takenAt)
    .filter((value): value is number => typeof value === "number")
    .sort((a, b) => a - b);
  const q1 = quantile(dated, 0.25);
  const q3 = quantile(dated, 0.75);
  const iqr = q3 - q1;
  // A person photographed on essentially one day has a zero-width fence; every
  // other day would then be infinitely anomalous, which is useless. Require a
  // real spread before the date signal is allowed to fire at all.
  const dateUsable = dated.length >= MIN_FACES_FOR_CUTOFF && iqr > 0;

  const geotagged = faces.filter(
    (face) => face.latitude != null && face.longitude != null,
  );
  const geoUsable = geotagged.length >= 3;

  const folderCounts = new Map<string, number>();
  for (const face of faces) {
    folderCounts.set(face.folder, (folderCounts.get(face.folder) ?? 0) + 1);
  }
  // The folder signal only means anything once the person is well represented;
  // for someone with nine faces, "only one in this folder" is just ordinary.
  const folderUsable = faces.length >= 20 && folderCounts.size >= 3;

  return faces.map((face) => {
    const flags: AnomalyFlag[] = [];
    const reasons: string[] = [];
    let score = 0;

    if (face.similarity < SIMILARITY_FLAG_BELOW) {
      const strength = clamp01(
        (SIMILARITY_FLAG_BELOW - face.similarity) /
          (SIMILARITY_FLAG_BELOW - SIMILARITY_FLOOR),
      );
      flags.push("low-similarity");
      reasons.push(`similarity ${face.similarity.toFixed(2)} to this person's centre`);
      score = Math.max(score, strength * SIGNAL_CEILING.similarity);
    }

    if (dateUsable && face.takenAt != null) {
      const low = q1 - iqr * DATE_FENCE_MULTIPLE;
      const high = q3 + iqr * DATE_FENCE_MULTIPLE;
      const outside =
        face.takenAt < low ? low - face.takenAt : face.takenAt > high ? face.takenAt - high : 0;
      if (outside > 0) {
        flags.push("date");
        reasons.push(
          `taken ${formatYear(face.takenAt)}, outside this person's usual ${formatYear(q1)}–${formatYear(q3)}`,
        );
        // Full strength once it is an entire IQR beyond the fence.
        score = Math.max(score, clamp01(outside / iqr) * SIGNAL_CEILING.date);
      }
    }

    if (geoUsable && face.latitude != null && face.longitude != null) {
      let nearest = Infinity;
      for (const other of geotagged) {
        if (other.faceId === face.faceId) continue;
        nearest = Math.min(
          nearest,
          haversineKm(face.latitude, face.longitude, other.latitude!, other.longitude!),
        );
      }
      if (Number.isFinite(nearest) && nearest > GEO_OUTLIER_KM) {
        flags.push("location");
        reasons.push(
          `${formatKm(nearest)} km from the nearest other photo of this person`,
        );
        score = Math.max(
          score,
          clamp01(nearest / (GEO_OUTLIER_KM * 10)) * SIGNAL_CEILING.location,
        );
      }
    }

    if (folderUsable && folderCounts.get(face.folder) === 1) {
      flags.push("folder");
      reasons.push(`the only sighting of this person in ${face.folder || "/"}`);
      // Deliberately weak: a lone appearance in a folder is suggestive at most,
      // and on its own must never outrank a real similarity or location signal.
      score = Math.max(score, SIGNAL_CEILING.folder);
    }

    return { faceId: face.faceId, score, flags, reasons };
  });
};

export type { AnomalyFlag, CutoffSuggestion };
