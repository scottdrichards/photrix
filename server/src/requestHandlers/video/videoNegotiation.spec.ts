import { describe, expect, it } from "@jest/globals";
import {
  negotiateVideoPlayback,
  bandwidthCoversRawFile,
  REASON_DIRECT,
  REASON_DIRECT_OVER_BUDGET,
  REASON_GPU_HLS,
  REASON_NO_PATH,
  REASON_UNPLAYABLE_NO_GPU,
  REASON_PREVIEW_CACHED,
  REASON_PREVIEW_DIRECT,
  REASON_PREVIEW_TRANSCODE,
  REASON_PREVIEW_UNAVAILABLE,
  PREVIEW_MAX_SECONDS,
  shouldReclaimGpuForPlayback,
  maxHeightForUpload,
  type NegotiationDeps,
} from "./videoNegotiation.ts";

// Default file: 100 MB over 60 s ≈ 13.3 Mbps average bitrate, so the 1.5× raw
// threshold is 20 Mbps. Bandwidth of 50 clears it; 10 does not.
const baseDeps = (overrides: Partial<NegotiationDeps> = {}): NegotiationDeps => ({
  getCachedPreviewSeconds: async () => 0,
  isGpuAvailable: async () => false,
  getFileMetadata: async () => ({
    sizeInBytes: 100_000_000,
    duration: 60,
    videoCodec: "h264",
  }),
  isVideoFile: () => true,
  fileExists: async () => true,
  resolveFilePath: (p) => `/storage/${p}`,
  ...overrides,
});

const FAST = 50;
const SLOW = 10;

describe("bandwidthCoversRawFile", () => {
  const meta = { sizeInBytes: 100_000_000, duration: 60 }; // ≈13.3 Mbps → 20 Mbps threshold

  it("is true when measured bandwidth clears the raw bitrate × safety factor", () => {
    expect(bandwidthCoversRawFile(20, meta)).toBe(true);
    expect(bandwidthCoversRawFile(50, meta)).toBe(true);
  });

  it("is false when bandwidth only matches the average bitrate (no headroom)", () => {
    expect(bandwidthCoversRawFile(14, meta)).toBe(false);
  });

  it("is false for unknown bandwidth or missing size/duration", () => {
    expect(bandwidthCoversRawFile(null, meta)).toBe(false);
    expect(bandwidthCoversRawFile(1000, undefined)).toBe(false);
    expect(bandwidthCoversRawFile(1000, { sizeInBytes: 100_000_000, duration: 0 })).toBe(
      false,
    );
  });
});

