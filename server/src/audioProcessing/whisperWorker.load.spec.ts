import { describe, expect, it } from "@jest/globals";

// whisperWorker.spec.ts mocks the compute-worker registry, which hides
// module-load ordering bugs: the real suspension hook calls its listener at
// once, so the listener must not run before the worker client exists.
describe("whisperWorker module", () => {
  it("loads against the real compute-worker registry", async () => {
    await expect(import("./whisperWorker.ts")).resolves.toBeDefined();
  });
});
