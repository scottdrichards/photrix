import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import type * as http from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { overrideConfig } from "../../config/config.fixture.ts";
import type { IndexDatabase } from "../../indexDatabase/indexDatabase.ts";
import type { TaskOrchestrator } from "../../taskOrchestrator/taskOrchestrator.ts";
import { getMultibitrateHLSDirectory } from "../../videoProcessing/hlsLayout.ts";
import { filesEndpointRequestHandler } from "./filesRequestHandler.ts";

// Real files and the real HLS code: every segment asked for by a valid name is
// already on disk, so nothing here encodes.
describe("HLS variant and segment parameters", () => {
  let root: string;
  let storageRoot: string;
  const getFileRecord = jest.fn(async () => ({ duration: 8 }));

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "photrix-hls-names-"));
    storageRoot = path.join(root, "library");
    overrideConfig({ CACHE_DIR: path.join(root, "cache") });
    overrideConfig({ HLS_CACHE_DIR: path.join(root, "cache") });
    mkdirSync(storageRoot);
    const source = path.join(storageRoot, "clip.mp4");
    writeFileSync(source, "video");
    const hlsDir = getMultibitrateHLSDirectory(source);
    mkdirSync(path.join(hlsDir, "720p"), { recursive: true });
    writeFileSync(path.join(hlsDir, "master.m3u8"), "#EXTM3U\n720p/playlist.m3u8\n");
    writeFileSync(path.join(hlsDir, "720p", "segment_000.ts"), "segment zero");
    writeFileSync(path.join(hlsDir, "segment_000.ts"), "other");
    getFileRecord.mockClear();
  });

  afterEach(() => {
    overrideConfig({ CACHE_DIR: undefined });
    overrideConfig({ HLS_CACHE_DIR: undefined });
    rmSync(root, { recursive: true, force: true });
  });

  const get = async (query: string) => {
    const { createServer } = await import("node:http");
    const server = createServer((req, res) => {
      void filesEndpointRequestHandler(
        req as http.IncomingMessage & { url: string },
        res,
        {
          database: { files: { getFileRecord } } as unknown as IndexDatabase,
          storageRoot,
          taskOrchestrator: {
            addTask: jest.fn(),
            getDiagnosticsSnapshot: () => ({}),
          } as unknown as TaskOrchestrator,
        },
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as { port: number };
      const response = await fetch(
        `http://127.0.0.1:${port}/api/files/clip.mp4?representation=hls${query}`,
      );
      return { status: response.status, body: await response.text() };
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  };

  it("serves a segment by its name", async () => {
    expect(await get("&variant=720&segment=segment_000.ts")).toEqual({
      status: 200,
      body: "segment zero",
    });
  });

  it("serves the playlists", async () => {
    expect((await get("")).status).toBe(200);
    const variant = await get("&variant=720");
    expect(variant.status).toBe(200);
    expect(variant.body).toContain("segment=segment_000.ts");
  });

  it.each([
    ["relative", "../segment_000.ts"],
    ["encoded", "..%2Fsegment_000.ts"],
    ["double-encoded", "..%252Fsegment_000.ts"],
    ["absolute", "/segment_000.ts"],
    ["other file", "playlist.m3u8"],
    ["empty", ""],
  ])("answers 400 to a malformed segment (%s)", async (_label, segment) => {
    const { status, body } = await get(`&variant=720&segment=${segment}`);
    expect(status).toBe(400);
    expect(JSON.parse(body)).toEqual({ error: "Invalid segment" });
    expect(getFileRecord).not.toHaveBeenCalled();
  });

  it.each(["720p", "../720", "..%2F720", "720%2F..", ""])(
    "answers 400 to a malformed variant (%j)",
    async (variant) => {
      for (const query of [`&variant=${variant}`, `&variant=${variant}&segment=segment_000.ts`]) {
        const { status, body } = await get(query);
        expect(status).toBe(400);
        expect(JSON.parse(body)).toEqual({ error: "Invalid variant" });
      }
      expect(getFileRecord).not.toHaveBeenCalled();
    },
  );
});
