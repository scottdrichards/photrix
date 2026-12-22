import { describe, expect, it, jest } from "@jest/globals";
import { mkdirSync, mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type http from "node:http";
import type { IndexDatabase } from "../../indexDatabase/indexDatabase.ts";
import type { TaskOrchestrator } from "../../taskOrchestrator/taskOrchestrator.ts";
import { filesEndpointRequestHandler } from "./filesRequestHandler.ts";

const orchestrator: TaskOrchestrator = {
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

const createMockResponse = () => {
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
    write: jest.fn(() => true),
  } as unknown as http.ServerResponse;

  return {
    res,
    getBody: () => body,
  };
};

describe("filesEndpointRequestHandler", () => {
  it("returns 400 when URL does not match files route", async () => {
    const { res, getBody } = createMockResponse();

    await filesEndpointRequestHandler(
      {
        url: "/api/nope",
        headers: { host: "localhost" },
      } as http.IncomingMessage & Required<Pick<http.IncomingMessage, "url">>,
      res,
      {
        database: {} as IndexDatabase,
        storageRoot: os.tmpdir(),
        orchestrator,
      },
    );

    expect((res.writeHead as jest.Mock).mock.calls[0]?.[0]).toBe(400);
    expect(JSON.parse(getBody())).toEqual({ error: "Bad request" });
  });

  it("returns query results for trailing slash endpoint", async () => {
    const { res, getBody } = createMockResponse();
    const queryFiles = jest.fn(async () => ({
      items: [{ folder: "/", fileName: "root.jpg" }],
      total: 1,
      page: 1,
      pageSize: 1000,
    }));
    const raiseConversionPriority = jest.fn();

    await filesEndpointRequestHandler(
      {
        url: "/api/files/",
        headers: { host: "localhost" },
      } as http.IncomingMessage & Required<Pick<http.IncomingMessage, "url">>,
      res,
      {
        database: {
          queryFiles,
          raiseConversionPriority,
          maintenance: { getDefaultExclusionFilter: async () => null },
        } as unknown as IndexDatabase,
        storageRoot: os.tmpdir(),
        orchestrator,
      },
    );

    expect(queryFiles).toHaveBeenCalled();
    expect((res.writeHead as jest.Mock).mock.calls[0]?.[0]).toBe(200);
    expect(JSON.parse(getBody())).toEqual({
      items: [{ folder: "/", fileName: "root.jpg" }],
      total: 1,
      page: 1,
      pageSize: 1000,
    });
  });

  it("includes both folder and explicit filter for recursive root queries", async () => {
    const { res } = createMockResponse();
    const queryFiles = jest.fn(async () => ({
      items: [],
      total: 0,
      page: 1,
      pageSize: 200,
    }));

    await filesEndpointRequestHandler(
      {
        url: "/api/files/?includeSubfolders=true&filter=%7B%22mimeType%22%3A%7B%22startsWith%22%3A%22video%2F%22%7D%7D&page=1&pageSize=200",
        headers: { host: "localhost" },
      } as http.IncomingMessage & Required<Pick<http.IncomingMessage, "url">>,
      res,
      {
        database: {
          queryFiles,
          maintenance: { getDefaultExclusionFilter: async () => null },
        } as unknown as IndexDatabase,
        storageRoot: os.tmpdir(),
        orchestrator,
      },
    );

    expect(queryFiles).toHaveBeenCalledWith(
      expect.objectContaining({
        filter: {
          operation: "and",
          conditions: [
            { folder: { folder: "/", recursive: true } },
            { mimeType: { startsWith: "video/" } },
          ],
        },
      }),
    );
  });

  it("returns 403 for path traversal attempt", async () => {
    const { res, getBody } = createMockResponse();
    const storageRoot = mkdtempSync(path.join(os.tmpdir(), "photrix-files-root-"));

    await filesEndpointRequestHandler(
      {
        url: "/api/files/..%2F..%2Fetc%2Fpasswd",
        headers: { host: "localhost" },
      } as http.IncomingMessage & Required<Pick<http.IncomingMessage, "url">>,
      res,
      {
        database: {} as IndexDatabase,
        storageRoot,
        orchestrator,
      },
    );

    expect((res.writeHead as jest.Mock).mock.calls[0]?.[0]).toBe(403);
    expect(JSON.parse(getBody())).toEqual({ error: "Access denied" });
  });

  it("returns 404 when requested file does not exist", async () => {
    const { res, getBody } = createMockResponse();
    const storageRoot = mkdtempSync(path.join(os.tmpdir(), "photrix-files-root-"));

    await filesEndpointRequestHandler(
      {
        url: "/api/files/missing.jpg",
        headers: { host: "localhost" },
      } as http.IncomingMessage & Required<Pick<http.IncomingMessage, "url">>,
      res,
      {
        database: {} as IndexDatabase,
        storageRoot,
        orchestrator,
      },
    );

    expect((res.writeHead as jest.Mock).mock.calls[0]?.[0]).toBe(404);
    expect(JSON.parse(getBody())).toEqual({ error: "File not found" });
  });

  it("returns 404 for directory path instead of file", async () => {
    const { res, getBody } = createMockResponse();
    const storageRoot = mkdtempSync(path.join(os.tmpdir(), "photrix-files-root-"));
    const dirName = "folder";
    mkdirSync(path.join(storageRoot, dirName), { recursive: true });

    await filesEndpointRequestHandler(
      {
        url: `/api/files/${dirName}`,
        headers: { host: "localhost" },
      } as http.IncomingMessage & Required<Pick<http.IncomingMessage, "url">>,
      res,
      {
        database: {} as IndexDatabase,
        storageRoot,
        orchestrator,
      },
    );

    expect((res.writeHead as jest.Mock).mock.calls[0]?.[0]).toBe(404);
    expect(JSON.parse(getBody())).toEqual({ error: "File not found" });
  });
});
