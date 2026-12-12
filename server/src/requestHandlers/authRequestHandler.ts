import type http from "node:http";
import {
  SEARCH_SOURCES,
  type ShareScope,
} from "@photrix/filter-contract";
import {
  extractToken,
  getSessionUsername,
  getTokenOwner,
  isShareToken,
  issueSelectionLink,
  issueShareToken,
  issueToken,
  recordShareLink,
  revokeToken,
  validateCredentials,
  validateToken,
} from "../auth/authService.ts";
import {
  generatePasskeyAuthenticationOptions,
  generatePasskeyRegistrationOptions,
  isPasskeySupported,
  isPublicOriginConfigured,
  verifyPasskeyAuthentication,
  verifyPasskeyRegistration,
} from "../auth/passkeyService.ts";
import {
  assertShareFilterIsScoped,
  normalizeShareSearchSources,
  resolveShareFilter,
  ShareScopeError,
} from "../shareScope/shareScope.ts";
import { clientIpFromRequest } from "../auth/ipLocation.ts";
import { LoginThrottledError, throttleLogin } from "../auth/loginThrottle.ts";
import type { IndexDatabase } from "../indexDatabase/indexDatabase.ts";
import { FilterCompileError, filterToSQL } from "../indexDatabase/filterToSQL.ts";
import { generateShareDescription } from "../shareDescription/generateShareDescription.ts";
import { selectionLabel } from "../shareDescription/selectionLabel.ts";
import { writeJson } from "../common/writeJson.ts";
import { readJsonRequest } from "../common/readBody.ts";

export const authLoginHandler = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
) => {
  const body = await readJsonRequest<{ username?: unknown; password?: unknown }>(req, res);
  if (!body) return;

  if (typeof body.username !== "string" || typeof body.password !== "string") {
    writeJson(res, 400, { error: "username and password required" });
    return;
  }

  const { username, password } = body;
  const clientIp = clientIpFromRequest(req);
  let token: string | null;
  try {
    token = await throttleLogin(clientIp, () =>
      validateCredentials(username, password, clientIp),
    );
  } catch (error) {
    if (error instanceof LoginThrottledError) {
      res.setHeader("Retry-After", String(error.retryAfterSeconds));
      writeJson(res, 429, { error: "Too many login attempts, try again later" });
      return;
    }
    throw error;
  }
  if (!token) {
    writeJson(res, 401, { error: "Invalid username or password" });
    return;
  }

  writeJson(res, 200, { token });
};

