import { describe, expect, it } from "@jest/globals";
import type { AsyncSqlite } from "../../common/asyncSqlite.ts";
import { FaceClusterEngine } from "./faceClusterEngine.ts";
import { encodeEmbedding } from "../../indexDatabase/embeddingCodec.ts";

const DIMENSION = 128;
const CLUSTERS = 2500;

/** A repeatable unit vector; two different seeds are nowhere near similar. */
const direction = (seed: number): Float32Array => {
  let state = seed + 1;
  const vector = Float32Array.from({ length: DIMENSION }, () => {
    state = (state * 48271) % 2147483647;
    return state / 2147483647 - 0.5;
  });
  const length = Math.hypot(...vector);
  return vector.map((value) => value / length);
};

describe("FaceClusterEngine loading", () => {
  it("reads every cluster, a bounded number at a time", async () => {
    const stored = Array.from({ length: CLUSTERS }, (_, index) => ({
      id: index + 1,
      centroid: Buffer.from(direction(index + 1).buffer),
      weight: 1,
      similarityRefreshedWeight: 1,
      radius: null,
      anchorCentroid: null,
      anchorCount: 0,
    }));
    const pageSizes: number[] = [];
    const statements: Array<{ sql: string; params: unknown[] }> = [];
    const db = {
      get: () => Promise.resolve(undefined),
      all: (_sql: string, afterId: number, limit: number) => {
        const page = stored.filter(({ id }) => id > afterId).slice(0, limit);
        pageSizes.push(page.length);
        return Promise.resolve(page);
      },
      transaction: (batch: typeof statements) => {
        statements.push(...batch);
        return Promise.resolve();
      },
    } as unknown as AsyncSqlite;

    // One face of the last person loaded, and one of nobody known.
    await new FaceClusterEngine(db).assignFaces([
      { id: 1, embedding: encodeEmbedding(direction(CLUSTERS)), confidence: 0.9 },
      { id: 2, embedding: encodeEmbedding(direction(CLUSTERS + 50)), confidence: 0.9 },
    ]);

    expect(pageSizes).toEqual([1000, 1000, 500]);
    const assignments = statements
      .filter(({ sql }) => sql.startsWith("UPDATE faces SET clusterId"))
      .map(({ params }) => [params[2], params[0]]);
    expect(assignments).toEqual([
      [1, CLUSTERS],
      [2, CLUSTERS + 1],
    ]);
  });
});