describe("negotiateVideoPlayback", () => {
  it("returns direct when the link covers the raw file and the codec is playable", async () => {
    const result = await negotiateVideoPlayback(
      { path: "video.mp4", bandwidthMbps: FAST, hevcSupported: false },
      baseDeps(),
    );

    expect(result).toEqual({
      mode: "direct",
      url: expect.stringContaining("/api/files/"),
      reason: REASON_DIRECT,
    });
    expect(result.mode === "direct" && result.url).not.toContain("representation=hls");
  });

  it("skips direct when forceTranscode is set, even on a fast link (stall fallback)", async () => {
    const result = await negotiateVideoPlayback(
      {
        path: "video.mp4",
        bandwidthMbps: FAST,
        hevcSupported: false,
        forceTranscode: true,
      },
      baseDeps({ isGpuAvailable: async () => true }),
    );

    expect(result).toEqual({
      mode: "hls",
      url: expect.stringContaining("representation=hls"),
      reason: REASON_GPU_HLS,
    });
  });

  it("returns direct for HEVC when the client supports HEVC and the link is fast", async () => {
    const result = await negotiateVideoPlayback(
      { path: "video.mp4", bandwidthMbps: FAST, hevcSupported: true },
      baseDeps({
        getFileMetadata: async () => ({
          sizeInBytes: 100_000_000,
          duration: 60,
          videoCodec: "hevc",
        }),
      }),
    );

    expect(result.mode).toBe("direct");
  });

  it("prefers direct over the GPU — a fast link leaves the shared card untouched", async () => {
    const result = await negotiateVideoPlayback(
      { path: "video.mp4", bandwidthMbps: FAST, hevcSupported: false },
      baseDeps({ isGpuAvailable: async () => true }),
    );

    expect(result.mode).toBe("direct");
  });

  it("does NOT go direct when the codec is unplayable, even on a fast link", async () => {
    const result = await negotiateVideoPlayback(
      { path: "video.mp4", bandwidthMbps: FAST, hevcSupported: false },
      baseDeps({
        isGpuAvailable: async () => true,
        getFileMetadata: async () => ({
          sizeInBytes: 100_000_000,
          duration: 60,
          videoCodec: "hevc", // client does not support HEVC → must transcode
        }),
      }),
    );

    expect(result).toEqual({
      mode: "hls",
      url: expect.stringContaining("representation=hls"),
      reason: REASON_GPU_HLS,
    });
  });

  it("transcodes an original whose sound the browser can't play, even on a fast link", async () => {
    // Canon EOS R MP4s record Linear PCM: sent raw, they played with no sound.
    const result = await negotiateVideoPlayback(
      { path: "1V7A5396.MP4", bandwidthMbps: FAST, hevcSupported: true },
      baseDeps({
        isGpuAvailable: async () => true,
        getFileMetadata: async () => ({
          sizeInBytes: 100_000_000,
          duration: 60,
          videoCodec: "h264",
          audioCodec: "pcm_s16le",
        }),
      }),
    );

    expect(result.reason).toBe(REASON_GPU_HLS);
  });

  it("sends AAC sound, or no sound track at all, untranscoded", async () => {
    for (const audioCodec of ["aac", undefined]) {
      const result = await negotiateVideoPlayback(
        { path: "video.mp4", bandwidthMbps: FAST, hevcSupported: false },
        baseDeps({
          isGpuAvailable: async () => true,
          getFileMetadata: async () => ({
            sizeInBytes: 100_000_000,
            duration: 60,
            videoCodec: "h264",
            audioCodec,
          }),
        }),
      );
      expect(result.mode).toBe("direct");
    }
  });

  it("still plays the picture of a PCM original when there is no GPU to add AAC sound", async () => {
    const result = await negotiateVideoPlayback(
      { path: "1V7A5396.MP4", bandwidthMbps: FAST, hevcSupported: false },
      baseDeps({
        getFileMetadata: async () => ({
          sizeInBytes: 100_000_000,
          duration: 60,
          videoCodec: "h264",
          audioCodec: "pcm_s16le",
        }),
      }),
    );

    expect(result.reason).toBe(REASON_DIRECT_OVER_BUDGET);
  });

  it("uses on-the-fly GPU HLS on a slow link", async () => {
    const result = await negotiateVideoPlayback(
      { path: "video.mp4", bandwidthMbps: SLOW, hevcSupported: false },
      baseDeps({ isGpuAvailable: async () => true }),
    );

    expect(result.reason).toBe(REASON_GPU_HLS);
  });

  it("errors on a slow link with no cache and no GPU — never serves raw", async () => {
    const result = await negotiateVideoPlayback(
      { path: "video.mp4", bandwidthMbps: SLOW, hevcSupported: false },
      baseDeps(),
    );

    expect(result).toEqual({ mode: "error", reason: REASON_NO_PATH });
  });

  it("blames the format, not the connection, when the browser can't decode the original", async () => {
    const result = await negotiateVideoPlayback(
      { path: "video.mp4", bandwidthMbps: 500, hevcSupported: false },
      baseDeps({
        getFileMetadata: async () => ({
          sizeInBytes: 1_000_000,
          duration: 60,
          videoCodec: "hevc",
        }),
      }),
    );

    expect(result).toEqual({ mode: "error", reason: REASON_UNPLAYABLE_NO_GPU });
  });

  it("errors when bandwidth is unknown and there is no cache or GPU", async () => {
    const result = await negotiateVideoPlayback(
      { path: "video.mp4", bandwidthMbps: null, hevcSupported: false },
      baseDeps(),
    );

    expect(result.mode).toBe("error");
  });

  it("does not go direct without known size/duration, transcoding instead", async () => {
    const result = await negotiateVideoPlayback(
      { path: "video.mp4", bandwidthMbps: 1000, hevcSupported: false },
      baseDeps({
        isGpuAvailable: async () => true,
        getFileMetadata: async () => ({ videoCodec: "h264" }),
      }),
    );

    expect(result.reason).toBe(REASON_GPU_HLS);
  });

  it("returns error for non-video files", async () => {
    const result = await negotiateVideoPlayback(
      { path: "photo.jpg", bandwidthMbps: SLOW, hevcSupported: false },
      baseDeps({ isVideoFile: () => false }),
    );

    expect(result).toEqual({ mode: "error", reason: "Not a video file" });
  });

  describe("preview mode (grid hover)", () => {
    // A small file: 6 MB over 60 s ≈ 0.8 Mbps, comfortably under the 12 Mbps
    // cheap-read ceiling and covered by any of the bandwidths used here.
    const smallFile = {
      getFileMetadata: async () => ({
        sizeInBytes: 6_000_000,
        duration: 60,
        videoCodec: "h264",
      }),
    };

    it("uses cached low-rendition segments and bounds playback to them", async () => {
      const result = await negotiateVideoPlayback(
        { path: "video.mp4", bandwidthMbps: SLOW, hevcSupported: false, preview: true },
        baseDeps({ getCachedPreviewSeconds: async () => 3 }),
      );

      expect(result).toEqual({
        mode: "hls",
        url: expect.stringContaining("variant=360"),
        reason: REASON_PREVIEW_CACHED,
        previewMaxSeconds: 3,
      });
    });

    it("clamps the advertised preview length to the hard cap", async () => {
      const result = await negotiateVideoPlayback(
        { path: "video.mp4", bandwidthMbps: SLOW, hevcSupported: false, preview: true },
        baseDeps({ getCachedPreviewSeconds: async () => 120 }),
      );

      expect(result.mode === "hls" && result.previewMaxSeconds).toBe(PREVIEW_MAX_SECONDS);
    });

    it("prefers cached segments over reading the raw original", async () => {
      const result = await negotiateVideoPlayback(
        { path: "video.mp4", bandwidthMbps: FAST, hevcSupported: false, preview: true },
        baseDeps({ ...smallFile, getCachedPreviewSeconds: async () => 2 }),
      );

      expect(result.reason).toBe(REASON_PREVIEW_CACHED);
    });

    it("reads the raw original for a small, playable file on a fast link", async () => {
      const result = await negotiateVideoPlayback(
        { path: "video.mp4", bandwidthMbps: FAST, hevcSupported: false, preview: true },
        baseDeps(smallFile),
      );

      expect(result).toEqual({
        mode: "direct",
        url: expect.not.stringContaining("representation=hls"),
        reason: REASON_PREVIEW_DIRECT,
        previewMaxSeconds: PREVIEW_MAX_SECONDS,
      });
    });

    it("falls back to a live 360p transcode when nothing is cached and a GPU is available", async () => {
      const result = await negotiateVideoPlayback(
        { path: "video.mp4", bandwidthMbps: SLOW, hevcSupported: false, preview: true },
        baseDeps({ isGpuAvailable: async () => true }),
      );

      expect(result).toEqual({
        mode: "hls",
        url: expect.stringContaining("variant=360"),
        reason: REASON_PREVIEW_TRANSCODE,
      });
      // No cap: a live encode plays for as long as the hover lasts.
      expect(result.mode === "hls" && result.previewMaxSeconds).toBeUndefined();
    });

    it("falls back to a live transcode for a high-bitrate original even when the link could carry it", async () => {
      // 100 MB / 60 s ≈ 13.3 Mbps — over the cheap-read ceiling, so no raw preview,
      // but a GPU is available for a real encode.
      const result = await negotiateVideoPlayback(
        { path: "video.mp4", bandwidthMbps: 1000, hevcSupported: false, preview: true },
        baseDeps({ isGpuAvailable: async () => true }),
      );

      expect(result.reason).toBe(REASON_PREVIEW_TRANSCODE);
    });

    it("falls back to a live transcode for a codec it can't read raw", async () => {
      // The source is HEVC (unplayable without HEVC support), but the HLS encode
      // always outputs h264, so a live transcode still works.
      const result = await negotiateVideoPlayback(
        { path: "video.mp4", bandwidthMbps: FAST, hevcSupported: false, preview: true },
        baseDeps({
          isGpuAvailable: async () => true,
          getFileMetadata: async () => ({
            sizeInBytes: 6_000_000,
            duration: 60,
            videoCodec: "hevc",
          }),
        }),
      );

      expect(result.reason).toBe(REASON_PREVIEW_TRANSCODE);
    });

    it("declines when there's no GPU for a live transcode either", async () => {
      const result = await negotiateVideoPlayback(
        { path: "video.mp4", bandwidthMbps: SLOW, hevcSupported: false, preview: true },
        baseDeps(),
      );

      expect(result).toEqual({ mode: "error", reason: REASON_PREVIEW_UNAVAILABLE });
    });

    it("declines when bandwidth was never measured and there's no GPU", async () => {
      const result = await negotiateVideoPlayback(
        { path: "video.mp4", bandwidthMbps: null, hevcSupported: false, preview: true },
        baseDeps(smallFile),
      );

      expect(result.reason).toBe(REASON_PREVIEW_UNAVAILABLE);
    });
  });

  it("returns error when file does not exist", async () => {
    const result = await negotiateVideoPlayback(
      { path: "missing.mp4", bandwidthMbps: SLOW, hevcSupported: false },
      baseDeps({ fileExists: async () => false }),
    );

    expect(result).toEqual({ mode: "error", reason: "File not found" });
  });
});

