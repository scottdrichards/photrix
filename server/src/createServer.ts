import http from "node:http";
import type { IndexDatabase } from "./indexDatabase/indexDatabase.ts";
import {
  bindCurrentRequestTrace,
  finishRequestTrace,
  getCurrentRequestId,
  runWithRequestTrace,
} from "./observability/requestTrace.ts";
import type { TaskOrchestrator } from "./taskOrchestrator/taskOrchestrator.ts";
import { writeJson } from "./common/writeJson.ts";
import { getLogger } from "./observability/logger.ts";
import { redactRequestPath } from "./observability/privacy.ts";
import {
  extractToken,
  getShareScope,
  isAuthEnabled,
  validTokenKind,
  type TokenKind,
} from "./auth/authService.ts";
import { takeTokenRequest } from "./auth/tokenRateLimit.ts";
import { resolveShareFilter, ShareScopeError } from "./shareScope/shareScope.ts";
import { takeShareLinkRequest } from "./shareScope/shareLinkLimit.ts";
import { resolveRouteCaller, type RouteCaller } from "./auth/routeAuth.ts";
import { FilterCompileError } from "./indexDatabase/filterToSQL.ts";
import { bindRequestAbortSignal, isAbortError } from "./common/requestAbort.ts";
import { sharePreviewRequestHandler } from "./requestHandlers/sharePreviewRequestHandler.ts";
import { pushImageRequestHandler } from "./requestHandlers/pushImageRequestHandler.ts";
import { PUSH_IMAGE_PATH } from "./onThisDay/pushImageUrl.ts";
import type { FeatureFlagStore } from "./featureFlags/featureFlagStore.ts";
import type { FeedbackStore } from "./feedback/feedbackStore.ts";
import type { PushSubscriptionStore } from "./onThisDay/pushSubscriptionStore.ts";
import { createRoutes, matchesRoute, type ApiRequest } from "./createRoutes.ts";
import { config } from "./config/config.ts";

const log = getLogger("httpServer");

// Bound how long a single connection may stay idle/slow so hung or malicious
// clients can't accumulate and exhaust sockets. The status SSE stream sends data
// well within these windows, so long-lived streams are unaffected.
const REQUEST_TIMEOUT_MS = 5 * 60_000;
const HEADERS_TIMEOUT_MS = 60_000;
const KEEP_ALIVE_TIMEOUT_MS = 65_000;

type ServerOptions = {
  taskOrchestrator: TaskOrchestrator;
  featureFlags: FeatureFlagStore;
  feedback: FeedbackStore;
  pushSubscriptions: PushSubscriptionStore;
};

/** A request header's value, or its first value when repeated. */
const firstHeader = (req: http.IncomingMessage, name: string): string | undefined => {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
};

/**
 * How a request holds off background work while it runs.
 *
 * - `"lease"`: heavy, interactive data requests (search, folder and file
 *   queries, suggestions, mutations). Background stays stopped for the whole
 *   request: a cold search can run many seconds on a busy box, and a one-shot
 *   cooldown would let workers resume mid-request and starve it again.
 * - `"cooldown"`: asset serving (thumbnails, image and video bytes, HLS) and
 *   the slow-but-bounded photo endpoints. These are frequent and often
 *   long-lived — a playing video fetches a segment every few seconds — so a
 *   lease per request would freeze background ingestion for as long as anyone
 *   watches or scrolls. The cooldown still yields briefly and then expires.
 *   Photo captions (~90 s of a vision model) and rotation suggestions (~1-4 s)
 *   are here for the same reason: a lease would stop every background task on
 *   every photo open.
 * - `"none"`: polling and health checks, including the long-lived status
 *   stream and the search UI's status poll, which only read in-process state.
 */
const userActivityFor = (method: string | undefined, pathname: string) => {
  if (
    pathname.startsWith("/api/status") ||
    pathname === "/api/search/status" ||
    pathname.startsWith("/api/health") ||
    pathname.startsWith("/api/network-probe")
  ) {
    return "none";
  }
  // A file query ends in a slash; serving one file's bytes does not.
  const isAssetServe =
    method === "GET" && pathname.startsWith("/api/files/") && !pathname.endsWith("/");
  const isSlowPhotoEndpoint =
    method === "GET" &&
    (pathname.startsWith("/api/photos/caption") ||
      pathname.startsWith("/api/photos/suggest-rotation"));
  return isAssetServe || isSlowPhotoEndpoint ? "cooldown" : "lease";
};

