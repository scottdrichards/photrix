import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type http from "node:http";
import { clientIpFromRequest } from "../../common/clientIp.ts";
import { readTextBody } from "../../common/readBody.ts";
import { attempt } from "../../common/result.ts";
import { config } from "../../config/config.ts";
import { createPhotrixApi, photrixBaseUrl } from "../photrixApi.ts";
import { PASSKEY_SCRIPT_HASH, renderErrorPage, renderLoginPage } from "./loginPage.ts";
import { createRateLimit } from "./rateLimit.ts";
import { isSealed, open, seal } from "./sealedToken.ts";

// A small OAuth 2.1 authorization server inside the MCP server, so apps such as
// Claude's custom connectors can connect without anyone pasting a key:
//
// - Dynamic client registration (RFC 7591) is stateless: the client id is a
//   sealed record of the app's redirect addresses. Only Claude's own callback
//   and loopback addresses are accepted, so nobody can register an app that
//   sends a sign-in somewhere else.
// - /oauth/authorize shows a Photrix sign-in and consent page. On "Allow" it
//   signs in to Photrix with the person's password (Photrix's own login limits
//   apply, against the person's real address), makes an MCP key for the app,
//   and signs that session straight out again.
// - Codes, access tokens and refresh tokens are sealed records that carry that
//   MCP key, so they are useless to Photrix itself and only this server can
//   read them. Access tokens last an hour; refresh tokens rotate on every use.
//   Revoking the MCP key in Photrix cuts the app off.
// - A passkey works in place of the password. The page's script asks for a
//   challenge bound to its own authorization request; Photrix checks the
//   assertion (origin, rpId, user verification, the challenge is single-use
//   and expires in 2 min) and applies its login throttle, as for a password.
// - PKCE (S256) is required. Every endpoint is rate-limited per address.

const ACCESS_TTL_S = 60 * 60;
const REFRESH_TTL_S = 30 * 24 * 60 * 60;
const CODE_TTL_S = 60;
const REQUEST_TTL_S = 10 * 60;
/** A refresh retried right after its rotation (a lost response) still works this long. */
const REFRESH_GRACE_MS = 60_000;
const FORM_MAX_BYTES = 16 * 1024;
const MAX_STATE_LENGTH = 2048;
const MAX_CLIENT_NAME_LENGTH = 80;
const MAX_REDIRECT_URIS = 5;
const CLAUDE_CALLBACK_HOSTS = new Set(["claude.ai", "claude.com"]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

type Settings = { publicUrl: string; secret: string; issuer: string };

/** The OAuth settings when MCP_PUBLIC_URL and MCP_OAUTH_SECRET are set, else null. */
export const oauthSettings = (): Settings | null => {
  const { publicUrl, secret } = config().mcp.oauth;
  if (!publicUrl || !secret) return null;
  return { publicUrl, secret, issuer: new URL(publicUrl).origin };
};

const resourceMetadataUrl = ({ issuer, publicUrl }: Settings) =>
  `${issuer}/.well-known/oauth-protected-resource${new URL(publicUrl).pathname}`;

/** The WWW-Authenticate value that points an app at the sign-in. */
export const bearerChallenge = (settings: Settings, invalidToken = false): string =>
  `Bearer resource_metadata="${resourceMetadataUrl(settings)}"` +
  (invalidToken ? ', error="invalid_token"' : "");

const nowSeconds = () => Math.floor(Date.now() / 1000);

type ClientRecord = { r: string[]; n: string };
type RequestRecord = {
  c: string;
  ru: string;
  s?: string;
  cc: string;
  n: string;
  exp: number;
};
type CodeRecord = {
  k: string;
  c: string;
  ru: string;
  cc: string;
  j: string;
  exp: number;
};
type AccessRecord = { k: string; a: string; exp: number };
type RefreshRecord = { k: string; c: string; f: string; j: string; exp: number };

/**
 * For a sealed bearer: the MCP key inside a live access token for this server,
 * or "invalid". For anything else (a raw MCP key) null, so the caller treats it
 * as a key.
 */
export const mcpKeyFromBearer = (bearer: string): { key: string } | "invalid" | null => {
  if (!isSealed(bearer)) return null;
  const settings = oauthSettings();
  if (!settings) return "invalid";
  const record = open<AccessRecord>(settings.secret, "access", bearer);
  if (!record || record.exp <= nowSeconds() || record.a !== settings.publicUrl) {
    return "invalid";
  }
  return typeof record.k === "string" ? { key: record.k } : "invalid";
};

// --- Redirect addresses ---

const parseUrl = (value: string): URL | null => {
  try {
    return new URL(value);
  } catch {
    return null;
  }
};

const isLoopback = (url: URL) =>
  url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);

