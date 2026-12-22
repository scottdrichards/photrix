import { describe, expect, it } from "@jest/globals";
import { dotProduct } from "./dotProduct.ts";

describe("dotProduct", () => {
  it("scores identical unit vectors 1 and orthogonal ones 0", () => {
    const v = new Float32Array([0.6, 0.8, 0]);
    expect(dotProduct(v, v)).toBeCloseTo(1, 5);
    expect(dotProduct(new Float32Array([1, 0]), new Float32Array([0, 1]))).toBe(0);
  });

  it("adds the tail past the last group of four", () => {
    const ones = new Float32Array(7).fill(1);
    expect(dotProduct(ones, ones)).toBe(7);
  });

  it("stops at the shorter vector", () => {
    expect(dotProduct(new Float32Array([1, 2, 3]), new Float32Array([1, 1]))).toBe(3);
  });
});
