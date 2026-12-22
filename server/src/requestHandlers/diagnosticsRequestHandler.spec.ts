import { afterEach, describe, expect, it } from "@jest/globals";
import type http from "node:http";
import { Readable } from "node:stream";
import { clearDiagnosticsEvents } from "../observability/diagnosticsStore.ts";
import { diagnosticsEventsRequestHandler } from "./diagnosticsRequestHandler.ts";

const createMockRequest = (options: {
  method: "GET" | "POST";
  url: string;
  body?: string;
  headers?: Record<string, string>;
}) => {
  return Object.assign(Readable.from(options.body ? [Buffer.from(options.body)] : []), {
    method: options.method,
    url: options.url,
    headers: { host: "localhost", ...(options.headers ?? {}) },
  }) as unknown as http.IncomingMessage & Required<Pick<http.IncomingMessage, "url">>;
};

const createMockResponse = () => {
  let body = "";
  const headers: Record<string, string> = {};
  const res = {
    writeHead: (statusCode: number, outgoingHeaders?: Record<string, string>) => {
      res.statusCode = statusCode;
      Object.assign(headers, outgoingHeaders ?? {});
      return res as unknown as http.ServerResponse;
    },
    end: (chunk?: string) => {
      if (chunk) {
        body += chunk;
      }
      return res as unknown as http.ServerResponse;
    },
    statusCode: 0,
  } as unknown as http.ServerResponse & { statusCode: number };

  return {
    res,
    getBody: () => body,
    getHeaders: () => headers,
  };
};

afterEach(() => {
  clearDiagnosticsEvents();
});

describe("diagnosticsEventsRequestHandler", () => {
  it("accepts client diagnostics events", async () => {
    const req = createMockRequest({
      method: "POST",
      url: "/api/diagnostics/events",
      body: JSON.stringify({
        events: [
          {
            event: "video.element.waiting",
            level: "warn",
            clientSessionId: "session-1",
            clientOperationId: "op-1",
            data: { path: "clip.mp4" },
          },
        ],
      }),
    });
    const { res, getBody } = createMockResponse();

    await diagnosticsEventsRequestHandler(req, res);

    expect(res.statusCode).toBe(202);
    expect(JSON.parse(getBody())).toEqual({ accepted: 1 });
  });

  it("lists filtered diagnostics events", async () => {
    const firstReq = createMockRequest({
      method: "POST",
      url: "/api/diagnostics/events",
      body: JSON.stringify({
        events: [
          {
            event: "video.negotiation.completed",
            clientSessionId: "session-1",
            clientOperationId: "op-1",
          },
          {
            event: "video.element.stalled",
            clientSessionId: "session-2",
            clientOperationId: "op-2",
          },
        ],
      }),
    });
    await diagnosticsEventsRequestHandler(firstReq, createMockResponse().res);

    const listReq = createMockRequest({
      method: "GET",
      url: "/api/diagnostics/events?clientSessionId=session-1",
    });
    const { res, getBody } = createMockResponse();

    await diagnosticsEventsRequestHandler(listReq, res);

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(getBody())).toEqual({
      events: [expect.objectContaining({ event: "video.negotiation.completed" })],
    });
  });

  // Share-link viewers can post here, and every event stays in memory, so a
  // batch is bounded field by field.
  const post = async (body: unknown) => {
    const { res, getBody } = createMockResponse();
    await diagnosticsEventsRequestHandler(
      createMockRequest({
        method: "POST",
        url: "/api/diagnostics/events",
        body: JSON.stringify(body),
      }),
      res,
    );
    return {
      status: res.statusCode,
      body: JSON.parse(getBody()) as Record<string, unknown>,
    };
  };
  const listed = async () => {
    const { res, getBody } = createMockResponse();
    await diagnosticsEventsRequestHandler(
      createMockRequest({ method: "GET", url: "/api/diagnostics/events" }),
      res,
    );
    return (JSON.parse(getBody()) as { events: Array<Record<string, unknown>> }).events;
  };

  it.each([
    [{}, "'events' must be a non-empty array"],
    [{ events: [] }, "'events' must be a non-empty array"],
    [{ events: ["x"] }, "Each event must be an object"],
    [{ events: [{ level: "warn" }] }, "Each event requires a string 'event'"],
    [{ events: Array(101).fill({ event: "e" }) }, "At most 100 events per batch"],
  ])("refuses %j", async (body, error) => {
    expect(await post(body)).toEqual({ status: 400, body: { error } });
  });

  it("cuts long fields, drops oversized data and defaults a bad level", async () => {
    const response = await post({
      events: [
        {
          event: "e".repeat(500),
          level: "panic",
          message: "m".repeat(5000),
          statusCode: "500",
          data: { blob: "x".repeat(10_000) },
        },
      ],
    });
    expect(response).toEqual({ status: 202, body: { accepted: 1 } });
    const [event] = await listed();
    expect(event).toEqual(
      expect.objectContaining({
        event: "e".repeat(200),
        level: "info",
        message: "m".repeat(2000),
        data: { truncated: true },
      }),
    );
    expect(event).not.toHaveProperty("statusCode");
  });
});