/** Claude's web callback, or a loopback callback on any port (Claude Code, Desktop). */
const isAllowedRedirectUri = (value: string): boolean => {
  const url = parseUrl(value);
  if (!url || url.hash || url.username || url.password) return false;
  if (
    url.protocol === "https:" &&
    CLAUDE_CALLBACK_HOSTS.has(url.hostname) &&
    url.port === "" &&
    url.pathname === "/api/mcp/auth_callback" &&
    url.search === ""
  ) {
    return true;
  }
  return isLoopback(url) && url.pathname === "/callback";
};

/** Exact match, except a loopback address may use any port (RFC 8252 7.3). */
const redirectMatches = (registered: string, presented: string): boolean => {
  if (registered === presented) return true;
  const a = parseUrl(registered);
  const b = parseUrl(presented);
  if (!a || !b || !isLoopback(a) || !isLoopback(b)) return false;
  return (
    a.hostname === b.hostname &&
    a.pathname === b.pathname &&
    a.search === b.search &&
    isAllowedRedirectUri(presented)
  );
};

// --- Responses ---

const NO_STORE = { "cache-control": "no-store", pragma: "no-cache" };

const sendJson = (
  res: http.ServerResponse,
  status: number,
  body: object,
  headers: Record<string, string> = {},
) => {
  res.writeHead(status, { "content-type": "application/json", ...NO_STORE, ...headers });
  res.end(JSON.stringify(body));
};

const oauthError = (
  res: http.ServerResponse,
  status: number,
  error: string,
  description?: string,
  headers: Record<string, string> = {},
) =>
  sendJson(
    res,
    status,
    description ? { error, error_description: description } : { error },
    headers,
  );

const sendHtml = (
  res: http.ServerResponse,
  status: number,
  html: string,
  formTarget?: string,
) => {
  const formAction = ["'self'", formTarget].filter(Boolean).join(" ");
  // The sign-in page (the one with a form target) runs exactly one script, the
  // passkey button's, allowed by its hash; it may only fetch from this origin.
  const script = formTarget
    ? `; script-src '${PASSKEY_SCRIPT_HASH}'; connect-src 'self'`
    : "";
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    ...NO_STORE,
    // form-action covers the redirect back to the app after the form posts.
    "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'${script}; form-action ${formAction}; frame-ancestors 'none'; base-uri 'none'`,
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
  });
  res.end(html);
};

const redirectTo = (
  res: http.ServerResponse,
  target: string,
  params: Record<string, string | undefined>,
) => {
  const url = new URL(target);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(key, value);
  }
  res.writeHead(302, { location: url.toString(), ...NO_STORE });
  res.end();
};

const tooMany = (res: http.ServerResponse, retryAfter: number) =>
  oauthError(res, 429, "slow_down", "Too many requests, try again later", {
    "retry-after": String(retryAfter),
  });

// --- Rate limits, per client address ---

const limits = {
  register: createRateLimit(20, 15 * 60_000),
  authorizePage: createRateLimit(60, 15 * 60_000),
  passkeyOptions: createRateLimit(30, 15 * 60_000),
  signIn: createRateLimit(20, 15 * 60_000),
  token: createRateLimit(60, 60_000),
};
const clientKey = (req: http.IncomingMessage) => clientIpFromRequest(req) ?? "unknown";

