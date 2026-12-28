import type { ScoreStats } from "../indexDatabase/vectorIndex/vectorSet.ts";

/**
 * Whether a search found anything that genuinely matches, or only the least
 * unlike things in the library.
 *
 * The text sources (captions, tags, places, transcripts, paths) need every
 * query word, and CLAP has a high floor, so a hit from any of them is real.
 * CLIP is the problem: it ranks the whole library for any text at all, and its
 * scores bunch together (~0.27-0.29 for nearly any query), so an absolute floor
 * can't tell "purple elephant" in a library with no elephants from a real
 * match. What does separate them is whether the best photo stands out from how
 * the query scored across the rest of the library.
 *
 * "Stands out" is measured in standard deviations above the library mean (z).
 * The best of N unrelated photos already sits above the mean by chance, more
 * so the bigger the library, so the bar is the z the best of N would reach by
 * chance (the expected maximum of N normal draws) plus a margin.
 *
 * Every number here must describe the same set of photos. The best of one small
 * folder held to the bar for the whole library reads as weak however well it
 * matches, which is why `searchLibrary` settles a filtered search's verdict on
 * everything the caller may search.
 */

/** Below this many compared photos the spread says too little to judge. */
const MIN_PHOTOS_TO_JUDGE = 8;

/**
 * The z that the best of `count` unrelated scores reaches by chance: the
 * standard approximation to the expected maximum of `count` normal draws.
 */
export const chanceBestZ = (count: number): number => {
  if (count < 3) return 0;
  const root = Math.sqrt(2 * Math.log(count));
  return root - (Math.log(Math.log(count)) + Math.log(4 * Math.PI)) / (2 * root);
};

export type MatchStrength = {
  /** True when nothing matched well: only the closest results should show. */
  weak: boolean;
  /** How far the best CLIP hit stands out, for the debug diagnostics. */
  clipBestZ?: number;
  /** The bar it had to clear. */
  clipBarZ?: number;
};

export const judgeMatchStrength = ({
  otherHits,
  clipBest,
  clipStats,
  margin,
}: {
  /** Files found by any source other than CLIP. */
  otherHits: number;
  /** The best raw CLIP similarity, if CLIP returned anything. */
  clipBest: number | undefined;
  clipStats: ScoreStats | undefined;
  margin: number;
}): MatchStrength => {
  if (otherHits > 0 || clipBest === undefined || !clipStats) return { weak: false };
  if (clipStats.count < MIN_PHOTOS_TO_JUDGE || clipStats.std <= 0) return { weak: false };
  const clipBestZ = (clipBest - clipStats.mean) / clipStats.std;
  const clipBarZ = chanceBestZ(clipStats.count) + margin;
  return { weak: clipBestZ < clipBarZ, clipBestZ, clipBarZ };
};