describe("shouldReclaimGpuForPlayback", () => {
  const liveEncode = { mode: "hls" as const, url: "/x", reason: REASON_GPU_HLS };
  const livePreview = {
    mode: "hls" as const,
    url: "/x",
    reason: REASON_PREVIEW_TRANSCODE,
  };
  const cached = { mode: "hls" as const, url: "/x", reason: REASON_PREVIEW_CACHED };
  const direct = { mode: "direct" as const, url: "/x", reason: REASON_DIRECT };

  it("reclaims for a fresh NVIDIA encode, full or preview", () => {
    expect(shouldReclaimGpuForPlayback(liveEncode, { vendor: "nvidia" })).toBe(true);
    expect(shouldReclaimGpuForPlayback(livePreview, { vendor: "nvidia" })).toBe(true);
  });

  it("leaves the ML workers alone when the encoder is not on the CUDA device", () => {
    expect(shouldReclaimGpuForPlayback(liveEncode, { vendor: "intel" })).toBe(false);
    expect(shouldReclaimGpuForPlayback(livePreview, { vendor: "intel" })).toBe(false);
    expect(shouldReclaimGpuForPlayback(liveEncode, { vendor: "amd" })).toBe(false);
    expect(shouldReclaimGpuForPlayback(liveEncode, null)).toBe(false);
  });

  it("never reclaims when no encode happens", () => {
    expect(shouldReclaimGpuForPlayback(cached, { vendor: "nvidia" })).toBe(false);
    expect(shouldReclaimGpuForPlayback(direct, { vendor: "nvidia" })).toBe(false);
  });
});