// --- Metadata ---

const protectedResourceMetadata = (settings: Settings) => ({
  resource: settings.publicUrl,
  authorization_servers: [settings.issuer],
  bearer_methods_supported: ["header"],
  resource_name: "Photrix",
});

const authorizationServerMetadata = ({ issuer }: Settings) => ({
  issuer,
  authorization_endpoint: `${issuer}/oauth/authorize`,
  token_endpoint: `${issuer}/oauth/token`,
  registration_endpoint: `${issuer}/oauth/register`,
  response_types_supported: ["code"],
  grant_types_supported: ["authorization_code", "refresh_token"],
  code_challenge_methods_supported: ["S256"],
  token_endpoint_auth_methods_supported: ["none"],
  authorization_response_iss_parameter_supported: true,
});

// --- Registration ---

const register = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  settings: Settings,
) => {
  let body: unknown;
  try {
    body = JSON.parse(await readTextBody(req, FORM_MAX_BYTES));
  } catch {
    oauthError(res, 400, "invalid_client_metadata", "Send the registration as JSON.");
    return;
  }
  const record = (typeof body === "object" && body !== null ? body : {}) as Record<
    string,
    unknown
  >;
  const uris = record.redirect_uris;
  if (
    !Array.isArray(uris) ||
    uris.length === 0 ||
    uris.length > MAX_REDIRECT_URIS ||
    !uris.every((uri): uri is string => typeof uri === "string")
  ) {
    oauthError(
      res,
      400,
      "invalid_redirect_uri",
      "redirect_uris must list 1 to 5 addresses.",
    );
    return;
  }
  const refused = uris.find((uri) => !isAllowedRedirectUri(uri));
  if (refused !== undefined) {
    oauthError(
      res,
      400,
      "invalid_redirect_uri",
      "This server only signs in to Claude's callback or a loopback address.",
    );
    return;
  }
  const rawName = typeof record.client_name === "string" ? record.client_name : "";
  const name =
    rawName
      .replace(/\p{Cc}/gu, "")
      .trim()
      .slice(0, MAX_CLIENT_NAME_LENGTH) || "An MCP app";
  const clientId = seal(settings.secret, "client", {
    r: uris,
    n: name,
  } satisfies ClientRecord);
  sendJson(res, 201, {
    client_id: clientId,
    client_id_issued_at: nowSeconds(),
    client_name: name,
    redirect_uris: uris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  });
};

// --- Authorization ---

const PKCE_CHALLENGE = /^[A-Za-z0-9_-]{43,128}$/;
const PKCE_VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

const resourceMatches = (settings: Settings, resource: string | null) =>
  resource === null ||
  resource === settings.publicUrl ||
  resource === `${settings.publicUrl}/`;