// Issues a share token tied to a specific filter.
// Requires an existing valid token (bypasses the main auth gate, so we validate manually).
// The stored filter is enforced server-side on every request that uses the returned token.
export const authShareTokenHandler = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  database: IndexDatabase,
): Promise<void> => {
  const parsedUrl = new URL(req.url ?? "/", "http://localhost");
  const token = extractToken(
    req.headers["authorization"],
    parsedUrl.searchParams.get("token"),
  );
  if (!token || !validateToken(token)) {
    writeJson(res, 401, { error: "Unauthorized" });
    return;
  }

  // Share tokens may not mint new tokens — only full-auth sessions may.
  if (isShareToken(token)) {
    writeJson(res, 403, { error: "Forbidden" });
    return;
  }

  // Every link is recorded under its owner so it can be listed, expired and
  // revoked. A credential with no resolvable owner may not mint one.
  const owner = getTokenOwner(token);
  if (!owner) {
    writeJson(res, 403, { error: "Forbidden" });
    return;
  }

  const body = await readJsonRequest<ShareScope<unknown>>(req, res);
  if (!body) return;

  // A share token without a filter would be indistinguishable from full access;
  // require a non-null filter so the share is always scoped.
  if (body.filter == null) {
    writeJson(res, 400, { error: "filter is required when issuing a share token" });
    return;
  }

  const semanticQuery = body.semanticQuery?.trim();
  // Feedback #187: sharing everything is allowed, but only when asked for by
  // name. The client asks after the owner confirms the large-share warning.
  const wholeLibraryRequested = body.wholeLibrary === true && !semanticQuery;
  let wholeLibrary = false;

  // `{}` is not null but scopes nothing. A semantic share may have an empty base
  // filter (its query is the scope, resolved per request), but its base filter
  // must still compile; every other share must restrict something. Enforcement
  // checks the resolved filter again on each request.
  try {
    if (semanticQuery) {
      filterToSQL(body.filter, { strict: true });
    } else if (wholeLibraryRequested) {
      // Recorded only when the filter really restricts nothing, so the flag
      // can't relax the check for a link that was meant to be scoped.
      wholeLibrary = !filterToSQL(body.filter, { strict: true }).where;
    } else {
      assertShareFilterIsScoped(body.filter);
    }
  } catch (error) {
    if (error instanceof FilterCompileError || error instanceof ShareScopeError) {
      writeJson(res, 400, {
        error:
          error instanceof FilterCompileError
            ? `Invalid share filter: ${error.message}`
            : "A share link must be limited to a folder, a filter or a search",
      });
      return;
    }
    throw error;
  }
  const searchSources = normalizeShareSearchSources(body.searchSources);
  if (body.searchSources !== undefined && searchSources === null) {
    writeJson(res, 400, {
      error: "searchSources must contain at least one valid source",
    });
    return;
  }

  const scope: ShareScope<unknown> = {
    filter: body.filter,
    ...(semanticQuery ? { semanticQuery } : {}),
    ...(searchSources && searchSources.length < SEARCH_SOURCES.length
      ? { searchSources }
      : {}),
    ...(wholeLibrary ? { wholeLibrary: true } : {}),
  };

  // Preflight: how many items would this share actually grant?
  //
  // Counted through `resolveShareFilter` — the *same* resolution the enforcement
  // path uses — so a semantic share is measured by what it really matches rather
  // than by its unresolved base filter (which is frequently `{}` and would read
  // as the whole library). Returns before minting, so the UI can warn about an
  // oversized share without leaving an unused token behind, and without paying
  // for the description model on a share that may never be created.
  if (parsedUrl.searchParams.get("dryRun") === "1") {
    try {
      const resolvedFilter = await resolveShareFilter(scope, database);
      const { total } = await database.queryFiles({
        filter: resolvedFilter,
        metadata: [],
        pageSize: 1,
      });
      writeJson(res, 200, { count: total });
    } catch (error) {
      if (error instanceof ShareScopeError) {
        writeJson(res, error.statusCode, { error: error.message });
        return;
      }
      throw error;
    }
    return;
  }

  // A caller-supplied label wins; otherwise a locally hosted model names the
  // collection from the filter so link previews read like an album title
  // instead of "Filtered view".
  const rawLabel = (body as { label?: unknown }).label;
  const label =
    typeof rawLabel === "string" && rawLabel.trim()
      ? rawLabel.trim()
      : wholeLibrary
        ? "All photos"
        : await generateShareDescription({
          filter: body.filter,
          ...(semanticQuery ? { semanticQuery } : {}),
          database,
        });

  const shareToken = issueShareToken({ ...scope, description: label });

  // Track the link so the owner can list and revoke it from the account panel.
  recordShareLink(owner, shareToken, label);

  writeJson(res, 200, { token: shareToken });
};

/**
 * The most files one selection link may hold. Each is a bound pair in the
 * query that enforces the link, and SQLite allows 32,766 parameters.
 */
const MAX_SELECTION_LINK_FILES = 5_000;

/**
 * Mints a selection link: a short id for exactly the given files, stored
 * server-side. Unlike a filter link it never grows: files added to the library
 * later are not in it, whatever they look like. Paths the index doesn't have
 * are dropped; a selection with none left is refused.
 */
export const authShareSelectionHandler = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  database: Pick<IndexDatabase, "queryFiles">,
): Promise<void> => {
  const token = extractToken(
    req.headers["authorization"],
    new URL(req.url ?? "/", "http://localhost").searchParams.get("token"),
  );
  if (!token || !validateToken(token)) {
    writeJson(res, 401, { error: "Unauthorized" });
    return;
  }
  // Same rules as a filter link: a share link can't mint another, and every
  // link has an owner who can list and revoke it.
  const owner = isShareToken(token) ? null : getTokenOwner(token);
  if (!owner) {
    writeJson(res, 403, { error: "Forbidden" });
    return;
  }

  const body = await readJsonRequest<{ paths?: unknown }>(req, res);
  if (!body) return;
  const { paths } = body;
  if (
    !Array.isArray(paths) ||
    paths.length === 0 ||
    !paths.every((p): p is string => typeof p === "string" && p.trim().length > 0)
  ) {
    writeJson(res, 400, { error: "paths must be a non-empty list of file paths" });
    return;
  }
  const requested = [...new Set(paths)];
  if (requested.length > MAX_SELECTION_LINK_FILES) {
    writeJson(res, 400, {
      error: `A link can hold at most ${MAX_SELECTION_LINK_FILES.toLocaleString("en-US")} files`,
    });
    return;
  }

  const { items } = await database.queryFiles({
    filter: { relativePath: requested },
    metadata: ["mimeType", "dateTaken", "created", "locationLatitude", "locationLongitude"],
    pageSize: requested.length,
    collapseMomentClusters: false,
  });
  if (items.length === 0) {
    writeJson(res, 400, { error: "None of these files are in the library" });
    return;
  }

  // Store the index's own spelling of each path, so enforcement matches it exactly.
  const stored = items.map((item) => `${item.folder}${item.fileName}`);
  const label = selectionLabel(items);
  const linkToken = await issueSelectionLink(owner, stored, label);
  writeJson(res, 200, { token: linkToken, label, count: stored.length });
};