const RATE_LIMIT_LOG_INTERVAL_MS = 60_000;
const rateLimitLoggedAt = new Map<TokenKind, number>();

/** Spends one of the token's requests, or answers 429 and returns false. */
const withinRateLimit = (
  token: string,
  kind: TokenKind,
  res: http.ServerResponse,
): boolean => {
  const retryAfter = takeTokenRequest(token, kind);
  if (retryAfter === null) return true;
  // Names the kind, never the token, and once a minute so a flood of requests
  // isn't also a flood of warnings.
  const now = Date.now();
  if (now - (rateLimitLoggedAt.get(kind) ?? 0) >= RATE_LIMIT_LOG_INTERVAL_MS) {
    rateLimitLoggedAt.set(kind, now);
    log.warn({ tokenKind: kind }, "A token reached its request limit");
  }
  res.setHeader("Retry-After", String(retryAfter));
  writeJson(res, 429, { error: "Too many requests" });
  return false;
};

/**
 * Fail closed: with sign-in off, only this machine can reach the library
 * unless PHOTRIX_ALLOW_UNAUTHENTICATED says otherwise. Undefined means every
 * interface, Node's default.
 */
export const listenHost = (): string | undefined => {
  const { enabled, allowUnauthenticated } = config().auth;
  return enabled || allowUnauthenticated ? undefined : "127.0.0.1";
};