const authorizePage = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  settings: Settings,
) => {
  const params = new URL(req.url ?? "/", settings.issuer).searchParams;
  const clientId = params.get("client_id") ?? "";
  const client = open<ClientRecord>(settings.secret, "client", clientId);
  if (!client) {
    sendHtml(
      res,
      400,
      renderErrorPage(
        "This app isn't registered with this Photrix server. Try connecting again.",
      ),
    );
    return;
  }
  const presented = params.get("redirect_uri");
  const redirectUri =
    presented === null
      ? client.r.length === 1
        ? client.r[0]
        : null
      : client.r.some((registered) => redirectMatches(registered, presented))
        ? presented
        : null;
  if (!redirectUri) {
    sendHtml(
      res,
      400,
      renderErrorPage("The app's return address doesn't match its registration."),
    );
    return;
  }
  // From here on, problems go back to the app.
  const state = params.get("state") ?? undefined;
  const back = (error: string, description: string) =>
    redirectTo(res, redirectUri, {
      error,
      error_description: description,
      state,
      iss: settings.issuer,
    });
  if (state !== undefined && state.length > MAX_STATE_LENGTH) {
    back("invalid_request", "state is too long");
    return;
  }
  if (params.get("response_type") !== "code") {
    back("unsupported_response_type", "Only response_type=code is supported");
    return;
  }
  const challenge = params.get("code_challenge") ?? "";
  if (params.get("code_challenge_method") !== "S256" || !PKCE_CHALLENGE.test(challenge)) {
    back("invalid_request", "PKCE with code_challenge_method=S256 is required");
    return;
  }
  if (!resourceMatches(settings, params.get("resource"))) {
    back("invalid_target", "Unknown resource");
    return;
  }
  const request = seal(settings.secret, "request", {
    c: clientId,
    ru: redirectUri,
    ...(state !== undefined ? { s: state } : {}),
    cc: challenge,
    n: client.n,
    exp: nowSeconds() + REQUEST_TTL_S,
  } satisfies RequestRecord);
  const target = new URL(redirectUri);
  sendHtml(
    res,
    200,
    renderLoginPage({ request, clientName: client.n, redirectHost: target.host }),
    target.origin,
  );
};

type SignIn =
  | { ok: true; key: string }
  | { ok: false; reason: "credentials" | "throttled" | "unavailable" };

