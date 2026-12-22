import { describe, expect, it } from "@jest/globals";
import path from "node:path";
import { overrideConfig } from "../config/config.fixture.ts";
import {
  getMirroredCacheBaseDirectory,
  getMirroredCachedFilePath,
  getMirroredHLSDirectory,
} from "./cacheUtils.ts";

describe("mirrored cache paths", () => {
  overrideConfig({ CACHE_DIR: "/cache", HLS_CACHE_DIR: "/hls" });

  it("keeps the layout existing caches were written with", () => {
    expect(getMirroredCacheBaseDirectory("/library/album/a.jpg")).toBe(
      "/cache/media/root/library/album/a",
    );
    expect(getMirroredCachedFilePath("/library/album/a.b.jpg", 320, "webp")).toBe(
      "/cache/media/root/library/album/a.b/320.webp",
    );
    expect(getMirroredHLSDirectory("/library/album/a.mov", "v1")).toBe(
      "/hls/root/library/album/a/hls/v1",
    );
    expect(getMirroredCacheBaseDirectory("/library/album/..notes.jpg")).toBe(
      "/cache/media/root/library/album/..notes",
    );
    expect(getMirroredCacheBaseDirectory("/library/album/.jpg")).toBe(
      "/cache/media/root/library/album/.jpg",
    );
  });

  it.each(["..jpg", "...jpg"])("gives a file named %s a folder of its own", (name) => {
    const source = path.join("/library/album", name);
    for (const [directory, parent] of [
      [getMirroredCacheBaseDirectory(source), "/cache/media/root/library/album"],
      [path.dirname(getMirroredHLSDirectory(source)), "/hls/root/library/album"],
    ]) {
      expect(path.dirname(directory)).toBe(parent);
    }
  });
});