export const createServer = (
  database: IndexDatabase,
  storagePath: string,
  options: ServerOptions,
) => {
  const { taskOrchestrator } = options;
  const routes = createRoutes({
    database,
    storageRoot: storagePath,
    taskOrchestrator,
    featureFlags: options.featureFlags,
    feedback: options.feedback,
    pushSubscriptions: options.pushSubscriptions,
  });

  const handleRequest = async (req: ApiRequest, res: http.ServerResponse) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, OPTIONS");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization, X-Client-Session-Id, X-Client-Operation-Id, X-Client-Request-Id, X-Request-Id",
    );
    res.setHeader("Vary", "Origin");
    // Responses are JSON, media and one HTML page, each with its own type, so a
    // browser never needs to guess one.
    res.setHeader("X-Content-Type-Options", "nosniff");

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const pathname = req.url.split("?", 1)[0];

    // The link-preview page for a shared link. It validates the share token
    // itself, so it runs before the auth gate.
    if (req.method === "GET" && pathname === "/share") {
      // It resolves the link's filter, so it costs what an API request does.
      const shareToken = new URL(req.url, "http://localhost").searchParams.get("token");
      const isLiveLink = shareToken !== null && getShareScope(shareToken) !== null;
      if (isLiveLink && !withinRateLimit(shareToken, "share", res)) return;
      await sharePreviewRequestHandler(req, res, database);
      return;
    }

    // A notification's picture: the browser fetches it without the app's
    // token, so its signed link is checked instead of the auth gate.
    if (req.method === "GET" && pathname === PUSH_IMAGE_PATH) {
      await pushImageRequestHandler(req, res, { database, storageRoot: storagePath, taskOrchestrator });
      return;
    }

    // Auth gate. Health and sign-in are public; everything else needs a session,
    // an API token or a share token. A share token carries its scope.
    let token: string | null = null;
    if (
      isAuthEnabled() &&
      pathname !== "/api/health" &&
      !pathname.startsWith("/api/auth/")
    ) {
      token = extractToken(
        req.headers["authorization"],
        new URL(req.url, "http://localhost").searchParams.get("token"),
      );
      const kind = token ? validTokenKind(token) : null;
      if (!token || !kind) {
        writeJson(res, 401, { error: "Unauthorized" });
        return;
      }
      if (!withinRateLimit(token, kind, res)) return;
    }
    const shareScope = token ? getShareScope(token) : null;

    const activity = userActivityFor(req.method, pathname);
    if (activity === "cooldown") {
      taskOrchestrator.noteUserActivity();
    } else if (activity === "lease") {
      const lease = taskOrchestrator.beginUserRequest(
        `${req.method} ${redactRequestPath(pathname)}`,
      );
      res.once("finish", lease.release);
      res.once("close", lease.release);
    }

    const route = routes.find((candidate) =>
      matchesRoute(candidate, req.method, pathname),
    );
    if (!route) {
      writeJson(res, 404, { error: "Not found" });
      return;
    }

    let caller: RouteCaller | null = null;
    if (route.auth) {
      const resolved = resolveRouteCaller(req, route.auth);
      if ("status" in resolved) {
        writeJson(res, resolved.status, { error: resolved.error });
        return;
      }
      caller = resolved;
    }

    let shareFilter: unknown = null;
    if (shareScope && route.shareLink === "forbidden") {
      writeJson(res, 403, { error: "Forbidden" });
      return;
    }
    if (shareScope && token && route.shareLinkLimit) {
      const retryAfter = takeShareLinkRequest(token, route.path, route.shareLinkLimit);
      if (retryAfter !== null) {
        res.setHeader("Retry-After", String(retryAfter));
        writeJson(res, 429, { error: "Too many requests from this shared link" });
        return;
      }
    }
    if (shareScope && route.shareLink === "scoped") {
      try {
        shareFilter = await resolveShareFilter(shareScope, database, token ?? undefined);
      } catch (error) {
        if (!(error instanceof ShareScopeError)) throw error;
        writeJson(res, error.statusCode, { error: error.message });
        return;
      }
    }

    await route.handle({ req, res, pathname, shareScope, shareFilter, caller });
  };

  const server = http.createServer((req, res) => {
    const requestId = firstHeader(req, "x-request-id");
    const clientSessionId = firstHeader(req, "x-client-session-id");
    const clientOperationId = firstHeader(req, "x-client-operation-id");
    const clientRequestId = firstHeader(req, "x-client-request-id");

    void runWithRequestTrace(
      {
        method: req.method ?? "UNKNOWN",
        url: req.url ?? "",
        ...(requestId ? { requestId } : {}),
        ...(clientSessionId ? { clientSessionId } : {}),
        ...(clientOperationId ? { clientOperationId } : {}),
        ...(clientRequestId ? { clientRequestId } : {}),
      },
      async () => {
        let requestLogged = false;
        const logRequestCompletion = bindCurrentRequestTrace(() => {
          if (requestLogged) {
            return;
          }
          requestLogged = true;
          finishRequestTrace(res.statusCode);
        });

        res.once("finish", logRequestCompletion);
        res.once("close", logRequestCompletion);

        const currentRequestId = getCurrentRequestId();
        if (currentRequestId && !res.headersSent) {
          res.setHeader("X-Request-Id", currentRequestId);
        }

        // Abort server-side work (queued DB reads, most importantly) when the
        // client gives up on the request — fetch abort, tab close, a map zoom
        // superseding earlier zoom steps. `close` also fires after a normal
        // response, so only treat it as an abort when nothing was completed.
        const requestAbort = new AbortController();
        res.once("close", () => {
          if (!res.writableEnded) requestAbort.abort();
        });
        bindRequestAbortSignal(requestAbort.signal);

        if (!req.url) {
          writeJson(res, 400, { error: "Bad request" });
          return;
        }

        try {
          await handleRequest(req as ApiRequest, res);
        } catch (error) {
          if (isAbortError(error)) {
            // The client already disconnected; there is no one to answer and
            // nothing actually failed.
            res.destroy();
            return;
          }
          if (error instanceof FilterCompileError && !res.headersSent) {
            writeJson(res, 400, { error: `Invalid filter: ${error.message}` });
            return;
          }
          // The message stays in the log: it can name absolute paths, SQL or
          // library internals. The response carries X-Request-Id to find it.
          log.error({ err: error }, "Request failed");
          if (!res.headersSent) {
            writeJson(res, 500, { error: "Internal server error" });
            return;
          }
          res.destroy(error instanceof Error ? error : undefined);
        }
      },
    );
  });

  // Surface listener-level failures (e.g. EADDRINUSE) instead of letting them
  // bubble up as an uncaught exception that takes the process down silently.
  server.on("error", (error) => {
    log.error({ err: error }, "HTTP server error");
  });

  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;

  const { port } = config().server;
  const host = listenHost();
  if (host) {
    log.warn(
      { host },
      "Sign-in is off, so the server only listens on this machine. Set AUTH_PASSWORD or PHOTRIX_ACCOUNTS, or PHOTRIX_ALLOW_UNAUTHENTICATED=true.",
    );
  }
  server.listen(port, host, () => {
    log.info({ port, host: host ?? "all interfaces" }, "HTTP server listening");
  });
  return server;
};
