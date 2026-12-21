import { afterAll, beforeAll, describe, expect, it, jest } from "@jest/globals";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { IndexDatabase } from "../../indexDatabase/indexDatabase.ts";
import type { TaskOrchestrator } from "../../taskOrchestrator/taskOrchestrator.ts";
import { fakeRequest, recordResponse } from "../handlerTest.fixture.ts";

// Every way of producing a file's bytes fails here with text that names a path,
// as ffmpeg's and the image converter's errors do.
const INTERNAL = "exited with code 1: /srv/library/private.mov: No such file";
const fail = async () => {
  throw new Error(INTERNAL);
};

const actualConvertImage = await import("../../imageProcessing/convertImage.ts");
const actualVideoUtils = await import("../../videoProcessing/videoUtils.ts");
const actualHlsService = await import("../../videoProcessing/hlsService.ts");
const actualExport = await import("../../videoProcessing/exportShareVideo.ts");
const actualStoryboard = await import("../../videoProcessing/videoStoryboard.ts");

jest.unstable_mockModule("../../imageProcessing/convertImage.ts", () => ({
  ...actualConvertImage,
  convertImage: async () => {
    throw new actualConvertImage.ImageConversionError(INTERNAL, "/srv/library/x", INTERNAL);
  },
}));
jest.unstable_mockModule("../../videoProcessing/videoUtils.ts", () => ({
  ...actualVideoUtils,
  generateVideoScrubFrame: fail,
  generateVideoFrameCrop: fail,
}));
jest.unstable_mockModule("../../videoProcessing/hlsService.ts", () => ({
  ...actualHlsService,
  serveHls: fail,
}));
jest.unstable_mockModule("../../videoProcessing/exportShareVideo.ts", () => ({
  ...actualExport,
  exportShareVideo: fail,
}));
jest.unstable_mockModule("../../videoProcessing/videoStoryboard.ts", () => ({
  ...actualStoryboard,
  generateVideoStoryboard: fail,
}));
const { filesEndpointRequestHandler } = await import("./filesRequestHandler.ts");

let storageRoot: string;
beforeAll(() => {
  storageRoot = mkdtempSync(path.join(os.tmpdir(), "photrix-error-bodies-"));
  writeFileSync(path.join(storageRoot, "clip.mov"), "source");
  writeFileSync(path.join(storageRoot, "photo.heic"), "source");
});
afterAll(() => rmSync(storageRoot, { recursive: true, force: true }));

describe("error bodies of /api/files", () => {
  it.each([
    ["clip.mov?representation=hls", 500, "HLS generation failed"],
    ["clip.mov?crop=0,0,0.5,0.5&t=0", 422, "Could not crop video frame"],
    ["clip.mov?representation=scrub&index=0", 500, "Failed to generate scrub frame"],
    ["clip.mov?representation=storyboard", 500, "Failed to generate storyboard"],
    ["clip.mov?representation=shareMp4", 500, "Failed to prepare video for sharing"],
    ["photo.heic?representation=webSafe&height=320", 422, "Invalid image"],
  ])("%s answers %i with a fixed message only", async (file, status, error) => {
    const response = recordResponse();
    await filesEndpointRequestHandler(
      fakeRequest("GET", `/api/files/${file}`),
      response.res,
      {
        database: {
          files: { getFileRecord: async () => ({ duration: 10 }) },
        } as unknown as IndexDatabase,
        storageRoot,
        taskOrchestrator: {
          noteUserActivity: () => {},
          beginUserRequest: () => ({ release: () => {}, refresh: () => {} }),
        } as unknown as TaskOrchestrator,
      },
    );

    expect(response.status()).toBe(status);
    expect(response.json()).toEqual({ error });
  });
});
