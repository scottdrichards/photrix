import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { createHash } from "node:crypto";
import http from "node:http";
import { loadConfig } from "../../config/config.ts";
import { overrideConfig, resetConfig } from "../../config/config.fixture.ts";

const PUBLIC_URL = "https://mcp.example.com/mcp";
const SECRET = "test-oauth-secret-0123456789abcdefghij";
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const VERIFIER = "v".repeat(20) + "-verifier-" + "x".repeat(20);
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");
// What the person's browser looks like it came from, as Caddy reports it.
const VISITOR_IP = "203.0.113.7";

type PhotrixCall = {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: string;
};

const listeningPort = (srv: http.Server): number => {
  const address = srv.address();
  if (address === null || typeof address === "string") throw new Error("not listening");
  return address.port;
};

describe("MCP OAuth sign-in", () => {
  let mcp: http.Server | undefined;
  let photrix: http.Server | undefined;
  let calls: PhotrixCall[] = [];
  let validKeys = new Set<string>();
  // The fake Photrix's passkey challenges: session id -> the binding it was issued for.
  let passkeyChallenges = new Map<string, string | undefined>();
  let fakeRpId = "mcp.example.com";

  afterEach(async () => {
    for (const srv of [mcp, photrix]) {
      if (srv) await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    mcp = undefined;
    photrix = undefined;
    calls = [];
    validKeys = new Set();
    passkeyChallenges = new Map();
    fakeRpId = "mcp.example.com";
    resetConfig();
  });

  // A stand-in Photrix: one account (scott / right-password), MCP keys it
  // mints, and an auth check that accepts only those keys.
  const startFakePhotrix = async (): Promise<string> => {
    let minted = 0;
    photrix = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        const path = (req.url ?? "").split("?")[0];
        calls.push({ method: req.method ?? "", path, headers: req.headers, body });
        const json = (status: number, value: object) => {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(value));
        };
        if (path === "/api/auth/login") {
          const { password } = JSON.parse(body) as { password: string };
          if (password !== "right-password") return json(401, { error: "Invalid" });
          return json(200, { token: "session-token" });
        }
        if (path === "/api/account/mcp-keys") {
          if (req.headers.authorization !== "Bearer session-token") return json(401, {});
          const key = `photrix-mcp-v1-key-${++minted}`;
          validKeys.add(key);
          return json(200, { token: key });
        }
        if (path === "/api/auth/logout") return json(200, { ok: true });
        // Passkeys: a challenge redeems once, only with the binding it was
        // issued for, and only for the fake's one good credential.
        if (path === "/api/auth/passkey/authentication-options") {
          const { binding } = JSON.parse(body || "{}") as { binding?: string };
          const sessionId = `passkey-session-${passkeyChallenges.size + 1}`;
          passkeyChallenges.set(sessionId, binding);
          return json(200, {
            options: { challenge: "Y2hhbGxlbmdl", rpId: fakeRpId, userVerification: "required" },
            sessionId,
          });
        }
        if (path === "/api/auth/passkey/authentication-verify") {
          const { sessionId, response, binding } = JSON.parse(body) as {
            sessionId: string;
            response: { id?: string };
            binding?: string;
          };
          if (response.id === "throttled") return json(429, {});
          const issuedFor = passkeyChallenges.get(sessionId);
          const known = passkeyChallenges.has(sessionId);
          passkeyChallenges.delete(sessionId);
          if (!known || issuedFor !== binding || response.id !== "good-credential") {
            return json(401, { error: "Passkey authentication failed" });
          }
          return json(200, { token: "session-token" });
        }
        const bearer = (req.headers.authorization ?? "").replace(/^Bearer /, "");
        return json(validKeys.has(bearer) ? 200 : 401, {});
      });
    });
    await new Promise<void>((resolve) => photrix?.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${listeningPort(photrix)}`;
  };

  const start = async (extra: Record<string, string | undefined> = {}) => {
    const photrixUrl = await startFakePhotrix();
    jest.resetModules();
    overrideConfig({
      MCP_PORT: "0",
      PHOTRIX_BASE_URL: photrixUrl,
      PHOTRIX_TRUSTED_PROXY_HOPS: "1",
      MCP_PUBLIC_URL: PUBLIC_URL,
      MCP_OAUTH_SECRET: SECRET,
      MCP_AUTH_TOKEN: undefined,
      ...extra,
    });
    const { startMcpServer } = await import("../mcpServer.ts");
    mcp = await startMcpServer();
    return `http://127.0.0.1:${listeningPort(mcp)}`;
  };

  const viaProxy = { "x-forwarded-for": VISITOR_IP };

  const register = async (base: string, redirectUris: string[] = [CALLBACK]) =>
    fetch(`${base}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json", ...viaProxy },
      body: JSON.stringify({ client_name: "Claude", redirect_uris: redirectUris }),
    });

  const authorizeUrl = (
    base: string,
    clientId: string,
    extra: Record<string, string> = {},
  ) =>
    `${base}/oauth/authorize?${new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: CALLBACK,
      state: "state-123",
      code_challenge: CHALLENGE,
      code_challenge_method: "S256",
      resource: PUBLIC_URL,
      ...extra,
    }).toString()}`;

  const hiddenRequest = (html: string) => {
    const match = /name="request" value="([^"]+)"/.exec(html);
    if (!match) throw new Error("no request field");
    return match[1];
  };

  const submit = (base: string, fields: Record<string, string>) =>
    fetch(`${base}/oauth/authorize`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", ...viaProxy },
      body: new URLSearchParams(fields).toString(),
    });

  const tokenRequest = (base: string, fields: Record<string, string>) =>
    fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", ...viaProxy },
      body: new URLSearchParams(fields).toString(),
    });

  const listTools = (base: string, bearer?: string) =>
    fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });

  /** Registers, signs in and returns the code from the redirect. */
  const signIn = async (base: string) => {
    const { client_id: clientId } = (await (await register(base)).json()) as {
      client_id: string;
    };
    const page = await (await fetch(authorizeUrl(base, clientId))).text();
    const redirect = await submit(base, {
      request: hiddenRequest(page),
      action: "allow",
      username: "scott",
      password: "right-password",
    });
    expect(redirect.status).toBe(302);
    const location = new URL(redirect.headers.get("location") ?? "");
    return { clientId, location, code: location.searchParams.get("code") ?? "" };
  };

  const exchange = async (base: string, clientId: string, code: string) => {
    const response = await tokenRequest(base, {
      grant_type: "authorization_code",
      code,
      code_verifier: VERIFIER,
      redirect_uri: CALLBACK,
      client_id: clientId,
    });
    return {
      status: response.status,
      body: (await response.json()) as Record<string, string | number>,
    };
  };

  it("points an app without a token at the sign-in, and publishes the metadata", async () => {
    const base = await start();

    const unauthorized = await listTools(base);
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers.get("www-authenticate")).toBe(
      'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"',
    );

    const resource = await (
      await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)
    ).json();
    expect(resource).toMatchObject({
      resource: PUBLIC_URL,
      authorization_servers: ["https://mcp.example.com"],
    });
    const server = await (
      await fetch(`${base}/.well-known/oauth-authorization-server`)
    ).json();
    expect(server).toMatchObject({
      issuer: "https://mcp.example.com",
      authorization_endpoint: "https://mcp.example.com/oauth/authorize",
      token_endpoint: "https://mcp.example.com/oauth/token",
      registration_endpoint: "https://mcp.example.com/oauth/register",
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
    });
  });

  it("registers only apps that return to Claude or a loopback address", async () => {
    const base = await start();

    expect((await register(base)).status).toBe(201);
    expect((await register(base, ["http://localhost:33418/callback"])).status).toBe(201);
    expect(
      (await register(base, ["https://evil.example/api/mcp/auth_callback"])).status,
    ).toBe(400);
    expect((await register(base, [`${CALLBACK}?next=evil`])).status).toBe(400);
    expect(
      (await register(base, ["http://claude.ai/api/mcp/auth_callback"])).status,
    ).toBe(400);
  });

  it("signs in with the person's password, mints a key, and signs the session out", async () => {
    const base = await start();
    const { client_id: clientId } = (await (await register(base)).json()) as {
      client_id: string;
    };

    const pageResponse = await fetch(authorizeUrl(base, clientId));
    expect(pageResponse.status).toBe(200);
    expect(pageResponse.headers.get("content-security-policy")).toContain(
      "frame-ancestors 'none'",
    );
    expect(pageResponse.headers.get("content-security-policy")).toContain(
      "form-action 'self' https://claude.ai",
    );
    const page = await pageResponse.text();
    expect(page).toContain("claude.ai");

    const wrong = await submit(base, {
      request: hiddenRequest(page),
      action: "allow",
      username: "scott",
      password: "wrong",
    });
    expect(wrong.status).toBe(401);
    expect(await wrong.text()).toContain("Wrong username or password");

    const redirect = await submit(base, {
      request: hiddenRequest(page),
      action: "allow",
      username: "scott",
      password: "right-password",
    });
    expect(redirect.status).toBe(302);
    const location = new URL(redirect.headers.get("location") ?? "");
    expect(`${location.origin}${location.pathname}`).toBe(CALLBACK);
    expect(location.searchParams.get("state")).toBe("state-123");
    expect(location.searchParams.get("iss")).toBe("https://mcp.example.com");
    expect(location.searchParams.get("code")).toMatch(/^pxo1\.code\./);

    const logins = calls.filter((call) => call.path === "/api/auth/login");
    // Photrix's own login limits see the visitor, not the MCP server.
    expect(logins.every((call) => call.headers["x-forwarded-for"] === VISITOR_IP)).toBe(
      true,
    );
    const mint = calls.find((call) => call.path === "/api/account/mcp-keys");
    expect(JSON.parse(mint?.body ?? "{}")).toMatchObject({
      name: expect.stringMatching(/^Claude via claude\.ai, \d{4}-\d{2}-\d{2}$/),
    });
    const logout = calls.find((call) => call.path === "/api/auth/logout");
    expect(JSON.parse(logout?.body ?? "{}")).toEqual({ token: "session-token" });
  });

  it("sends a cancel back to the app as access_denied, without signing in", async () => {
    const base = await start();
    const { client_id: clientId } = (await (await register(base)).json()) as {
      client_id: string;
    };
    const page = await (await fetch(authorizeUrl(base, clientId))).text();

    const redirect = await submit(base, { request: hiddenRequest(page), action: "deny" });

    expect(redirect.status).toBe(302);
    const location = new URL(redirect.headers.get("location") ?? "");
    expect(location.searchParams.get("error")).toBe("access_denied");
    expect(calls.some((call) => call.path === "/api/auth/login")).toBe(false);
  });

  it("refuses an unregistered app or return address without redirecting", async () => {
    const base = await start();
    const { client_id: clientId } = (await (await register(base)).json()) as {
      client_id: string;
    };

    const badClient = await fetch(authorizeUrl(base, "pxo1.client.forged"), {
      redirect: "manual",
    });
    expect(badClient.status).toBe(400);
    const badRedirect = await fetch(
      authorizeUrl(base, clientId, {
        redirect_uri: "https://claude.com/api/mcp/auth_callback",
      }),
      { redirect: "manual" },
    );
    expect(badRedirect.status).toBe(400);
    const noPkce = await fetch(
      authorizeUrl(base, clientId, { code_challenge_method: "plain" }),
      {
        redirect: "manual",
      },
    );
    expect(noPkce.status).toBe(302);
    expect(new URL(noPkce.headers.get("location") ?? "").searchParams.get("error")).toBe(
      "invalid_request",
    );
  });

  it("exchanges a code once, with the right verifier, for tokens that reach the tools", async () => {
    const base = await start();
    const { clientId, code } = await signIn(base);

    const wrongVerifier = await tokenRequest(base, {
      grant_type: "authorization_code",
      code,
      code_verifier: "w".repeat(43),
      redirect_uri: CALLBACK,
    });
    expect(wrongVerifier.status).toBe(400);

    const tokens = await exchange(base, clientId, code);
    expect(tokens.status).toBe(200);
    expect(tokens.body).toMatchObject({ token_type: "Bearer", expires_in: 3600 });

    const again = await exchange(base, clientId, code);
    expect(again.status).toBe(400);
    expect(again.body.error).toBe("invalid_grant");

    const tools = await listTools(base, String(tokens.body.access_token));
    expect(tools.status).toBe(200);
    // Photrix is reached with the minted key, never the access token itself.
    const lastCheck = calls.filter((call) => call.path === "/api/feature-flags").at(-1);
    expect(lastCheck?.headers.authorization).toBe("Bearer photrix-mcp-v1-key-1");
  });

  it("rejects a tampered access token with invalid_token", async () => {
    const base = await start();
    const { clientId, code } = await signIn(base);
    const tokens = await exchange(base, clientId, code);
    const token = String(tokens.body.access_token);
    const tampered = token.slice(0, -2) + (token.endsWith("AA") ? "BB" : "AA");

    const response = await listTools(base, tampered);

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain('error="invalid_token"');
  });

  it("rotates refresh tokens and refuses an old one", async () => {
    const base = await start();
    const { clientId, code } = await signIn(base);
    const first = await exchange(base, clientId, code);

    const refresh = async (token: string) => {
      const response = await tokenRequest(base, {
        grant_type: "refresh_token",
        refresh_token: token,
        client_id: clientId,
      });
      return {
        status: response.status,
        body: (await response.json()) as Record<string, string>,
      };
    };
    const second = await refresh(first.body.refresh_token as string);
    expect(second.status).toBe(200);
    expect(second.body.refresh_token).not.toBe(first.body.refresh_token);
    const third = await refresh(second.body.refresh_token);
    expect(third.status).toBe(200);

    // Two rotations old: a copy, not a lost response.
    const replay = await refresh(first.body.refresh_token as string);
    expect(replay.status).toBe(400);
    expect(replay.body.error).toBe("invalid_grant");
  });

  it("ends the connection at refresh once the key is revoked in Photrix", async () => {
    const base = await start();
    const { clientId, code } = await signIn(base);
    const tokens = await exchange(base, clientId, code);
    validKeys.clear();

    const response = await tokenRequest(base, {
      grant_type: "refresh_token",
      refresh_token: String(tokens.body.refresh_token),
    });

    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toBe("invalid_grant");
  });

  it("still takes raw MCP keys as bearers", async () => {
    const base = await start();
    validKeys.add("photrix-mcp-v1-raw");

    expect((await listTools(base, "photrix-mcp-v1-raw")).status).toBe(200);
    expect((await listTools(base, "photrix-mcp-v1-wrong")).status).toBe(401);
  });

  it("serves no OAuth endpoints when it isn't configured", async () => {
    const base = await start({ MCP_PUBLIC_URL: undefined, MCP_OAUTH_SECRET: undefined });

    expect((await fetch(`${base}/.well-known/oauth-authorization-server`)).status).toBe(
      404,
    );
    expect((await register(base)).status).toBe(404);
    const response = await listTools(base);
    expect(response.headers.get("www-authenticate")).toBe('Bearer realm="photrix"');
  });
  describe("passkey sign-in", () => {
    const openPage = async (base: string) => {
      const { client_id: clientId } = (await (await register(base)).json()) as {
        client_id: string;
      };
      const response = await fetch(authorizeUrl(base, clientId));
      const html = await response.text();
      return { clientId, response, html, request: hiddenRequest(html) };
    };

    const passkeyOptions = (base: string, request: string) =>
      fetch(`${base}/oauth/passkey/options`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", ...viaProxy },
        body: new URLSearchParams({ request }).toString(),
      });

    const bindingFor = (request: string) =>
      createHash("sha256").update(`photrix-oauth-passkey\0${request}`).digest("base64url");

    it("allows only the page's own script, and still refuses framing", async () => {
      const base = await start();
      const { response, html } = await openPage(base);
      const csp = response.headers.get("content-security-policy") ?? "";
      const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
      const hash = createHash("sha256").update(script).digest("base64");
      expect(csp).toContain(`script-src 'sha256-${hash}'`);
      expect(csp).toContain("connect-src 'self'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("default-src 'none'");
      expect(csp).not.toMatch(/script-src[^;]*unsafe/);
      expect(response.headers.get("x-frame-options")).toBe("DENY");
      expect(html).toContain("Allow with a passkey");
      // The password form is unchanged.
      expect(html).toContain('name="password"');
      expect(html).toContain('value="allow"');
    });

    it("signs in with a passkey bound to the page's request", async () => {
      const base = await start();
      const { clientId, request } = await openPage(base);

      const optionsResponse = await passkeyOptions(base, request);
      expect(optionsResponse.status).toBe(200);
      const { sessionId, options } = (await optionsResponse.json()) as {
        sessionId: string;
        options: { rpId: string };
      };
      expect(options.rpId).toBe("mcp.example.com");
      const asked = calls.find((c) => c.path === "/api/auth/passkey/authentication-options");
      expect(JSON.parse(asked?.body ?? "{}")).toEqual({ binding: bindingFor(request) });

      const redirect = await submit(base, {
        request,
        action: "passkey",
        passkey: JSON.stringify({ id: "good-credential", response: {} }),
        passkey_session: sessionId,
      });
      expect(redirect.status).toBe(302);
      const location = new URL(redirect.headers.get("location") ?? "");
      expect(location.searchParams.get("state")).toBe("state-123");
      const code = location.searchParams.get("code") ?? "";
      expect(code).not.toBe("");

      const verify = calls.find((c) => c.path === "/api/auth/passkey/authentication-verify");
      expect(verify?.headers["x-forwarded-for"]).toBe(VISITOR_IP);
      expect(JSON.parse(verify?.body ?? "{}")).toMatchObject({
        sessionId,
        binding: bindingFor(request),
      });
      // The session made the key and was signed straight out.
      expect(calls.map((c) => c.path)).toEqual(
        expect.arrayContaining(["/api/account/mcp-keys", "/api/auth/logout"]),
      );

      const tokens = await exchange(base, clientId, code);
      expect(tokens.status).toBe(200);
      expect((await listTools(base, String(tokens.body.access_token))).status).toBe(200);
    });

    it("refuses a passkey challenge from another sign-in page", async () => {
      const base = await start();
      const first = await openPage(base);
      const second = await openPage(base);
      const { sessionId } = (await (await passkeyOptions(base, first.request)).json()) as {
        sessionId: string;
      };

      const response = await submit(base, {
        request: second.request,
        action: "passkey",
        passkey: JSON.stringify({ id: "good-credential", response: {} }),
        passkey_session: sessionId,
      });
      expect(response.status).toBe(401);
      expect(await response.text()).toContain("That passkey didn&#39;t sign you in");
      expect(calls.some((c) => c.path === "/api/account/mcp-keys")).toBe(false);
    });

    it("refuses a replayed passkey", async () => {
      const base = await start();
      const { request } = await openPage(base);
      const { sessionId } = (await (await passkeyOptions(base, request)).json()) as {
        sessionId: string;
      };
      const fields = {
        request,
        action: "passkey",
        passkey: JSON.stringify({ id: "good-credential", response: {} }),
        passkey_session: sessionId,
      };
      expect((await submit(base, fields)).status).toBe(302);
      expect((await submit(base, fields)).status).toBe(401);
    });

    it("won't hand out a challenge for an expired or forged request", async () => {
      const base = await start();
      expect((await passkeyOptions(base, "not-a-request")).status).toBe(400);

      jest.useFakeTimers({ now: Date.now(), doNotFake: ["setTimeout", "setImmediate", "nextTick", "queueMicrotask"] });
      try {
        const { request } = await openPage(base);
        jest.setSystemTime(Date.now() + 11 * 60_000);
        expect((await passkeyOptions(base, request)).status).toBe(400);
      } finally {
        jest.useRealTimers();
      }
      expect(calls.some((c) => c.path === "/api/auth/passkey/authentication-options")).toBe(
        false,
      );
    });

    it("offers no challenge when Photrix's passkeys belong to another address", async () => {
      fakeRpId = "photos.other.example";
      const base = await start();
      const { request } = await openPage(base);
      const response = await passkeyOptions(base, request);
      expect(response.status).toBe(503);
    });

    it("needs a finished passkey, and passes on Photrix's throttle", async () => {
      const base = await start();
      const { request } = await openPage(base);
      const missing = await submit(base, { request, action: "passkey" });
      expect(missing.status).toBe(400);

      const { sessionId } = (await (await passkeyOptions(base, request)).json()) as {
        sessionId: string;
      };
      const throttled = await submit(base, {
        request,
        action: "passkey",
        passkey: JSON.stringify({ id: "throttled", response: {} }),
        passkey_session: sessionId,
      });
      expect(throttled.status).toBe(429);
    });

    it("cancels on any other action, without a sign-in", async () => {
      const base = await start();
      const { request } = await openPage(base);
      const response = await submit(base, { request, action: "deny" });
      expect(response.status).toBe(302);
      expect(new URL(response.headers.get("location") ?? "").searchParams.get("error")).toBe(
        "access_denied",
      );
    });
  });
});

describe("MCP OAuth settings", () => {
  const problems = (vars: Record<string, string | undefined>) => {
    try {
      loadConfig(vars);
      return "";
    } catch (error) {
      return String(error);
    }
  };

  it("needs the address and the secret together, over https, at /mcp", () => {
    expect(problems({ MCP_PUBLIC_URL: PUBLIC_URL })).toContain("set both");
    expect(problems({ MCP_OAUTH_SECRET: SECRET })).toContain("set both");
    expect(problems({ MCP_PUBLIC_URL: PUBLIC_URL, MCP_OAUTH_SECRET: "short" })).toContain(
      "at least 32",
    );
    expect(
      problems({
        MCP_PUBLIC_URL: "http://mcp.example.com/mcp",
        MCP_OAUTH_SECRET: SECRET,
      }),
    ).toContain("https://");
    expect(
      problems({
        MCP_PUBLIC_URL: "https://mcp.example.com/other",
        MCP_OAUTH_SECRET: SECRET,
      }),
    ).toContain("/mcp");
    expect(
      problems({
        MCP_PUBLIC_URL: PUBLIC_URL,
        MCP_OAUTH_SECRET: SECRET,
        MCP_AUTH_TOKEN: "gate",
      }),
    ).toContain("MCP_AUTH_TOKEN");
    expect(
      problems({ MCP_PUBLIC_URL: PUBLIC_URL, MCP_OAUTH_SECRET: SECRET }),
    ).not.toContain("MCP_");
  });
});
