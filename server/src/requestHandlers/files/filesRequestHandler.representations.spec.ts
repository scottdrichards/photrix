import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { once } from "node:events";
import type http from "node:http";
import type { IndexDatabase } from "../../indexDatabase/indexDatabase.ts";
import type { TaskOrchestrator } from "../../taskOrchestrator/taskOrchestrator.ts";
import { getMirroredCachedFilePath } from "../../common/cacheUtils.ts";

// A module mocked in one test stays mocked for every later test in this file
// (resetModules doesn't unregister it), so a partial mock must keep the real
// module's other exports or every later import of it fails.
const actualVideoMetadata = await import("../../videoProcessing/getVideoMetadata.ts");

// The handler imports the share-video export, which imports the HLS module
// several tests below replace with a partial mock. Stand the export in for
// the whole file so that import always resolves.
const exportShareVideo =
  jest.fn<(filePath: string, shortSide: number) => Promise<string>>();
jest.unstable_mockModule("../../videoProcessing/exportShareVideo.ts", () => ({
  exportShareVideo,
  parseShareVideoShortSide: (value: string | null) => (value === "720" ? 720 : 1080),
}));

const baseOrchestrator: TaskOrchestrator = {
  setPerformBackgroundTasks: () => {},
  getPerformBackgroundTasks: () => true,
  getBackgroundTaskStatus: async () => [],
  addTask: () => {},
  onQueueExhausted: () => {},
  noteUserActivity: () => {},
  beginUserRequest: () => ({ release: () => {}, refresh: () => {} }),
  getDiagnosticsSnapshot: () => ({
    processBackgroundTasks: true,
    activeRequests: 0,
    activeLeases: [],
    userActive: false,
    overloaded: false,
    dutyOff: false,
    workersSuspended: false,
    queueLengths: { blocking: 0, implied: 0, background: 0 },
    runningTasks: [],
    resourcesInUse: { gpu: 0, cpu: 0, disk: 0, network: 0, memoryMB: 0 },
  }),
};

const createStreamingResponse = () => {
  const res = new PassThrough() as unknown as http.ServerResponse & {
    statusCode?: number;
    headers?: Record<string, unknown>;
  };

  res.writeHead = ((statusCode: number, headers?: Record<string, unknown>) => {
    res.statusCode = statusCode;
    res.headers = headers;
    return res;
  }) as http.ServerResponse["writeHead"];

  return res;
};

const createJsonResponse = () => {
  let body = "";
  const res = {
    headersSent: false,
    writeHead: jest.fn(() => {
      (res as { headersSent: boolean }).headersSent = true;
      return res;
    }),
    end: jest.fn((chunk?: string) => {
      if (chunk) {
        body += chunk;
      }
      return res;
    }),
  } as unknown as http.ServerResponse;

  return { res, getBody: () => body };
};

afterEach(() => {
  jest.resetModules();
  jest.restoreAllMocks();
});

