import { dotProduct } from "../../common/dotProduct.ts";
import { suggestCutoff } from "./faceReview.ts";

// The library-wide optimiser (idea 3 in faceReview.ts): which people to merge,
// which to tighten with a radius, and how to cut one cluster into two. Pure,
// like the rest of review/: plain vectors in, proposals out.

export type OptimizeCluster = {
  /** Person-level id (the canonical root when centroids have been merged). */
  id: string;
  name: string | null;
  count: number;
  /** Unit-length centroid. */
  vector: Float32Array;
  /** Member similarities to this centroid, sorted descending. */
  similarities: number[];
};

export type MergeProposal = {
  kind: "merge";
  targetId: string;
  sourceId: string;
  similarity: number;
  targetName: string | null;
  sourceName: string | null;
  /**
   * True when both sides already carry *different* names. The pair still gets
   * reported — near-identical centroids under two names is worth a human look
   * either way — but it must never be applied in bulk, because the usual cause
   * is two genuinely similar relatives rather than a duplicate.
   */
  nameConflict: boolean;
};

export type TightenProposal = {
  kind: "tighten";
  clusterId: string;
  name: string | null;
  threshold: number;
  /** How many members fall below the proposed radius. */
  affected: number;
  gap: number;
};

export type OptimizeProposal = MergeProposal | TightenProposal;

/**
 * Two person centroids at least this similar are proposed as one person. It
 * sits *above* the clustering threshold on purpose: at the clustering
 * threshold the two would already have been one cluster, so anything that
 * survived as separate needs stronger evidence than the engine itself uses.
 */
export const MERGE_PROPOSAL_THRESHOLD = 0.75;

/** Outer-loop rows between event-loop yields; a power of two so the test is a mask. */
const YIELD_EVERY_ROWS = 64;

/**
 * Produces a dry-run repair plan for the whole library: which people to merge,
 * and which to tighten with a radius.
 *
 * Async only to yield the event loop — it does no I/O and stays deterministic.
 *
 * Every proposal is evidence plus an action, never an applied change — the
 * caller applies them one at a time. Merges are ordered by similarity so the
 * most obvious duplicates are decided first, and each source appears at most
 * once so applying the list top-down can't try to move a cluster twice.
 */
export const planOptimization = async (
  clusters: OptimizeCluster[],
  options: { mergeThreshold?: number; maxProposals?: number } = {},
): Promise<OptimizeProposal[]> => {
  const mergeThreshold = options.mergeThreshold ?? MERGE_PROPOSAL_THRESHOLD;
  const maxProposals = options.maxProposals ?? 50;

  // Group first, then choose one target per group.
  //
  // Pairwise proposals alone produce chains — A absorbs B while B absorbs C —
  // so applying the list top-down moves a cluster that has already moved. Union
  // -find collapses each connected set of near-identical centroids into one
  // group with a single destination, which makes every proposal independent of
  // every other and safe to apply (or skip) in any order.
  const parent = new Map<string, string>(clusters.map((c) => [c.id, c.id]));
  const find = (id: string): string => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root)!;
    // Path compression, so a long chain doesn't re-walk on every lookup.
    let walk = id;
    while (parent.get(walk) !== root) {
      const next = parent.get(walk)!;
      parent.set(walk, root);
      walk = next;
    }
    return root;
  };

  for (let i = 0; i < clusters.length; i += 1) {
    // Cooperative yield. This loop is quadratic in the number of people and the
    // server is single-threaded, so without it a plan stalls every other
    // request on the box for its whole duration. Measured on the real library
    // (2026-09-20): 3684 person-level candidates, 6.8M pairs of 512-dim
    // vectors, ~15 s of CPU. That is tolerable for an explicit, dry-run action
    // *because* it yields; it would not be as a blocking call. If it ever needs
    // to be faster, prefilter pairs on a low-dimensional random projection
    // before spending a full dot product on them.
    if ((i & (YIELD_EVERY_ROWS - 1)) === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    for (let j = i + 1; j < clusters.length; j += 1) {
      if (dotProduct(clusters[i].vector, clusters[j].vector) < mergeThreshold) continue;
      const rootA = find(clusters[i].id);
      const rootB = find(clusters[j].id);
      if (rootA !== rootB) parent.set(rootB, rootA);
    }
  }

  const byId = new Map(clusters.map((c) => [c.id, c]));
  const groups = new Map<string, OptimizeCluster[]>();
  for (const cluster of clusters) {
    const root = find(cluster.id);
    const group = groups.get(root);
    if (group) group.push(cluster);
    else groups.set(root, [cluster]);
  }

  const dedupedMerges: MergeProposal[] = [];
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    // A named cluster outranks an unnamed one whatever the count — the name is
    // the thing the user cares about keeping — and among equals the largest
    // wins, since it has the best-supported centroid.
    const target = [...group].sort((a, b) =>
      Boolean(a.name) !== Boolean(b.name) ? (a.name ? -1 : 1) : b.count - a.count,
    )[0];
    for (const source of group) {
      if (source.id === target.id) continue;
      dedupedMerges.push({
        kind: "merge",
        targetId: target.id,
        sourceId: source.id,
        similarity: dotProduct(byId.get(target.id)!.vector, source.vector),
        targetName: target.name,
        sourceName: source.name,
        nameConflict: Boolean(target.name && source.name && target.name !== source.name),
      });
    }
  }
  dedupedMerges.sort((x, y) => y.similarity - x.similarity);

  const tightens: TightenProposal[] = [];
  for (const cluster of clusters) {
    const cutoff = suggestCutoff(cluster.similarities);
    if (!cutoff) continue;
    tightens.push({
      kind: "tighten",
      clusterId: cluster.id,
      name: cluster.name,
      threshold: cutoff.threshold,
      affected: cluster.similarities.length - cutoff.keepCount,
      gap: cutoff.gap,
    });
  }
  tightens.sort((x, y) => y.affected - x.affected);

  return [...dedupedMerges, ...tightens].slice(0, maxProposals);
};

