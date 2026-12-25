import { describe, expect, it } from "@jest/globals";
import { encodeEmbedding } from "../../indexDatabase/embeddingCodec.ts";
import { matchRedetectedFaces } from "./matchRedetectedFaces.ts";

const alice = new Float64Array([1, 0, 0, 0]);
const bob = new Float64Array([0, 1, 0, 0]);
const left = { x: 0.25, y: 0.5, width: 0.2, height: 0.2 };
const right = { x: 0.75, y: 0.5, width: 0.2, height: 0.2 };
const stored = (id: number, box: typeof left, embedding: Float64Array, frameTimeMs: number | null = null) => ({
  id,
  box,
  frameTimeMs,
  embedding: encodeEmbedding(embedding) ?? null,
});

describe("matchRedetectedFaces", () => {
  it("pairs each fresh face with the stored face in the same place with the same person", () => {
    const matched = matchRedetectedFaces(
      [stored(1, left, alice), stored(2, right, bob)],
      [
        { box: { ...right, x: 0.76 }, embedding: bob },
        { box: left, embedding: alice },
      ],
    );
    expect([...matched.entries()]).toEqual([
      [1, 1],
      [0, 2],
    ]);
  });

  it("keeps nothing when a different person stands in the same place", () => {
    expect(matchRedetectedFaces([stored(1, left, alice)], [{ box: left, embedding: bob }]).size).toBe(0);
  });

  it("keeps nothing for a face that moved", () => {
    expect(matchRedetectedFaces([stored(1, left, alice)], [{ box: right, embedding: alice }]).size).toBe(0);
  });

  it("pairs a stored face once, and never pairs video faces", () => {
    expect(
      matchRedetectedFaces([stored(1, left, alice)], [
        { box: left, embedding: alice },
        { box: left, embedding: alice },
      ]).size,
    ).toBe(1);
    expect(
      matchRedetectedFaces([stored(1, left, alice, 500)], [{ box: left, frameTimeMs: 500, embedding: alice }]).size,
    ).toBe(0);
  });
});