// --- Passkey endpoints ---

export const passkeyRegistrationOptionsHandler = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> => {
  if (!isPasskeySupported() || !isPublicOriginConfigured()) {
    writeJson(res, 503, { error: "Passkeys not available" });
    return;
  }

  const parsedUrl = new URL(req.url ?? "/", "http://localhost");
  const token = extractToken(
    req.headers["authorization"],
    parsedUrl.searchParams.get("token"),
  );
  if (!token || !validateToken(token)) {
    writeJson(res, 401, { error: "Unauthorized" });
    return;
  }
  // The passkey is always for the signed-in account. Only an interactive
  // session has one: a share link or API key may not add a sign-in method.
  const username = getSessionUsername(token);
  if (!username) {
    writeJson(res, 403, { error: "Forbidden" });
    return;
  }

  const { options, sessionId } = await generatePasskeyRegistrationOptions(username);
  writeJson(res, 200, { options, sessionId });
};

export const passkeyRegistrationVerifyHandler = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> => {
  if (!isPasskeySupported() || !isPublicOriginConfigured()) {
    writeJson(res, 503, { error: "Passkeys not available" });
    return;
  }

  const parsedUrl = new URL(req.url ?? "/", "http://localhost");
  const token = extractToken(
    req.headers["authorization"],
    parsedUrl.searchParams.get("token"),
  );
  if (!token || !validateToken(token)) {
    writeJson(res, 401, { error: "Unauthorized" });
    return;
  }
  const username = getSessionUsername(token);
  if (!username) {
    writeJson(res, 403, { error: "Forbidden" });
    return;
  }

  const body = await readJsonRequest<{ sessionId?: unknown; response?: unknown }>(req, res);
  if (!body) return;

  if (typeof body.sessionId !== "string" || !body.response) {
    writeJson(res, 400, { error: "sessionId and response required" });
    return;
  }

  const ok = await verifyPasskeyRegistration(body.sessionId, body.response as never, username);
  if (!ok) {
    writeJson(res, 400, { error: "Passkey registration failed" });
    return;
  }

  writeJson(res, 200, { ok: true });
};

export const passkeyAuthenticationOptionsHandler = async (
  _req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> => {
  if (!isPasskeySupported() || !isPublicOriginConfigured()) {
    writeJson(res, 503, { error: "Passkeys not available" });
    return;
  }

  const { options, sessionId } = await generatePasskeyAuthenticationOptions();
  writeJson(res, 200, { options, sessionId });
};

export const passkeyAuthenticationVerifyHandler = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> => {
  if (!isPasskeySupported() || !isPublicOriginConfigured()) {
    writeJson(res, 503, { error: "Passkeys not available" });
    return;
  }

  const body = await readJsonRequest<{ sessionId?: unknown; response?: unknown }>(req, res);
  if (!body) return;

  if (typeof body.sessionId !== "string" || !body.response) {
    writeJson(res, 400, { error: "sessionId and response required" });
    return;
  }

  const username = await verifyPasskeyAuthentication(
    body.sessionId,
    body.response as never,
  );
  if (!username) {
    writeJson(res, 401, { error: "Passkey authentication failed" });
    return;
  }

  const token = issueToken(username, clientIpFromRequest(req));
  writeJson(res, 200, { token });
};

export const authLogoutHandler = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
) => {
  const body = await readJsonRequest<{ token?: unknown }>(req, res);
  if (!body) return;

  // This endpoint is unauthenticated, so it ends sessions only. A share link
  // is revoked by its owner (revokeShareLink); letting any holder "log out"
  // a share token would kill the link for every other viewer.
  if (typeof body.token === "string" && !isShareToken(body.token)) {
    await revokeToken(body.token);
  }

  writeJson(res, 200, { ok: true });
};