describe("sharing the server's upload (availableUploadMbps)", () => {
  // The default file needs 20 Mbps (≈13.3 average × 1.5) to go direct.
  it("plays direct only when the original fits in what's left of the upload", async () => {
    const roomy = await negotiateVideoPlayback(
      {
        path: "video.mp4",
        bandwidthMbps: FAST,
        hevcSupported: false,
        availableUploadMbps: 30,
      },
      baseDeps({ isGpuAvailable: async () => true }),
    );
    expect(roomy).toMatchObject({ mode: "direct", reason: REASON_DIRECT });

    const busy = await negotiateVideoPlayback(
      {
        path: "video.mp4",
        bandwidthMbps: FAST,
        hevcSupported: false,
        availableUploadMbps: 12,
      },
      baseDeps({ isGpuAvailable: async () => true }),
    );
    expect(busy).toMatchObject({ mode: "hls", reason: REASON_GPU_HLS, maxHeight: 1080 });
    expect(busy.mode === "hls" && busy.url).toContain("&maxHeight=1080");
  });

  it("offers every quality when the upload has room for the top one", async () => {
    const result = await negotiateVideoPlayback(
      {
        path: "video.mp4",
        bandwidthMbps: SLOW,
        hevcSupported: false,
        availableUploadMbps: 40,
      },
      baseDeps({ isGpuAvailable: async () => true }),
    );
    expect(result).toEqual({
      mode: "hls",
      url: expect.not.stringContaining("maxHeight"),
      reason: REASON_GPU_HLS,
    });
  });

  it("caps a new viewer to the qualities that fit when the upload is nearly spent", async () => {
    const result = await negotiateVideoPlayback(
      {
        path: "video.mp4",
        bandwidthMbps: SLOW,
        hevcSupported: false,
        availableUploadMbps: 1,
      },
      baseDeps({ isGpuAvailable: async () => true }),
    );
    expect(result).toMatchObject({ mode: "hls", maxHeight: 360 });
  });

  it("with no GPU for a smaller copy, plays the original past the budget rather than not at all", async () => {
    const result = await negotiateVideoPlayback(
      {
        path: "video.mp4",
        bandwidthMbps: FAST,
        hevcSupported: false,
        availableUploadMbps: 5,
      },
      baseDeps(),
    );
    expect(result).toMatchObject({ mode: "direct", reason: REASON_DIRECT_OVER_BUDGET });
  });

  it("keeps a grid preview of the original inside the budget too", async () => {
    const small = async () => ({
      sizeInBytes: 30_000_000,
      duration: 60,
      videoCodec: "h264",
    }); // 4 Mbps
    const fits = await negotiateVideoPlayback(
      {
        path: "v.mp4",
        bandwidthMbps: FAST,
        hevcSupported: false,
        preview: true,
        availableUploadMbps: 10,
      },
      baseDeps({ getFileMetadata: small }),
    );
    expect(fits).toMatchObject({ mode: "direct", reason: REASON_PREVIEW_DIRECT });
    const full = await negotiateVideoPlayback(
      {
        path: "v.mp4",
        bandwidthMbps: FAST,
        hevcSupported: false,
        preview: true,
        availableUploadMbps: 2,
      },
      baseDeps({ getFileMetadata: small }),
    );
    expect(full).toMatchObject({ mode: "error", reason: REASON_PREVIEW_UNAVAILABLE });
  });
});

describe("maxHeightForUpload", () => {
  it("is null with no budget or room for the top quality", () => {
    expect(maxHeightForUpload(null)).toBeNull();
    expect(maxHeightForUpload(undefined)).toBeNull();
    expect(maxHeightForUpload(25)).toBeNull(); // 4K: 16 Mbps × 1.25
  });

  it("is the highest quality whose bitrate, with headroom, fits", () => {
    expect(maxHeightForUpload(19)).toBe(1080); // 5 × 1.25 = 6.25
    expect(maxHeightForUpload(6)).toBe(720); // 2.5 × 1.25 = 3.125
    expect(maxHeightForUpload(3)).toBe(360); // 0.8 × 1.25 = 1
  });

  it("never goes below the lowest quality", () => {
    expect(maxHeightForUpload(0)).toBe(360);
  });
});
