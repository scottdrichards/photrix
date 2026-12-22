import { afterAll, beforeAll, describe, expect, it } from "@jest/globals";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type { FilterElement } from "../indexDatabase/indexDatabase.type.ts";
import type { IndexDatabase } from "../indexDatabase/indexDatabase.ts";
import type { TaskOrchestrator } from "../taskOrchestrator/taskOrchestrator.ts";
import { filesEndpointRequestHandler } from "./files/filesRequestHandler.ts";
import { videoNegotiationRequestHandler } from "./video/videoNegotiation.ts";

const SHARE: FilterElement = { folder: "/shared/" };

// Stands in for the index: the share filter above covers the shared folder.
const database = {
  fileQueries: {
    fileMatchesFilter: async (subPath: string) => subPath.startsWith("shared/"),
  },
} as unknown as IndexDatabase;

const orchestrator = {
  beginUserRequest: () => ({ release: () => {}, refresh: () => {} }),
  noteUserActivity: () => {},
} as unknown as TaskOrchestrator;

describe("share links and symlinks", () => {
  let library: string;
  let server: http.Server;
  let base: string;

  beforeAll(async () => {
    library = mkdtempSync(path.join(os.tmpdir(), "photrix-share-links-"));
    mkdirSync(path.join(library, "shared"));
    mkdirSync(path.join(library, "other"));
    writeFileSync(path.join(library, "shared", "own.txt"), "own");
    writeFileSync(path.join(library, "other", "else.txt"), "else");
    symlinkSync("own.txt", path.join(library, "shared", "inside.txt"));
    symlinkSync("../other/else.txt", path.join(library, "shared", "outside.txt"));

    server = http.createServer((req, res) => {
      const request = req as typeof req & { url: string };
      const shareFilter = req.headers["x-test-share"] ? SHARE : undefined;
      void (request.url.startsWith("/api/files/")
        ? filesEndpointRequestHandler(request, res, {
            database,
            storageRoot: library,
            orchestrator,
            shareFilter,
          })
        : videoNegotiationRequestHandler(request, res, {
            database,
            storageRoot: library,
            taskOrchestrator: orchestrator,
            shareFilter,
          }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    rmSync(library, { recursive: true, force: true });
  });

  const get = async (url: string, asShare: boolean) => {
    const response = await fetch(`${base}${url}`, {
      headers: { connection: "close", ...(asShare ? { "x-test-share": "1" } : {}) },
    });
    return { status: response.status, body: await response.text() };
  };

  it("serves a shared file, and a link to another shared file", async () => {
    expect(await get("/api/files/shared/own.txt", true)).toEqual({ status: 200, body: "own" });
    expect(await get("/api/files/shared/inside.txt", true)).toEqual({ status: 200, body: "own" });
  });

  it("refuses a link that leads out of the share", async () => {
    expect((await get("/api/files/shared/outside.txt", true)).status).toBe(403);
    expect((await get("/api/video/negotiate?path=shared/outside.txt", true)).status).toBe(403);
  });

  it("still follows that link for a signed-in user", async () => {
    expect(await get("/api/files/shared/outside.txt", false)).toEqual({
      status: 200,
      body: "else",
    });
  });
});
