import { afterEach, describe, expect, it, jest } from "@jest/globals";
import http from "node:http";
import { overrideConfig, resetConfig } from "../config/config.fixture.ts";
import { loadConfig } from "../config/config.ts";

// Fresh module state (the verified-key cache) per test.
const loadServer = async (env: Record<string, string | undefined> = {}) => {
  jest.resetModules();
  overrideConfig(env);
  return import("./mcpServer.ts");
};

describe("startMcpServer", () => {
  let server: http.Server | undefined;

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server?.close(() => resolve()));
      server = undefined;
    }
    resetConfig();
    if (photrix) {
      await new Promise<void>((resolve) => photrix?.close(() => resolve()));
      photrix = undefined;
    }
  });

  let photrix: http.Server | undefined;
  // A stand-in Photrix whose auth gate accepts exactly one key.
  const startFakePhotrix = async (goodKey: string): Promise<string> => {
    photrix = http.createServer((req, res) => {
      const ok = req.headers["authorization"] === `Bearer ${goodKey}`;
      res.writeHead(ok ? 200 : 401, { "content-type": "application/json" });
      res.end(ok ? "{}" : JSON.stringify({ error: "Unauthorized" }));
    });
    await new Promise<void>((resolve) => photrix?.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${listeningPort(photrix)}`;
  };

  const listTools = (port: number, bearer?: string) =>
    fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });

  const listeningPort = (srv: http.Server): number => {
    const address = srv.address();
    if (address === null || typeof address === "string") {
      throw new Error("Expected startMcpServer to bind a TCP port");
    }
    return address.port;
  };

  it("binds a port and answers a health check without any Photrix auth", async () => {
    // Port 0 -> the OS picks a free ephemeral port, so this never collides
    // with a real dev instance's MCP_PORT (default 3100).
    const { startMcpServer } = await loadServer({ MCP_PORT: "0" });
    server = await startMcpServer();

    const response = await fetch(`http://127.0.0.1:${listeningPort(server)}/health`);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ status: "ok" });
  });

  it("404s on unknown paths and only accepts POST on /mcp", async () => {
    const { startMcpServer } = await loadServer({ MCP_PORT: "0" });
    server = await startMcpServer();
    const port = listeningPort(server);

    const notFound = await fetch(`http://127.0.0.1:${port}/nope`);
    expect(notFound.status).toBe(404);

    const wrongMethod = await fetch(`http://127.0.0.1:${port}/mcp`);
    expect(wrongMethod.status).toBe(405);
  });

  it("refuses to start on the retired shared secret, rather than ignoring a gate", () => {
    expect(() => loadConfig({ MCP_AUTH_TOKEN: "secret-gate-token" })).toThrow(
      /MCP_AUTH_TOKEN(?!.*secret-gate-token)/s,
    );
    expect(() => loadConfig({ PHOTRIX_TOKEN: "service-token" })).not.toThrow();
  });

  it("has no credential of its own: no bearer means no access, whatever the environment holds", async () => {
    const photrixUrl = await startFakePhotrix("service-token");
    const { startMcpServer } = await loadServer({
      MCP_PORT: "0",
      PHOTRIX_TOKEN: "service-token",
      PHOTRIX_BASE_URL: photrixUrl,
    });
    server = await startMcpServer();

    const response = await listTools(listeningPort(server));
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toMatch(/^Bearer/);
    overrideConfig({ PHOTRIX_TOKEN: undefined });
  });

  it("passes on Photrix's 429 and how long to wait, then lets the key in", async () => {
    let limited = true;
    photrix = http.createServer((_req, res) => {
      res.writeHead(limited ? 429 : 200, {
        "content-type": "application/json",
        ...(limited ? { "retry-after": "7" } : {}),
      });
      res.end("{}");
    });
    await new Promise<void>((resolve) => photrix?.listen(0, "127.0.0.1", resolve));
    const { startMcpServer } = await loadServer({
      MCP_PORT: "0",
      PHOTRIX_BASE_URL: `http://127.0.0.1:${listeningPort(photrix)}`,
    });
    server = await startMcpServer();
    const port = listeningPort(server);

    const refused = await listTools(port, "key");
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("7");
    limited = false;
    expect((await listTools(port, "key")).status).toBe(200);
  });

  it("rejects a second bind on the same port instead of crashing the process", async () => {
    const first = await loadServer({ MCP_PORT: "0" });
    server = await first.startMcpServer();
    const port = listeningPort(server);

    const second = await loadServer({ MCP_PORT: String(port) });
    await expect(second.startMcpServer()).rejects.toThrow();
  });

  it("401s at connect when Photrix rejects the caller's key, so the client sees an auth failure", async () => {
    const photrixUrl = await startFakePhotrix("good-key");
    const { startMcpServer } = await loadServer({
      MCP_PORT: "0",
      PHOTRIX_BASE_URL: photrixUrl,
    });
    server = await startMcpServer();
    const port = listeningPort(server);

    const rejected = await listTools(port, "wrong-key");
    expect(rejected.status).toBe(401);
    expect(rejected.headers.get("www-authenticate")).toMatch(/^Bearer/);

    const missing = await listTools(port);
    expect(missing.status).toBe(401);

    const accepted = await listTools(port, "good-key");
    expect(accepted.status).toBe(200);
    const body = (await accepted.json()) as { result: { tools: { name: string }[] } };
    expect(body.result.tools.map((t) => t.name)).toContain("get_person_photos");
  });

  it("still serves when Photrix is unreachable, leaving the error to the tools", async () => {
    const { startMcpServer } = await loadServer({
      MCP_PORT: "0",
      // Nothing listens on port 9 (discard) here; the auth probe fails to connect.
      PHOTRIX_BASE_URL: "http://127.0.0.1:9",
    });
    server = await startMcpServer();
    const response = await listTools(listeningPort(server), "any-key");
    expect(response.status).toBe(200);
  });
});
