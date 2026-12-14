import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { mkdtempSync, writeFileSync, readFileSync, accessSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { overrideConfig } from "../config/config.fixture.ts";

afterEach(() => {
  jest.resetModules();
  overrideConfig({ CACHE_DIR: undefined });
  overrideConfig({ HLS_CACHE_DIR: undefined });
});

describe("prepareMultibitrateHLSStructure", () => {
  it("writes a master playlist advertising every variant for ABR, and creates their dirs", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "photrix-abr-prepare-"));
    overrideConfig({ CACHE_DIR: root });
    overrideConfig({ HLS_CACHE_DIR: root });
    const source = path.join(root, "video.mp4");
    writeFileSync(source, "video");

    const {
      prepareMultibitrateHLSStructure,
      getMasterPlaylistPath,
      getMultibitrateHLSDirectory,
    } = await import("./hlsLayout.ts");

    await prepareMultibitrateHLSStructure(source, { width: 1920, height: 1080 });

    const hlsDir = getMultibitrateHLSDirectory(source);
    const master = readFileSync(getMasterPlaylistPath(hlsDir), "utf-8");
    expect(master).toContain("#EXT-X-STREAM-INF");
    // All variants are advertised so the player can adapt between them mid-stream.
    expect(master).toContain("360p/playlist.m3u8");
    expect(master).toContain("720p/playlist.m3u8");
    expect(master).toContain("1080p/playlist.m3u8");
    // Lowest bitrate listed first so the player starts conservatively.
    expect(master.indexOf("360p")).toBeLessThan(master.indexOf("1080p"));
    // Every variant directory exists.
    for (const h of ["360p", "720p", "1080p"]) {
      expect(() => accessSync(path.join(hlsDir, h))).not.toThrow();
    }
  });
});

describe("the 4K rung (feedback #165)", () => {
  const prepare = async (size: { width?: number | null; height?: number | null }) => {
    const root = mkdtempSync(path.join(os.tmpdir(), "photrix-abr-uhd-"));
    overrideConfig({ CACHE_DIR: root });
    overrideConfig({ HLS_CACHE_DIR: root });
    const source = path.join(root, "video.mp4");
    writeFileSync(source, "video");
    const mod = await import("./hlsLayout.ts");
    await mod.prepareMultibitrateHLSStructure(source, size);
    const hlsDir = mod.getMultibitrateHLSDirectory(source);
    return { master: readFileSync(mod.getMasterPlaylistPath(hlsDir), "utf-8"), hlsDir };
  };

  it("is offered, last, for a 4K source, landscape or portrait", async () => {
    for (const size of [
      { width: 3840, height: 2160 },
      { width: 2160, height: 3840 },
    ]) {
      jest.resetModules();
      const { master, hlsDir } = await prepare(size);
      expect(master).toContain("RESOLUTION=3840x2160");
      expect(master).toContain("2160p/playlist.m3u8");
      expect(master.indexOf("1080p")).toBeLessThan(master.indexOf("2160p"));
      expect(() => accessSync(path.join(hlsDir, "2160p"))).not.toThrow();
    }
  });

  it("is not offered for a smaller or unknown-size source", async () => {
    for (const size of [
      { width: 2560, height: 1440 },
      { width: 1080, height: 1920 },
      { width: null, height: null },
    ]) {
      jest.resetModules();
      const { master, hlsDir } = await prepare(size);
      expect(master).not.toContain("2160p");
      expect(() => accessSync(path.join(hlsDir, "2160p"))).toThrow();
    }
  });

  it("is never served for a source too small for it", async () => {
    const { clampToSupportedHeight } = await import("./hlsLayout.ts");
    const uhd = { width: 3840, height: 2160 };
    const hd = { width: 1920, height: 1080 };
    expect(clampToSupportedHeight(2160, uhd)).toBe(2160);
    expect(clampToSupportedHeight(2160, hd)).toBe(1080);
    expect(clampToSupportedHeight(1080, hd)).toBe(1080);
    expect(clampToSupportedHeight(999, uhd)).toBe(720);
  });
});