const postToPhotrix = (path: string, body: object, headers: Record<string, string> = {}) =>
  attempt(
    fetch(`${photrixBaseUrl()}${path}`, {
      method: "POST",
      signal: AbortSignal.timeout(config().mcp.timeoutMs),
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
  );

const tokenFrom = async (response: Response): Promise<string | null> => {
  if (!response.ok) return null;
  const body = await attempt(response.json() as Promise<{ token?: unknown }>);
  return body.ok && typeof body.value?.token === "string" ? body.value.token : null;
};

/** The person's address, so Photrix's own login limits and records see them, not this server. */
const forwardedFor = (clientIp: string | null): Record<string, string> =>
  clientIp ? { "x-forwarded-for": clientIp } : {};

/**
 * Signs in to Photrix as the person (`path` and `body` are a password or a
 * passkey sign-in), makes an MCP key for the app, and signs that session out.
 */
const signInAndMintKey = async (
  path: "/api/auth/login" | "/api/auth/passkey/authentication-verify",
  body: object,
  clientIp: string | null,
  keyName: string,
): Promise<SignIn> => {
  const login = await postToPhotrix(path, body, forwardedFor(clientIp));
  if (!login.ok) return { ok: false, reason: "unavailable" };
  if (login.value.status === 401) return { ok: false, reason: "credentials" };
  if (login.value.status === 429) return { ok: false, reason: "throttled" };
  const session = await tokenFrom(login.value);
  if (!session) return { ok: false, reason: "unavailable" };

  const minted = await postToPhotrix(
    "/api/account/mcp-keys",
    { name: keyName },
    { authorization: `Bearer ${session}` },
  );
  const key = minted.ok ? await tokenFrom(minted.value) : null;
  // The session was only for making the key. If this sign-out fails the
  // session still expires on its own, so the result stands either way.
  await postToPhotrix("/api/auth/logout", { token: session });
  return key ? { ok: true, key } : { ok: false, reason: "unavailable" };
};

/**
 * The tag that binds a passkey challenge to one authorization request: a hash
 * of the sealed request, which is unique per page. Photrix redeems the
 * challenge only with the same tag.
 */
const passkeyBindingFor = (request: string): string =>
  createHash("sha256").update(`photrix-oauth-passkey\0${request}`).digest("base64url");

const openPendingRequest = (settings: Settings, request: string): RequestRecord | null => {
  const record = open<RequestRecord>(settings.secret, "request", request);
  return record && record.exp > nowSeconds() ? record : null;
};

/**
 * POST /oauth/passkey/options: a challenge for the passkey button, bound to the
 * page's own request. Refused when this address isn't Photrix's passkey origin,
 * since an assertion made here could never verify.
 */
const passkeyOptions = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  settings: Settings,
) => {
  const form = new URLSearchParams(await readTextBody(req, FORM_MAX_BYTES));
  const request = form.get("request") ?? "";
  if (!openPendingRequest(settings, request)) {
    oauthError(res, 400, "invalid_request", "This sign-in page has expired. Go back to the app and connect again.");
    return;
  }
  const unavailable = () =>
    oauthError(res, 503, "temporarily_unavailable", "Passkeys aren't available here. Use your password.");
  const response = await postToPhotrix(
    "/api/auth/passkey/authentication-options",
    { binding: passkeyBindingFor(request) },
    forwardedFor(clientIpFromRequest(req)),
  );
  if (!response.ok || !response.value.ok) {
    unavailable();
    return;
  }
  const body = await attempt(
    response.value.json() as Promise<{ options?: { rpId?: unknown }; sessionId?: unknown }>,
  );
  if (
    !body.ok ||
    typeof body.value.sessionId !== "string" ||
    body.value.options?.rpId !== new URL(settings.issuer).hostname
  ) {
    unavailable();
    return;
  }
  sendJson(res, 200, { options: body.value.options, sessionId: body.value.sessionId });
};

const keyNameFor = (clientName: string, redirectUri: string) => {
  const date = new Date().toISOString().slice(0, 10);
  const name = `${clientName} via ${new URL(redirectUri).hostname}, ${date}`;
  return name.slice(0, 100);
};

const authorizeSubmit = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  settings: Settings,
) => {
  const form = new URLSearchParams(await readTextBody(req, FORM_MAX_BYTES));
  const request = form.get("request") ?? "";
  const record = openPendingRequest(settings, request);
  if (!record) {
    sendHtml(
      res,
      400,
      renderErrorPage(
        "This sign-in page has expired. Go back to the app and connect again.",
      ),
    );
    return;
  }
  const target = new URL(record.ru);
  const back = (params: Record<string, string>) =>
    redirectTo(res, record.ru, { ...params, state: record.s, iss: settings.issuer });
  // "allow" is the password button, "passkey" the passkey one: both are the
  // person choosing to allow. Anything else cancels.
  const action = form.get("action");
  if (action !== "allow" && action !== "passkey") {
    back({ error: "access_denied", error_description: "The person cancelled" });
    return;
  }
  const username = (form.get("username") ?? "").trim().slice(0, 256);
  const again = (status: number, error: string) =>
    sendHtml(
      res,
      status,
      renderLoginPage({
        request,
        clientName: record.n,
        redirectHost: target.host,
        error,
        username,
      }),
      target.origin,
    );
  const clientIp = clientIpFromRequest(req);
  const wait = limits.signIn(clientIp ?? "unknown");
  if (wait > 0) {
    res.setHeader("retry-after", String(wait));
    again(429, "Too many sign-in attempts. Wait a few minutes and try again.");
    return;
  }
  const keyName = keyNameFor(record.n, record.ru);
  let result: SignIn;
  if (action === "passkey") {
    const sessionId = form.get("passkey_session") ?? "";
    let response: unknown;
    try {
      response = JSON.parse(form.get("passkey") ?? "");
    } catch {
      // Not JSON: the same as no passkey at all, answered just below.
      response = null;
    }
    if (!sessionId || typeof response !== "object" || response === null) {
      again(400, "The passkey sign-in didn't finish. Try again, or use your password.");
      return;
    }
    result = await signInAndMintKey(
      "/api/auth/passkey/authentication-verify",
      { sessionId, response, binding: passkeyBindingFor(request) },
      clientIp,
      keyName,
    );
  } else {
    const password = (form.get("password") ?? "").slice(0, 1024);
    if (!username || !password) {
      again(400, "Enter your Photrix username and password.");
      return;
    }
    result = await signInAndMintKey(
      "/api/auth/login",
      { username, password },
      clientIp,
      keyName,
    );
  }
  if (!result.ok) {
    if (result.reason === "credentials")
      again(
        401,
        action === "passkey"
          ? "That passkey didn't sign you in. Try again, or use your password."
          : "Wrong username or password.",
      );
    else if (result.reason === "throttled")
      again(429, "Too many sign-in attempts. Wait a few minutes and try again.");
    else again(503, "Photrix didn't answer. Try again in a moment.");
    return;
  }
  const code = seal(settings.secret, "code", {
    k: result.key,
    c: record.c,
    ru: record.ru,
    cc: record.cc,
    j: randomBytes(16).toString("base64url"),
    exp: nowSeconds() + CODE_TTL_S,
  } satisfies CodeRecord);
  back({ code });
};

