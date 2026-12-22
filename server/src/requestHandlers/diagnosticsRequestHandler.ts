import type http from "node:http";
import {
  recordClientDiagnosticEvent,
  listDiagnosticsEvents,
} from "../observability/diagnosticsStore.ts";
import { writeJson } from "../common/writeJson.ts";
import { readValidatedJson } from "../common/readValidatedJson.ts";
import { z } from "zod";

// Share-link viewers can post here, and every event is kept in memory until
// 2,000 newer ones push it out. So a batch, and every field in it, is bounded:
// strings are cut to length and an oversized `data` is replaced by a marker,
// rather than the batch refused, because the client doesn't resend a refused
// batch and the rest of it is still worth keeping.
const MAX_EVENTS_PER_BATCH = 100;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_TEXT_LENGTH = 2000;
const MAX_SHORT_TEXT_LENGTH = 200;
const MAX_DATA_JSON_LENGTH = 8 * 1024;

const text = (maxLength: number) =>
  z
    .string()
    .transform((value) => value.slice(0, maxLength))
    .optional()
    .catch(undefined);

const clientEvent = z.object(
  {
    event: z
      .string({ error: "Each event requires a string 'event'" })
      .min(1, "Each event requires a string 'event'")
      .transform((value) => value.slice(0, MAX_SHORT_TEXT_LENGTH)),
    level: z.enum(["debug", "info", "warn", "error"]).catch("info"),
    timestamp: text(64),
    message: text(MAX_TEXT_LENGTH),
    requestId: text(MAX_SHORT_TEXT_LENGTH),
    clientSessionId: text(MAX_SHORT_TEXT_LENGTH),
    clientOperationId: text(MAX_SHORT_TEXT_LENGTH),
    clientRequestId: text(MAX_SHORT_TEXT_LENGTH),
    method: text(16),
    url: text(MAX_TEXT_LENGTH),
    statusCode: z.number().int().optional().catch(undefined),
    data: z
      .record(z.string(), z.unknown())
      .transform((data) =>
        JSON.stringify(data).length > MAX_DATA_JSON_LENGTH ? { truncated: true } : data,
      )
      .optional()
      .catch(undefined),
  },
  { error: "Each event must be an object" },
);

const EVENTS = "'events' must be a non-empty array";
const diagnosticsBody = z.object(
  {
    events: z
      .array(clientEvent, { error: EVENTS })
      .min(1, EVENTS)
      .max(MAX_EVENTS_PER_BATCH, `At most ${MAX_EVENTS_PER_BATCH} events per batch`),
  },
  { error: EVENTS },
);

/** Drops the fields that came back empty, so the stored event has only what was sent. */
const definedFields = <T extends object>(value: T) =>
  Object.fromEntries(
    Object.entries(value).filter(([, field]) => field !== undefined && field !== ""),
  ) as T;

export const diagnosticsEventsRequestHandler = async (
  req: http.IncomingMessage & Required<Pick<http.IncomingMessage, "url">>,
  res: http.ServerResponse,
) => {
  if (req.method === "POST") {
    const payload = await readValidatedJson(req, res, diagnosticsBody, {
      withPath: false,
      maxBytes: MAX_BODY_BYTES,
    });
    if (!payload) return;

    for (const event of payload.events) {
      recordClientDiagnosticEvent(definedFields(event));
    }

    writeJson(res, 202, { accepted: payload.events.length });
    return;
  }

  const url = new URL(req.url, `http://${req.headers.host ?? "localhost"}`);
  const limitParam = url.searchParams.get("limit");
  const limit = limitParam != null ? Number.parseInt(limitParam, 10) : undefined;

  writeJson(res, 200, {
    events: listDiagnosticsEvents({
      clientSessionId: url.searchParams.get("clientSessionId"),
      clientOperationId: url.searchParams.get("clientOperationId"),
      requestId: url.searchParams.get("requestId"),
      limit,
    }),
  });
};
