import { afterAll, beforeAll, describe, expect, it, jest } from "@jest/globals";
import { mkdtemp } from "fs/promises";
import { tmpdir } from "os";
import { join, relative } from "path";
import { faceCropRegion } from "@photrix/api-contract/face-crop";
import { overrideConfig } from "../config/config.fixture.ts";
import type { IndexDatabase } from "../indexDatabase/indexDatabase.ts";
import { parseCrop } from "../requestHandlers/files/fileHandlingContext.ts";

let mod: typeof import("./faceCropBackfill.ts");
let convert: typeof import("./convertImage.ts");
let video: typeof import("../videoProcessing/videoUtils.ts");
let root: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "photrix-face-crops-"));
  overrideConfig({ CACHE_DIR: root });
  mod = await import("./faceCropBackfill.ts");
  convert = await import("./convertImage.ts");
  video = await import("../videoProcessing/videoUtils.ts");
});

afterAll(() => {
  overrideConfig({ CACHE_DIR: undefined });
});

const box = {
  x: 0.4234567891,
  y: 0.3141592653,
  width: 0.0871828182,
  height: 0.1618033988,
};

const face = (overrides: Record<string, unknown> = {}) => ({
  path: "/people/a.jpg",
  fileName: "a.jpg",
  box,
  mimeType: "image/jpeg" as string | null,
  dimensionWidth: null,
  dimensionHeight: null,
  regions: null,
  faceId: 7,
  ...overrides,
});

const cropOf = (faceBox: typeof box) => {
  const { x, y, w, h } = faceCropRegion(faceBox);
  return { x, y, width: w, height: h };
};

describe("faceCropRegion", () => {
  it("grows the face box by the margin and keeps it inside the photo", () => {
    const centred = faceCropRegion({ x: 0.5, y: 0.5, width: 0.1, height: 0.2 });
    expect(centred.w).toBeCloseTo(0.22, 10);
    expect(centred.h).toBeCloseTo(0.44, 10);
    expect(centred.x).toBeCloseTo(0.39, 10);
    expect(centred.y).toBeCloseTo(0.28, 10);
    // A face in the corner: the region is pushed back inside.
    const corner = faceCropRegion({ x: 0.98, y: 0.01, width: 0.2, height: 0.2 });
    expect(corner.x + corner.w).toBeLessThanOrEqual(1);
    expect(corner.y).toBe(0);
    // A face bigger than the photo allows: the whole photo.
    expect(faceCropRegion({ x: 0.5, y: 0.5, width: 0.9, height: 0.9 })).toEqual({
      x: 0,
      y: 0,
      w: 1,
      h: 1,
    });
  });
});

describe("the cache file of a face crop", () => {
  it("keeps the name existing caches use", () => {
    // Written out on purpose: a change here orphans every crop already made.
    expect(
      relative(root, convert.getImageCropCachePath("/library/a.jpg", cropOf(box), 320)),
    ).toBe("media/root/library/a/320.crop_32756_13618_19180_35597.webp");
    expect(
      relative(
        root,
        video.getVideoFrameCropCachePath("/library/b.mp4", 1500, cropOf(box), 320),
      ),
    ).toBe("media/root/library/b/frame.1500.320.crop_32756_13618_19180_35597.jpg");
  });

  it("is the one a request for the client's URL looks for", () => {
    for (const faceBox of [
      box,
      { x: 0.98, y: 0.01, width: 0.2, height: 0.2 },
      { x: 1 / 3, y: 2 / 3, width: 1 / 7, height: 1 / 9 },
    ]) {
      const { x, y, w, h } = faceCropRegion(faceBox);
      const requested = parseCrop(`${x},${y},${w},${h}`);
      expect(requested).toEqual(cropOf(faceBox));
    }
  });
});

describe("listPeopleFaces", () => {
  it("lists the people the People tab shows, without the hidden ones", async () => {
    const hidden = { rating: [1] };
    const queryFaceClusters = jest.fn(async () => ({
      clusters: [{ representative: face() }],
    }));
    const database = (filter: unknown) =>
      ({
        maintenance: { getDefaultExclusionFilter: async () => filter },
        faceClusters: { queryFaceClusters },
      }) as unknown as IndexDatabase;

    expect(await mod.listPeopleFaces(database(hidden))).toEqual([face()]);
    expect(queryFaceClusters).toHaveBeenLastCalledWith({
      filter: { operation: "not", conditions: [hidden] },
    });
    await mod.listPeopleFaces(database(null));
    expect(queryFaceClusters).toHaveBeenLastCalledWith({ filter: {} });
  });
});

describe("planFaceCropWork", () => {
  it("plans a decode for an image face that has no crop yet", async () => {
    expect(await mod.planFaceCropWork("/library", face())).toMatchObject({
      readBytes: 5 * 1024 * 1024,
    });
  });

  it("has nothing to cut for a video face with no frame, and a frame crop otherwise", async () => {
    const noFrame = face({
      path: "/clips/b.mp4",
      fileName: "b.mp4",
      mimeType: "video/mp4",
    });
    expect(await mod.planFaceCropWork("/library", noFrame)).toBeNull();
    expect(
      await mod.planFaceCropWork("/library", { ...noFrame, frameTimeMs: 1500 }),
    ).not.toBeNull();
  });
});