// --- Tokens ---

/** Codes are single-use: ids of the redeemed ones, until they'd have expired anyway. */
const redeemedCodes = new Map<string, number>();
const markRedeemed = (id: string, exp: number): boolean => {
  const now = nowSeconds();
  for (const [key, expiry] of redeemedCodes) {
    if (expiry <= now) redeemedCodes.delete(key);
  }
  if (redeemedCodes.has(id)) return false;
  redeemedCodes.set(id, exp);
  return true;
};

/**
 * Refresh rotation: per sign-in ("family"), the refresh token now current.
 * An older one is refused (it was copied, or replayed), except the one just
 * replaced, briefly, for an app whose refresh response got lost. After a
 * restart any unexpired token is accepted once and becomes current.
 */
const families = new Map<
  string,
  { current: string; previous?: string; rotatedAt: number }
>();
const MAX_FAMILIES = 10_000;

const safeEqual = (a: string, b: string) => {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
};

const issueTokens = (
  res: http.ServerResponse,
  settings: Settings,
  key: string,
  clientId: string,
  family: string,
) => {
  const now = nowSeconds();
  const jti = randomBytes(16).toString("base64url");
  const existing = families.get(family);
  if (!existing && families.size >= MAX_FAMILIES) {
    const oldest = families.keys().next().value;
    if (oldest !== undefined) families.delete(oldest);
  }
  families.set(family, {
    current: jti,
    previous: existing?.current,
    rotatedAt: Date.now(),
  });
  sendJson(res, 200, {
    access_token: seal(settings.secret, "access", {
      k: key,
      a: settings.publicUrl,
      exp: now + ACCESS_TTL_S,
    } satisfies AccessRecord),
    token_type: "Bearer",
    expires_in: ACCESS_TTL_S,
    refresh_token: seal(settings.secret, "refresh", {
      k: key,
      c: clientId,
      f: family,
      j: jti,
      exp: now + REFRESH_TTL_S,
    } satisfies RefreshRecord),
  });
};

const readTokenForm = async (req: http.IncomingMessage): Promise<URLSearchParams> => {
  const text = await readTextBody(req, FORM_MAX_BYTES);
  const type = String(req.headers["content-type"] ?? "");
  if (type.includes("application/json")) {
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      return new URLSearchParams(
        Object.entries(parsed).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string",
        ),
      );
    } catch {
      return new URLSearchParams();
    }
  }
  return new URLSearchParams(text);
};