describe("filesRequestHandler representation paths", () => {
  it("serves the converted MP4 for representation=shareMp4 at the requested size", async () => {
    const storageRoot = mkdtempSync(path.join(os.tmpdir(), "photrix-files-sharemp4-"));
    const sourceFile = path.join(storageRoot, "clip.mov");
    const converted = path.join(storageRoot, "cache", "share.720.mp4");
    mkdirSync(path.dirname(converted), { recursive: true });
    writeFileSync(sourceFile, "source");
    writeFileSync(converted, "mp4-content");
    exportShareVideo.mockReset();
    exportShareVideo.mockResolvedValue(converted);

    const { filesEndpointRequestHandler } = await import("./filesRequestHandler.ts");
    const res = createStreamingResponse();
    const chunks: Buffer[] = [];
    res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));

    await filesEndpointRequestHandler(
      {
        url: "/api/files/clip.mov?representation=shareMp4&size=720",
        headers: { host: "localhost" },
      } as http.IncomingMessage & Required<Pick<http.IncomingMessage, "url">>,
      res,
      { database: {} as IndexDatabase, storageRoot, taskOrchestrator: baseOrchestrator },
    );
    await once(res, "end");

    expect(exportShareVideo).toHaveBeenCalledWith(sourceFile, 720);
    expect(res.statusCode).toBe(200);
    expect(res.headers?.["Content-Type"]).toBe("video/mp4");
    expect(Buffer.concat(chunks).toString()).toBe("mp4-content");
  });

  it("refuses shareMp4 for a photo", async () => {
    const storageRoot = mkdtempSync(
      path.join(os.tmpdir(), "photrix-files-sharemp4-img-"),
    );
    writeFileSync(path.join(storageRoot, "photo.jpg"), "source");
    exportShareVideo.mockReset();

    const { filesEndpointRequestHandler } = await import("./filesRequestHandler.ts");
    const { res } = createJsonResponse();
    await filesEndpointRequestHandler(
      {
        url: "/api/files/photo.jpg?representation=shareMp4",
        headers: { host: "localhost" },
      } as http.IncomingMessage & Required<Pick<http.IncomingMessage, "url">>,
      res,
      { database: {} as IndexDatabase, storageRoot, taskOrchestrator: baseOrchestrator },
    );

    expect(res.writeHead).toHaveBeenCalledWith(415, expect.anything());
    expect(exportShareVideo).not.toHaveBeenCalled();
  });

  it("serves converted cached image for webSafe representation", async () => {
    const storageRoot = mkdtempSync(path.join(os.tmpdir(), "photrix-files-websafe-"));
    const sourceFile = path.join(storageRoot, "photo.heic");
    const cachedFile = path.join(storageRoot, "cache", "photo.320.webp");

    mkdirSync(path.dirname(cachedFile), { recursive: true });
    writeFileSync(sourceFile, "source");
    writeFileSync(cachedFile, "webp-content");

    const convertImage = jest.fn(async () => cachedFile);
    const convertImageCrop = jest.fn(async () => cachedFile);
    const convertImageToMultipleSizes = jest.fn(async () => undefined);

    jest.unstable_mockModule("../../imageProcessing/convertImage.ts", () => ({
      convertImage,
      convertImageCrop,
      convertImageToMultipleSizes,
      contentTypeForImageFormat: (format: string) =>
        format === "jpeg" ? "image/jpeg" : "image/webp",
      IMAGE_OUTPUT_CONTENT_TYPE: "image/webp",
      IMAGE_OUTPUT_EXTENSION: "webp",
      ImageConversionError: class ImageConversionError extends Error {},
    }));

    const { filesEndpointRequestHandler } = await import("./filesRequestHandler.ts");
    const res = createStreamingResponse();
    const chunks: Buffer[] = [];
    res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));

    await filesEndpointRequestHandler(
      {
        url: "/api/files/photo.heic?representation=webSafe&height=320",
        headers: { host: "localhost" },
      } as http.IncomingMessage & Required<Pick<http.IncomingMessage, "url">>,
      res,
      {
        database: {} as IndexDatabase,
        storageRoot,
        taskOrchestrator: baseOrchestrator,
      },
    );

    await once(res, "end");

    expect(convertImage).toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
    expect(res.headers?.["Content-Type"]).toBe("image/webp");
    expect(Buffer.concat(chunks).toString()).toBe("webp-content");
  });

  it("serves JPEG for format=jpeg (link-unfurl bots can't decode WebP)", async () => {
    const storageRoot = mkdtempSync(path.join(os.tmpdir(), "photrix-files-jpeg-"));
    const sourceFile = path.join(storageRoot, "photo.heic");
    const cachedFile = path.join(storageRoot, "cache", "photo.630.jpg");

    mkdirSync(path.dirname(cachedFile), { recursive: true });
    writeFileSync(sourceFile, "source");
    writeFileSync(cachedFile, "jpeg-content");

    const convertImage = jest.fn(async () => cachedFile);
    const convertImageCrop = jest.fn(async () => cachedFile);
    const convertImageToMultipleSizes = jest.fn(async () => undefined);

    jest.unstable_mockModule("../../imageProcessing/convertImage.ts", () => ({
      convertImage,
      convertImageCrop,
      convertImageToMultipleSizes,
      contentTypeForImageFormat: (format: string) =>
        format === "jpeg" ? "image/jpeg" : "image/webp",
      IMAGE_OUTPUT_CONTENT_TYPE: "image/webp",
      IMAGE_OUTPUT_EXTENSION: "webp",
      ImageConversionError: class ImageConversionError extends Error {},
    }));

    const { filesEndpointRequestHandler } = await import("./filesRequestHandler.ts");
    const res = createStreamingResponse();
    const chunks: Buffer[] = [];
    res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));

    await filesEndpointRequestHandler(
      {
        url: "/api/files/photo.heic?representation=webSafe&height=630&format=jpeg",
        headers: { host: "localhost" },
      } as http.IncomingMessage & Required<Pick<http.IncomingMessage, "url">>,
      res,
      {
        database: {} as IndexDatabase,
        storageRoot,
        taskOrchestrator: baseOrchestrator,
      },
    );

    await once(res, "end");

    expect(convertImage).toHaveBeenCalledWith(
      expect.any(String),
      640, // parseToStandardHeight snaps 630 up to the nearest standard height
      expect.objectContaining({ format: "jpeg" }),
    );
    expect(res.statusCode).toBe(200);
    expect(res.headers?.["Content-Type"]).toBe("image/jpeg");
    expect(Buffer.concat(chunks).toString()).toBe("jpeg-content");
  });

  it("serves video thumbnail for preview representation", async () => {
    const storageRoot = mkdtempSync(path.join(os.tmpdir(), "photrix-files-preview-"));
    const sourceFile = path.join(storageRoot, "clip.mp4");
    const cachedThumb = getMirroredCachedFilePath(sourceFile, 320, "jpg");

    mkdirSync(path.dirname(cachedThumb), { recursive: true });
    writeFileSync(sourceFile, "video");
    writeFileSync(cachedThumb, "thumb");

    const { filesEndpointRequestHandler } = await import("./filesRequestHandler.ts");
    const res = createStreamingResponse();
    const chunks: Buffer[] = [];
    res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));

    await filesEndpointRequestHandler(
      {
        url: "/api/files/clip.mp4?representation=preview",
        headers: { host: "localhost" },
      } as http.IncomingMessage & Required<Pick<http.IncomingMessage, "url">>,
      res,
      {
        database: {} as IndexDatabase,
        storageRoot,
        taskOrchestrator: baseOrchestrator,
      },
    );

    await once(res, "end");

    expect(res.statusCode).toBe(200);
    expect(res.headers?.["Content-Type"]).toBe("image/jpeg");
    expect(Buffer.concat(chunks).toString()).toBe("thumb");
  });

  it("serves master + VOD variant playlist without encoding, and queues the encode only on a segment request", async () => {
    const storageRoot = mkdtempSync(path.join(os.tmpdir(), "photrix-files-hls-queue-"));
    const sourceFile = path.join(storageRoot, "clip.mp4");
    writeFileSync(sourceFile, "video");

    const hlsDir = mkdtempSync(path.join(os.tmpdir(), "photrix-hls-dir-"));
    const masterPlaylistPath = path.join(hlsDir, "master.m3u8");
    // Pre-write master.m3u8 so readFile succeeds after prepareMultibitrateHLSStructure runs
    writeFileSync(
      masterPlaylistPath,
      "#EXTM3U\n360p/playlist.m3u8\n720p/playlist.m3u8\n1080p/playlist.m3u8\n",
    );

    jest.unstable_mockModule("../../videoProcessing/gpuAcceleration.ts", () => ({
      getGpuAcceleration: jest.fn(async () => ({ vendor: "nvidia", label: "NVIDIA" })),
    }));

    const prepareMultibitrateHLSStructure = jest.fn(async () => {});
    // Segment path that does not exist on disk, so a request for it triggers an encode.
    const segmentPath = path.join(hlsDir, "720p", "segment_000.ts");

    jest.unstable_mockModule("../../videoProcessing/generateMultibitrateHLS.ts", () => ({
      generateVariantHLS: jest.fn(),
    }));
    jest.unstable_mockModule("../../videoProcessing/hlsLayout.ts", () => ({
      clampToSupportedHeight: jest.fn((h: number, _size: unknown) => h),
      variantForHeight: jest.fn(() => ({ bitrate: 2_500_000 })),
      getMultibitrateHLSInfo: jest.fn(async () => ({
        initialized: false,
        complete: false,
        exists: false,
        hlsDir,
        masterPlaylistPath,
      })),
      getVariantPlaylistPath: jest.fn(),
      getVariantSegmentPath: jest.fn(() => segmentPath),
      prepareMultibitrateHLSStructure,
    }));

    // Segment never appears → handler returns 404 after the (mocked) wait. We only
    // care that requesting it queued the encode.
    jest.unstable_mockModule("../../videoProcessing/hlsSegmentWatcher.ts", () => ({
      waitForHlsFile: jest.fn(async () => false),
      closeHlsWatcher: jest.fn(),
      closeHlsWatchersUnder: jest.fn(),
    }));

    const { filesEndpointRequestHandler } = await import("./filesRequestHandler.ts");
    const addTask = jest.fn();
    const orchestrator = { ...baseOrchestrator, addTask };
    const database = {
      files: { getFileRecord: jest.fn(async () => ({ duration: 30 })) },
    } as unknown as IndexDatabase;

    // 1) Master request prepares the structure and serves the master playlist, no encode.
    const master = createJsonResponse();
    await filesEndpointRequestHandler(
      {
        url: "/api/files/clip.mp4?representation=hls",
        headers: { host: "localhost" },
      } as http.IncomingMessage & Required<Pick<http.IncomingMessage, "url">>,
      master.res,
      { database, storageRoot, taskOrchestrator: orchestrator },
    );

    expect(prepareMultibitrateHLSStructure).toHaveBeenCalled();
    expect((master.res.writeHead as jest.Mock).mock.calls.at(-1)?.[0]).toBe(200);
    expect(master.getBody()).toContain("#EXTM3U");
    expect(addTask).not.toHaveBeenCalled();

    // 2) Variant playlist request serves a synthetic VOD playlist — still no encode
    //    (the encode begins where the player actually asks for a segment).
    const variant = createJsonResponse();
    await filesEndpointRequestHandler(
      {
        url: "/api/files/clip.mp4?representation=hls&variant=720",
        headers: { host: "localhost" },
      } as http.IncomingMessage & Required<Pick<http.IncomingMessage, "url">>,
      variant.res,
      { database, storageRoot, taskOrchestrator: orchestrator },
    );
    expect(variant.getBody()).toContain("#EXT-X-ENDLIST");
    expect(addTask).not.toHaveBeenCalled();

    // 3) Requesting a segment queues the variant encode as a blocking task.
    const seg = createJsonResponse();
    await filesEndpointRequestHandler(
      {
        url: "/api/files/clip.mp4?representation=hls&variant=720&segment=segment_000.ts",
        headers: { host: "localhost" },
      } as http.IncomingMessage & Required<Pick<http.IncomingMessage, "url">>,
      seg.res,
      { database, storageRoot, taskOrchestrator: orchestrator },
    );

    expect(addTask).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "videoConversion",
        start: expect.any(Function),
      }),
      "blocking",
    );
  });

  it("serves a complete VOD variant playlist with the full duration when known", async () => {
    const storageRoot = mkdtempSync(path.join(os.tmpdir(), "photrix-files-hls-vod-"));
    const sourceFile = path.join(storageRoot, "clip.mp4");
    writeFileSync(sourceFile, "video");

    const hlsDir = path.join(storageRoot, "cache", "hls", "abr");

    jest.unstable_mockModule("../../videoProcessing/generateMultibitrateHLS.ts", () => ({
      generateVariantHLS: jest.fn(),
    }));
    jest.unstable_mockModule("../../videoProcessing/hlsLayout.ts", () => ({
      clampToSupportedHeight: jest.fn((h: number, _size: unknown) => h),
      variantForHeight: jest.fn(() => ({ bitrate: 2_500_000 })),
      getMultibitrateHLSInfo: jest.fn(async () => ({
        initialized: true,
        complete: false,
        exists: true,
        hlsDir,
        masterPlaylistPath: path.join(hlsDir, "master.m3u8"),
      })),
      getVariantPlaylistPath: jest.fn(() => path.join(hlsDir, "360p", "playlist.m3u8")),
      getVariantSegmentPath: jest.fn(),
      prepareMultibitrateHLSStructure: jest.fn(),
    }));

    // Synthetic playlist must not depend on FFmpeg having written anything yet.
    const waitForHlsFile = jest.fn(async () => false);
    jest.unstable_mockModule("../../videoProcessing/hlsSegmentWatcher.ts", () => ({
      waitForHlsFile,
      closeHlsWatcher: jest.fn(),
      closeHlsWatchersUnder: jest.fn(),
    }));

    const { filesEndpointRequestHandler } = await import("./filesRequestHandler.ts");
    const res = createStreamingResponse();
    const chunks: Buffer[] = [];
    res.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));

    await filesEndpointRequestHandler(
      {
        url: "/api/files/clip.mp4?representation=hls&variant=360",
        headers: { host: "localhost" },
      } as http.IncomingMessage & Required<Pick<http.IncomingMessage, "url">>,
      res,
      {
        database: {
          files: { getFileRecord: jest.fn(async () => ({ duration: 5 })) },
        } as unknown as IndexDatabase,
        storageRoot,
        taskOrchestrator: baseOrchestrator,
      },
    );
    await once(res, "end");

    const body = Buffer.concat(chunks).toString("utf-8");
    expect(res.statusCode).toBe(200);
    expect(res.headers?.["X-Content-Duration"]).toBe("5");
    // 5s at 1s segments → 5 segments, VOD, terminated with ENDLIST.
    expect(body).toContain("#EXT-X-PLAYLIST-TYPE:VOD");
    expect(body).toContain("#EXT-X-ENDLIST");
    expect((body.match(/segment_\d+\.ts/g) ?? []).length).toBe(5);
    expect(body).toContain("segment_004.ts");
    expect(body).not.toContain("segment_005.ts");
    // Did not block on FFmpeg's playlist file — served directly from duration.
    expect(waitForHlsFile).not.toHaveBeenCalled();
  });

  it("falls back to FFmpeg's playlist (404 on timeout) when duration is unknown", async () => {
    const storageRoot = mkdtempSync(path.join(os.tmpdir(), "photrix-files-hls-variant-"));
    const sourceFile = path.join(storageRoot, "clip.mp4");
    writeFileSync(sourceFile, "video");

    const hlsDir = path.join(storageRoot, "cache", "hls", "abr");
    const missingVariantPlaylistPath = path.join(hlsDir, "360p", "playlist.m3u8");

    jest.unstable_mockModule("../../videoProcessing/generateMultibitrateHLS.ts", () => ({
      generateVariantHLS: jest.fn(),
    }));
    jest.unstable_mockModule("../../videoProcessing/hlsLayout.ts", () => ({
      clampToSupportedHeight: jest.fn((h: number, _size: unknown) => h),
      variantForHeight: jest.fn(() => ({ bitrate: 2_500_000 })),
      getMultibitrateHLSInfo: jest.fn(async () => ({
        initialized: true,
        complete: true,
        exists: true,
        hlsDir,
        masterPlaylistPath: path.join(hlsDir, "master.m3u8"),
      })),
      getVariantPlaylistPath: jest.fn(() => missingVariantPlaylistPath),
      getVariantSegmentPath: jest.fn(),
      prepareMultibitrateHLSStructure: jest.fn(),
    }));

    jest.unstable_mockModule("../../videoProcessing/hlsSegmentWatcher.ts", () => ({
      waitForHlsFile: jest.fn(async () => false),
      closeHlsWatcher: jest.fn(),
      closeHlsWatchersUnder: jest.fn(),
    }));

    // No duration in the DB and ffprobe fails → knownDuration stays undefined.
    jest.unstable_mockModule("../../videoProcessing/getVideoMetadata.ts", () => ({
      ...actualVideoMetadata,
      getVideoMetadata: jest.fn(async () => {
        throw new Error("ffprobe failed");
      }),
      getCachedVideoDuration: jest.fn(async () => {
        throw new Error("ffprobe failed");
      }),
    }));

    const { filesEndpointRequestHandler } = await import("./filesRequestHandler.ts");
    const { res, getBody } = createJsonResponse();

    await filesEndpointRequestHandler(
      {
        url: "/api/files/clip.mp4?representation=hls&variant=360",
        headers: { host: "localhost" },
      } as http.IncomingMessage & Required<Pick<http.IncomingMessage, "url">>,
      res,
      {
        database: {
          files: { getFileRecord: jest.fn(async () => ({})) },
        } as unknown as IndexDatabase,
        storageRoot,
        taskOrchestrator: baseOrchestrator,
      },
    );

    expect((res.writeHead as jest.Mock).mock.calls.at(-1)?.[0]).toBe(404);
    expect(JSON.parse(getBody()).error).toBe(
      "HLS variant playlist not found or timed out",
    );
  });

  it("returns 422 when HLS requested without GPU and no cached HLS", async () => {
    const storageRoot = mkdtempSync(path.join(os.tmpdir(), "photrix-files-hls-nocuda-"));
    const sourceFile = path.join(storageRoot, "clip.mp4");
    writeFileSync(sourceFile, "video");

    jest.unstable_mockModule("../../videoProcessing/gpuAcceleration.ts", () => ({
      getGpuAcceleration: jest.fn(async () => null),
    }));

    jest.unstable_mockModule("../../videoProcessing/generateMultibitrateHLS.ts", () => ({
      generateVariantHLS: jest.fn(),
    }));
    jest.unstable_mockModule("../../videoProcessing/hlsLayout.ts", () => ({
      clampToSupportedHeight: jest.fn((h: number, _size: unknown) => h),
      variantForHeight: jest.fn(() => ({ bitrate: 2_500_000 })),
      getMultibitrateHLSInfo: jest.fn(async () => ({
        initialized: false,
        complete: false,
        exists: false,
        hlsDir: "",
        masterPlaylistPath: "",
      })),
      getVariantPlaylistPath: jest.fn(),
      getVariantSegmentPath: jest.fn(),
      prepareMultibitrateHLSStructure: jest.fn(),
    }));

    const { filesEndpointRequestHandler } = await import("./filesRequestHandler.ts");
    const { res, getBody } = createJsonResponse();

    await filesEndpointRequestHandler(
      {
        url: "/api/files/clip.mp4?representation=hls",
        headers: { host: "localhost" },
      } as http.IncomingMessage & Required<Pick<http.IncomingMessage, "url">>,
      res,
      {
        database: {
          files: { getFileRecord: jest.fn(async () => ({ duration: 30 })) },
        } as unknown as IndexDatabase,
        storageRoot,
        taskOrchestrator: baseOrchestrator,
      },
    );

    expect((res.writeHead as jest.Mock).mock.calls.at(-1)?.[0]).toBe(422);
    expect(JSON.parse(getBody()).error).toBe("HLS not available");
  });

  it("serves no-store master playlist while encoding is in progress", async () => {
    const storageRoot = mkdtempSync(
      path.join(os.tmpdir(), "photrix-files-hls-inprogress-"),
    );
    const sourceFile = path.join(storageRoot, "clip.mp4");
    writeFileSync(sourceFile, "video");

    const hlsDir = mkdtempSync(path.join(os.tmpdir(), "photrix-hls-inprogress-"));
    const masterPlaylistPath = path.join(hlsDir, "master.m3u8");
    writeFileSync(masterPlaylistPath, "#EXTM3U\n360p/playlist.m3u8\n");

    jest.unstable_mockModule("../../videoProcessing/generateMultibitrateHLS.ts", () => ({
      generateVariantHLS: jest.fn(),
    }));
    jest.unstable_mockModule("../../videoProcessing/hlsLayout.ts", () => ({
      clampToSupportedHeight: jest.fn((h: number, _size: unknown) => h),
      variantForHeight: jest.fn(() => ({ bitrate: 2_500_000 })),
      getMultibitrateHLSInfo: jest.fn(async () => ({
        initialized: true,
        complete: false,
        exists: false,
        hlsDir,
        masterPlaylistPath,
      })),
      getVariantPlaylistPath: jest.fn(),
      getVariantSegmentPath: jest.fn(),
      prepareMultibitrateHLSStructure: jest.fn(),
    }));

    const { filesEndpointRequestHandler } = await import("./filesRequestHandler.ts");
    const { res, getBody } = createJsonResponse();

    await filesEndpointRequestHandler(
      {
        url: "/api/files/clip.mp4?representation=hls",
        headers: { host: "localhost" },
      } as http.IncomingMessage & Required<Pick<http.IncomingMessage, "url">>,
      res,
      {
        database: {
          files: { getFileRecord: jest.fn(async () => ({ duration: 30 })) },
        } as unknown as IndexDatabase,
        storageRoot,
        taskOrchestrator: baseOrchestrator,
      },
    );

    expect((res.writeHead as jest.Mock).mock.calls.at(-1)?.[0]).toBe(200);
    const cacheControl = (res.writeHead as jest.Mock).mock.calls.at(-1)?.[1]?.[
      "Cache-Control"
    ];
    expect(cacheControl).toBe("no-store");
    expect(getBody()).toContain("#EXTM3U");
  });

  it("serves no-store master playlist when encoding is complete (ephemeral)", async () => {
    const storageRoot = mkdtempSync(
      path.join(os.tmpdir(), "photrix-files-hls-complete-"),
    );
    const sourceFile = path.join(storageRoot, "clip.mp4");
    writeFileSync(sourceFile, "video");

    const hlsDir = mkdtempSync(path.join(os.tmpdir(), "photrix-hls-complete-"));
    const masterPlaylistPath = path.join(hlsDir, "master.m3u8");
    writeFileSync(
      masterPlaylistPath,
      "#EXTM3U\n360p/playlist.m3u8\n720p/playlist.m3u8\n",
    );

    jest.unstable_mockModule("../../videoProcessing/generateMultibitrateHLS.ts", () => ({
      generateVariantHLS: jest.fn(),
    }));
    jest.unstable_mockModule("../../videoProcessing/hlsLayout.ts", () => ({
      clampToSupportedHeight: jest.fn((h: number, _size: unknown) => h),
      variantForHeight: jest.fn(() => ({ bitrate: 2_500_000 })),
      getMultibitrateHLSInfo: jest.fn(async () => ({
        initialized: true,
        complete: true,
        exists: true,
        hlsDir,
        masterPlaylistPath,
      })),
      getVariantPlaylistPath: jest.fn(),
      getVariantSegmentPath: jest.fn(),
      prepareMultibitrateHLSStructure: jest.fn(),
    }));

    const { filesEndpointRequestHandler } = await import("./filesRequestHandler.ts");
    const { res, getBody } = createJsonResponse();

    await filesEndpointRequestHandler(
      {
        url: "/api/files/clip.mp4?representation=hls",
        headers: { host: "localhost" },
      } as http.IncomingMessage & Required<Pick<http.IncomingMessage, "url">>,
      res,
      {
        database: {
          files: { getFileRecord: jest.fn(async () => ({ duration: 30 })) },
        } as unknown as IndexDatabase,
        storageRoot,
        taskOrchestrator: baseOrchestrator,
      },
    );

    expect((res.writeHead as jest.Mock).mock.calls.at(-1)?.[0]).toBe(200);
    const cacheControl = (res.writeHead as jest.Mock).mock.calls.at(-1)?.[1]?.[
      "Cache-Control"
    ];
    expect(cacheControl).toBe("no-store");
    expect(getBody()).toContain("#EXTM3U");
  });
});
