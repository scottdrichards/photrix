import type http from "node:http";
import {
  SEARCH_SOURCES,
  type ShareScope,
} from "@photrix/filter-contract";
import {
  issueSelectionLink,
  isShareToken,
  issueShareToken,
  issueToken,
  recordShareLink,
  revokeToken,
  validateCredentials,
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
import { MAX_SHARE_VIEW_LENGTH, normalizeShareView } from "../shareScope/shareView.ts";
import { clientIpFromRequest } from "../common/clientIp.ts";
import {
  LoginThrottledError,
  throttleLogin,
  throttlePasskeyLogin,
} from "../auth/loginThrottle.ts";
import type { IndexDatabase } from "../indexDatabase/indexDatabase.ts";
import { FilterCompileError, filterToSQL } from "../indexDatabase/filterToSQL.ts";
import { generateShareDescription } from "../shareDescription/generateShareDescription.ts";
import { selectionLabel } from "../shareDescription/selectionLabel.ts";
import { writeJson } from "../common/writeJson.ts";
import { readJsonRequest, readTextBody } from "../common/readBody.ts";
import { readValidatedJson } from "../common/readValidatedJson.ts";
import { z } from "zod";

// Caps on what a caller may send. Each is far above any real value; they keep
// one request from handing a password hash, a description model or a query
// planner something unbounded.
const MAX_USERNAME_LENGTH = 200;
const MAX_PASSWORD_LENGTH = 1024;
const MAX_SEMANTIC_QUERY_LENGTH = 1000;
const MAX_LABEL_LENGTH = 200;
const MAX_PATH_LENGTH = 4096;
/** Small bodies only: a sign-in, a passkey response or a logout. */
const SMALL_BODY_BYTES = 64 * 1024;

const LOGIN = "username and password required";
const loginBody = z.object(
  {
    username: z.string({ error: LOGIN }).max(MAX_USERNAME_LENGTH),
    password: z.string({ error: LOGIN }).max(MAX_PASSWORD_LENGTH),
  },
  { error: LOGIN },
);

export const authLoginHandler = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
) => {
  const body = await readValidatedJson(req, res, loginBody, {
    withPath: false,
    maxBytes: SMALL_BODY_BYTES,
  });
  if (!body) return;

  const { username, password } = body;
  const clientIp = clientIpFromRequest(req);
  let token: string | null;
  try {
    token = await throttleLogin(clientIp, username, () =>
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

const VIEW = "view must be a path in the app";
const FILTER_REQUIRED = "filter is required when issuing a share token";
/** Only the fields a share uses; anything else the client sends is dropped. */
const shareTokenBody = z.object(
  {
    // A share token without a filter would be indistinguishable from full
    // access; require a non-null filter so the share is always scoped.
    filter: z.custom<NonNullable<unknown>>((filter) => filter != null, FILTER_REQUIRED),
    semanticQuery: z
      .string({ error: "semanticQuery must be text" })
      .max(MAX_SEMANTIC_QUERY_LENGTH, `semanticQuery is longer than ${MAX_SEMANTIC_QUERY_LENGTH} characters`)
      .optional(),
    // Checked against the known sources below, with its own message.
    searchSources: z.unknown().optional(),
    wholeLibrary: z.unknown().optional(),
    expandToFolder: z.unknown().optional(),
    view: z
      .string({ error: VIEW })
      .max(MAX_SHARE_VIEW_LENGTH, VIEW)
      .refine((view) => normalizeShareView(view) !== null, VIEW)
      .optional(),
    label: z
      .string({ error: "label must be text" })
      .max(MAX_LABEL_LENGTH, `label is longer than ${MAX_LABEL_LENGTH} characters`)
      .optional(),
  },
  { error: FILTER_REQUIRED },
);

// Issues a share token tied to a specific filter.
// `owner` is the account the link is recorded under, so it can be listed,
// expired and revoked; the route's `auth: "owner"` resolves it, and a share link
// may not mint another. The stored filter is enforced server-side on every
// request that uses the returned token.
export const authShareTokenHandler = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  database: IndexDatabase,
  owner: string,
): Promise<void> => {
  const parsedUrl = new URL(req.url ?? "/", "http://localhost");
  const body = await readValidatedJson(req, res, shareTokenBody, { withPath: false });
  if (!body) return;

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

  const view = body.view === undefined ? null : normalizeShareView(body.view);
  const scope: ShareScope<unknown> = {
    filter: body.filter,
    // The search box ignores "whole folders", so a shared search does too.
    ...(semanticQuery
      ? { semanticQuery, searchResults: true }
      : body.expandToFolder === true && !wholeLibrary
        ? { expandToFolder: true }
        : {}),
    ...(view ? { view } : {}),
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
  const label =
    body.label?.trim()
      ? body.label.trim()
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

const SEARCH = `search must be text of at most ${MAX_SEMANTIC_QUERY_LENGTH} characters`;
const PATHS = "paths must be a non-empty list of file paths";
const selectionBody = z.object(
  {
    // The cap on the raw list is loose (duplicates are allowed); the real one is
    // MAX_SELECTION_LINK_FILES, after duplicates are dropped.
    paths: z
      .array(
        z
          .string({ error: PATHS })
          .max(MAX_PATH_LENGTH, `A path is longer than ${MAX_PATH_LENGTH} characters`)
          .refine((path) => path.trim().length > 0, PATHS),
        { error: PATHS },
      )
      .min(1, PATHS)
      .max(MAX_SELECTION_LINK_FILES * 4, PATHS),
    /** The search the files were picked from, for the link's title. */
    search: z
      .string({ error: SEARCH })
      .max(MAX_SEMANTIC_QUERY_LENGTH, SEARCH)
      .optional(),
  },
  { error: PATHS },
);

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
  owner: string,
): Promise<void> => {
  const body = await readValidatedJson(req, res, selectionBody, { withPath: false });
  if (!body) return;
  const requested = [...new Set(body.paths)];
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
  const label = selectionLabel(items, body.search);
  const linkToken = await issueSelectionLink(owner, stored, label);
  writeJson(res, 200, { token: linkToken, label, count: stored.length });
};

// --- Passkey endpoints ---

const PASSKEY = "sessionId and response required";
/** The WebAuthn response is checked by the passkey library; here it only has to be an object. */
const passkeyVerifyBody = z.object(
  {
    sessionId: z.string({ error: PASSKEY }).min(1).max(200),
    response: z.looseObject({}, { error: PASSKEY }),
  },
  { error: PASSKEY },
);

// The passkey is always for the signed-in account, `username`. The route's
// `auth: "session"` resolves it: a share link or API key may not add a
// sign-in method.
export const passkeyRegistrationOptionsHandler = async (
  res: http.ServerResponse,
  username: string,
): Promise<void> => {
  if (!isPasskeySupported() || !isPublicOriginConfigured()) {
    writeJson(res, 503, { error: "Passkeys not available" });
    return;
  }

  const { options, sessionId } = await generatePasskeyRegistrationOptions(username);
  writeJson(res, 200, { options, sessionId });
};

export const passkeyRegistrationVerifyHandler = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  username: string,
): Promise<void> => {
  if (!isPasskeySupported() || !isPublicOriginConfigured()) {
    writeJson(res, 503, { error: "Passkeys not available" });
    return;
  }

  const body = await readValidatedJson(req, res, passkeyVerifyBody, {
    withPath: false,
    maxBytes: SMALL_BODY_BYTES,
  });
  if (!body) return;

  const ok = await verifyPasskeyRegistration(body.sessionId, body.response as never, username);
  if (!ok) {
    writeJson(res, 400, { error: "Passkey registration failed" });
    return;
  }

  writeJson(res, 200, { ok: true });
};

/**
 * A sign-in made for someone else, the MCP server's OAuth page: an opaque tag
 * that ties the challenge to one authorization request (see passkeyService).
 */
const passkeyBinding = z
  .string()
  .regex(/^[A-Za-z0-9_-]{16,128}$/, "binding must be 16-128 base64url characters")
  .optional();
const passkeyOptionsBody = z.object({ binding: passkeyBinding }, { error: "Send a JSON object" });
const passkeyAuthenticationBody = passkeyVerifyBody.extend({ binding: passkeyBinding });

export const passkeyAuthenticationOptionsHandler = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> => {
  if (!isPasskeySupported() || !isPublicOriginConfigured()) {
    writeJson(res, 503, { error: "Passkeys not available" });
    return;
  }

  // The app's own sign-in posts no body; the OAuth page's posts a binding.
  let raw: unknown = {};
  try {
    const text = await readTextBody(req, SMALL_BODY_BYTES);
    if (text.trim()) raw = JSON.parse(text);
  } catch {
    writeJson(res, 400, { error: "Send a JSON object" });
    return;
  }
  const body = passkeyOptionsBody.safeParse(raw);
  if (!body.success) {
    writeJson(res, 400, { error: body.error.issues[0]?.message ?? "Invalid request body" });
    return;
  }

  const { options, sessionId } = await generatePasskeyAuthenticationOptions(
    body.data.binding !== undefined ? { binding: body.data.binding } : {},
  );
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

  const body = await readValidatedJson(req, res, passkeyAuthenticationBody, {
    withPath: false,
    maxBytes: SMALL_BODY_BYTES,
  });
  if (!body) return;

  const clientIp = clientIpFromRequest(req);
  let username: string | null;
  try {
    username = await throttlePasskeyLogin(clientIp, () =>
      verifyPasskeyAuthentication(
        body.sessionId,
        body.response as never,
        body.binding !== undefined ? { binding: body.binding } : {},
      ),
    );
  } catch (error) {
    if (error instanceof LoginThrottledError) {
      res.setHeader("Retry-After", String(error.retryAfterSeconds));
      writeJson(res, 429, { error: "Too many login attempts, try again later" });
      return;
    }
    throw error;
  }
  if (!username) {
    writeJson(res, 401, { error: "Passkey authentication failed" });
    return;
  }

  const token = issueToken(username, clientIp);
  writeJson(res, 200, { token });
};

export const authLogoutHandler = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
) => {
  const body = await readJsonRequest<{ token?: unknown }>(req, res, {
    maxBytes: SMALL_BODY_BYTES,
  });
  if (!body) return;

  // This endpoint is unauthenticated, so it ends sessions only. A share link
  // is revoked by its owner (revokeShareLink); letting any holder "log out"
  // a share token would kill the link for every other viewer.
  if (typeof body.token === "string" && !isShareToken(body.token)) {
    await revokeToken(body.token);
  }

  writeJson(res, 200, { ok: true });
};