const token = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  settings: Settings,
) => {
  const form = await readTokenForm(req);
  const grantType = form.get("grant_type");
  const clientId = form.get("client_id");

  if (grantType === "authorization_code") {
    const code = open<CodeRecord>(settings.secret, "code", form.get("code") ?? "");
    if (!code || code.exp <= nowSeconds()) {
      oauthError(res, 400, "invalid_grant", "The code is invalid or expired");
      return;
    }
    const verifier = form.get("code_verifier") ?? "";
    const presentedRedirect = form.get("redirect_uri");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    if (
      (clientId !== null && clientId !== code.c) ||
      (presentedRedirect !== null && presentedRedirect !== code.ru) ||
      !PKCE_VERIFIER.test(verifier) ||
      !safeEqual(challenge, code.cc)
    ) {
      oauthError(res, 400, "invalid_grant", "The code doesn't match this request");
      return;
    }
    if (!markRedeemed(code.j, code.exp)) {
      oauthError(res, 400, "invalid_grant", "The code was already used");
      return;
    }
    issueTokens(res, settings, code.k, code.c, randomBytes(16).toString("base64url"));
    return;
  }

  if (grantType === "refresh_token") {
    const refresh = open<RefreshRecord>(
      settings.secret,
      "refresh",
      form.get("refresh_token") ?? "",
    );
    if (
      !refresh ||
      refresh.exp <= nowSeconds() ||
      (clientId !== null && clientId !== refresh.c)
    ) {
      oauthError(res, 400, "invalid_grant", "The refresh token is invalid or expired");
      return;
    }
    const family = families.get(refresh.f);
    const allowed =
      !family ||
      family.current === refresh.j ||
      (family.previous === refresh.j && Date.now() - family.rotatedAt < REFRESH_GRACE_MS);
    if (!allowed) {
      oauthError(res, 400, "invalid_grant", "The refresh token was already used");
      return;
    }
    // A revoked MCP key ends the connection here rather than on the next tool call.
    const check = await attempt(createPhotrixApi(refresh.k).checkAuth());
    const verdict = check.ok ? check.value : "unreachable";
    if (verdict === "unauthorized") {
      families.delete(refresh.f);
      oauthError(res, 400, "invalid_grant", "This app's access was revoked in Photrix");
      return;
    }
    if (verdict === "unreachable") {
      oauthError(res, 503, "temporarily_unavailable", "Photrix didn't answer");
      return;
    }
    issueTokens(res, settings, refresh.k, refresh.c, refresh.f);
    return;
  }

  oauthError(res, 400, "unsupported_grant_type");
};

/**
 * Serves the OAuth and metadata endpoints. Returns false for any other path,
 * so the MCP server carries on with it.
 */
export const handleOAuthRequest = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  pathname: string,
): Promise<boolean> => {
  const settings = oauthSettings();
  if (!settings) return false;
  const method = req.method ?? "GET";

  if (pathname.startsWith("/.well-known/oauth-protected-resource")) {
    if (method !== "GET") return false;
    sendJson(res, 200, protectedResourceMetadata(settings), {
      "cache-control": "public, max-age=3600",
      "access-control-allow-origin": "*",
    });
    return true;
  }
  if (pathname === "/.well-known/oauth-authorization-server") {
    if (method !== "GET") return false;
    sendJson(res, 200, authorizationServerMetadata(settings), {
      "cache-control": "public, max-age=3600",
      "access-control-allow-origin": "*",
    });
    return true;
  }
  if (!pathname.startsWith("/oauth/")) return false;

  const ip = clientKey(req);
  if (pathname === "/oauth/register" && method === "POST") {
    const wait = limits.register(ip);
    if (wait > 0) tooMany(res, wait);
    else await register(req, res, settings);
    return true;
  }
  if (pathname === "/oauth/authorize" && method === "GET") {
    const wait = limits.authorizePage(ip);
    if (wait > 0) tooMany(res, wait);
    else authorizePage(req, res, settings);
    return true;
  }
  if (pathname === "/oauth/authorize" && method === "POST") {
    await authorizeSubmit(req, res, settings);
    return true;
  }
  if (pathname === "/oauth/passkey/options" && method === "POST") {
    const wait = limits.passkeyOptions(ip);
    if (wait > 0) tooMany(res, wait);
    else await passkeyOptions(req, res, settings);
    return true;
  }
  if (pathname === "/oauth/token" && method === "POST") {
    const wait = limits.token(ip);
    if (wait > 0) tooMany(res, wait);
    else await token(req, res, settings);
    return true;
  }
  oauthError(res, 404, "not_found");
  return true;
};
