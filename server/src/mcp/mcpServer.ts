import { createHash, timingSafeEqual } from "node:crypto";
import http from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { buildPhotrixMcpServer } from "./buildServer.ts";
import { createPhotrixApi, photrixBaseUrl } from "./photrixApi.ts";
import {
  bearerChallenge,
  handleOAuthRequest,
  mcpKeyFromBearer,
  oauthSettings,
} from "./oauth/oauthServer.ts";
import { readJsonBody } from "../common/readBody.ts";
import { config } from "../config/config.ts";
import { getLogger } from "../observability/logger.ts";

const log = getLogger("mcpServer");

// Streamable-HTTP MCP server that lets remote AI agents query the Photrix photo
// library. It proxies every request to the Photrix REST API, so it can live on
// a different host and requires no access to the SQLite index. It can run
// standalone (`npm run mcp`, see main.ts) or in-process alongside the main
// Photrix server (see ../main.ts's call to startMcpServer), which is how it
// starts by default so agents don't depend on a second process being started
// and kept alive separately.
//
// Stateless mode: a fresh McpServer + transport is built per POST and torn down
// when the response closes. There are no server->client notifications here (only
// request/response tool calls), so no session state is needed and horizontal
// scaling is trivial.

// Per-user mode checks the caller's key with Photrix before serving anything, so
// a wrong or revoked key fails the client's connect with a 401 instead of
// connecting fine and failing on every tool call. A key that passed is
// remembered briefly so each request doesn't pay a round trip; a revocation
// still takes effect at once on the tool calls, which Photrix itself checks.
const VERIFIED_KEY_TTL_MS = 5 * 60_000;
const verifiedKeys = new Map<string, number>();
const keyId = (bearer: string | undefined) =>
  createHash("sha256")
    .update(bearer ?? "")
    .digest("hex");

// Length-safe constant-time comparison of the presented header to the gate token
// (both are hashed first so the buffers are always the same length).
const matchesGateToken = (header: string | undefined, secret: string): boolean => {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(header ?? ""), digest(`Bearer ${secret}`));
};

const jsonRpcError = (
  res: http.ServerResponse,
  status: number,
  message: string,
  extraHeaders: Record<string, string> = {},
) => {
  res.writeHead(status, { "content-type": "application/json", ...extraHeaders });
  res.end(
    JSON.stringify({
      jsonrpc: "2.0",
      error: { code: status === 405 ? -32000 : -32603, message },
      id: null,
    }),
  );
};

const handleRequest = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> => {
  try {
    const pathname = (req.url ?? "").split("?")[0];

    if (req.method === "GET" && pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      // On the open internet (OAuth on), don't tell visitors the internal address.
      res.end(
        JSON.stringify(
          oauthSettings()
            ? { status: "ok" }
            : { status: "ok", photrix: photrixBaseUrl() },
        ),
      );
      return;
    }

    // OAuth sign-in and its metadata, when MCP_PUBLIC_URL is set.
    if (await handleOAuthRequest(req, res, pathname)) return;

    if (pathname !== "/mcp") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Not found. POST JSON-RPC to /mcp." }));
      return;
    }

    // Optional shared-secret gate for the MCP endpoint itself, distinct from
    // the PHOTRIX_TOKEN used to authenticate to Photrix.
    const gateToken = config().mcp.authToken;
    if (gateToken && !matchesGateToken(req.headers["authorization"], gateToken)) {
      jsonRpcError(res, 401, "Unauthorized");
      return;
    }

    if (req.method !== "POST") {
      // Stateless mode has no SSE stream to open, so only POST is meaningful.
      jsonRpcError(res, 405, "Method not allowed. Use POST for stateless MCP.", {
        allow: "POST",
      });
      return;
    }

    // Per-user mode (no MCP_AUTH_TOKEN gate): forward the caller's bearer to
    // Photrix so each agent authenticates with its own personal MCP key. In
    // legacy shared-secret mode the bearer *is* the gate token, so we fall back
    // to the env PHOTRIX_TOKEN for the Photrix connection instead.
    const authHeader = req.headers["authorization"];
    const presented =
      typeof authHeader === "string" && authHeader.startsWith("Bearer ")
        ? authHeader.slice(7)
        : undefined;
    // With OAuth on, a 401 tells the app where to sign in.
    const oauth = gateToken ? null : oauthSettings();
    const challenge = (invalidToken = false) =>
      oauth ? bearerChallenge(oauth, invalidToken) : 'Bearer realm="photrix"';
    // An OAuth access token carries the MCP key it was issued for; anything
    // else is taken as a raw MCP key.
    const fromToken = presented && !gateToken ? mcpKeyFromBearer(presented) : null;
    if (fromToken === "invalid") {
      jsonRpcError(res, 401, "Unauthorized: this access token is invalid or expired.", {
        "www-authenticate": challenge(true),
      });
      return;
    }
    const callerBearer = fromToken?.key ?? presented;
    // Per-user mode never falls back to the service token: no bearer, no access.
    if (!gateToken && !callerBearer) {
      jsonRpcError(
        res,
        401,
        "Unauthorized: send your Photrix MCP key as a Bearer token.",
        {
          "www-authenticate": challenge(),
        },
      );
      return;
    }
    const photrixToken = gateToken ? undefined : callerBearer;
    const api = createPhotrixApi(photrixToken);

    if (!gateToken) {
      const id = keyId(photrixToken);
      const verifiedAt = verifiedKeys.get(id);
      if (verifiedAt === undefined || Date.now() - verifiedAt > VERIFIED_KEY_TTL_MS) {
        // Photrix being unreachable is not the caller's fault: let the request
        // through and the tools report it, rather than failing the connect.
        const verdict = await api.checkAuth().catch(() => "unreachable" as const);
        if (verdict === "unauthorized") {
          verifiedKeys.delete(id);
          jsonRpcError(res, 401, "Unauthorized: Photrix rejected this MCP key.", {
            "www-authenticate": challenge(true),
          });
          return;
        }
        if (verdict === "ok") verifiedKeys.set(id, Date.now());
      }
    }

    const body = await readJsonBody(req, { ifEmpty: null }).then((b) => b ?? undefined);
    const mcp = buildPhotrixMcpServer(api);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on("close", () => {
      void transport.close();
      void mcp.close();
    });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (err) {
    log.error({ err }, "MCP request failed");
    if (!res.headersSent) jsonRpcError(res, 500, "Internal server error");
  }
};

/**
 * Starts the Photrix MCP (Streamable HTTP) server and resolves once it's
 * listening, or rejects if the port can't be bound (e.g. already in use).
 * Used by both the standalone `npm run mcp` entrypoint (main.ts) and by the
 * main Photrix server (see server/src/main.ts), which starts this in-process
 * by default.
 */
export const startMcpServer = (): Promise<http.Server> =>
  new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      void handleRequest(req, res);
    });
    server.once("error", reject);
    server.listen(config().mcp.port, () => {
      server.removeListener("error", reject);
      console.log(
        `Photrix MCP server listening on http://localhost:${config().mcp.port}/mcp (proxying ${photrixBaseUrl()})`,
      );
      resolve(server);
    });
  });