type SplitLobe = {
  faceIds: number[];
  centroid: Float32Array;
};

type SplitPlan = {
  lobes: [SplitLobe, SplitLobe];
  /** Cosine similarity between the two lobe centroids — lower means a cleaner split. */
  crossSimilarity: number;
};

/**
 * Two-means over one cluster's member vectors, used to answer "is this group
 * actually two people?".
 *
 * Seeded with the two *least* similar members rather than at random, so the
 * result is deterministic — a repair tool that proposes a different split each
 * time it is asked is not usable. Returns null when either lobe would be too
 * small to be a person.
 */
export const planSplit = (
  members: Array<{ faceId: number; vector: Float32Array }>,
  options: { minLobe?: number; iterations?: number } = {},
): SplitPlan | null => {
  const minLobe = options.minLobe ?? 4;
  const iterations = options.iterations ?? 8;
  if (members.length < minLobe * 2) return null;

  let seedA = 0;
  let seedB = 1;
  let worst = Infinity;
  for (let i = 0; i < members.length; i += 1) {
    for (let j = i + 1; j < members.length; j += 1) {
      const similarity = dotProduct(members[i].vector, members[j].vector);
      if (similarity < worst) {
        worst = similarity;
        seedA = i;
        seedB = j;
      }
    }
  }

  const dimension = members[0].vector.length;
  // Copied into freshly-allocated arrays rather than aliasing the seeds: the
  // loop below replaces them anyway, and a copy keeps the buffer type concrete.
  let centroidA = copyOf(members[seedA].vector);
  let centroidB = copyOf(members[seedB].vector);
  let assignment: number[] = [];

  for (let pass = 0; pass < iterations; pass += 1) {
    const next = members.map((member) =>
      dotProduct(member.vector, centroidA) >= dotProduct(member.vector, centroidB)
        ? 0
        : 1,
    );
    const changed =
      assignment.length !== next.length ||
      next.some((value, i) => value !== assignment[i]);
    assignment = next;
    if (!changed) break;

    const sums = [new Float32Array(dimension), new Float32Array(dimension)];
    const counts = [0, 0];
    for (let i = 0; i < members.length; i += 1) {
      const lobe = assignment[i];
      counts[lobe] += 1;
      const vector = members[i].vector;
      for (let d = 0; d < dimension; d += 1) sums[lobe][d] += vector[d];
    }
    if (!counts[0] || !counts[1]) return null;
    centroidA = normalize(sums[0]);
    centroidB = normalize(sums[1]);
  }

  const lobeA = members.filter((_, i) => assignment[i] === 0).map((m) => m.faceId);
  const lobeB = members.filter((_, i) => assignment[i] === 1).map((m) => m.faceId);
  if (lobeA.length < minLobe || lobeB.length < minLobe) return null;

  return {
    lobes: [
      { faceIds: lobeA, centroid: centroidA },
      { faceIds: lobeB, centroid: centroidB },
    ],
    crossSimilarity: dotProduct(centroidA, centroidB),
  };
};

const copyOf = (vector: Float32Array): Float32Array => {
  const out = new Float32Array(vector.length);
  out.set(vector);
  return out;
};

const normalize = (vector: Float32Array): Float32Array => {
  let magnitudeSquared = 0;
  for (let i = 0; i < vector.length; i += 1) magnitudeSquared += vector[i] * vector[i];
  const magnitude = Math.sqrt(magnitudeSquared);
  if (!magnitude) return copyOf(vector);
  const out = new Float32Array(vector.length);
  for (let i = 0; i < vector.length; i += 1) out[i] = vector[i] / magnitude;
  return out;
};
