import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  scrypt,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import type { AsyncSqlite } from "../common/asyncSqlite.ts";
import { logFailure } from "../common/logFailure.ts";
import { getLogger } from "../observability/logger.ts";
import type { ShareScope } from "@photrix/filter-contract";
import { config } from "../config/config.ts";

type TokenData = {
  createdAt: number;
  username: string;
  ip: string | null;
  lastSeenAt: number;
};

type ApiTokenData = {
  createdAt: number;
  username: string;
  name: string;
};

const API_TOKEN_PREFIX = "photrix-mcp-v1";

const log = getLogger("auth");

// Persistence rules for this module. The in-memory maps answer every request;
// the database is what they are rebuilt from at startup. So:
// - a *new* credential is usable at once and persisted in the background; if
//   that write fails it only ends early (at the next restart), which is logged;
// - a *revocation* is persisted first and applied in memory only once that
//   write has succeeded, and a failure propagates to the caller. Otherwise a
//   revoked credential would come back to life at the next restart, silently.

const PASSWORD_SALT = "photrix-account-v1";
const PASSWORD_KEY_LENGTH = 32;

const hashPassword = (password: string): Buffer =>
  scryptSync(password, PASSWORD_SALT, PASSWORD_KEY_LENGTH);

// Login hashes an attacker-chosen password on every request, so it must not
// block the event loop: the sync form stalled every request ~50 ms per attempt.
const hashPasswordAsync = (password: string): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    scrypt(password, PASSWORD_SALT, PASSWORD_KEY_LENGTH, (error, key) =>
      error ? reject(error) : resolve(key),
    );
  });

// Password hashes by account, made once per configuration.
let accountHashes: { from: ReturnType<typeof config>["auth"]; map: Map<string, Buffer> } | null =
  null;

const getAccounts = (): Map<string, Buffer> => {
  const { auth } = config();
  if (accountHashes?.from === auth) return accountHashes.map;
  // PHOTRIX_ACCOUNTS, else single-account mode: AUTH_PASSWORD for "admin".
  const list = auth.accounts ?? (auth.password ? [{ username: "admin", password: auth.password }] : []);
  const map = new Map(list.map(({ username, password }) => [username.toLowerCase(), hashPassword(password)]));
  accountHashes = { from: auth, map };
  return map;
};

// Accounts are looked up case-insensitively, so every stored username (session,
// API key, share link, passkey) must use one canonical form or a login typed as
// "Admin" would create rows the "admin" account never sees. The canonical key is
// the lower-cased account name.
const canonicalUsername = (username: string): string => username.toLowerCase();

// Sessions expire after this many ms of inactivity. Configurable so a home
// server that restarts infrequently can pick a longer window without forking
// the code (PHOTRIX_SESSION_EXPIRY_DAYS).
export const sessionExpiryMs = (): number => config().auth.sessionExpiryDays * 24 * 60 * 60 * 1000;

// In-memory session store — seeded from DB on startup, kept in sync on writes.
// Keyed by storedKey(token), never the raw token: see storedKey.
const tokens = new Map<string, TokenData>();
// Long-lived personal API tokens ("MCP keys"), same seed-from-DB pattern and keys.
const apiTokens = new Map<string, ApiTokenData>();
const revokedShareTokens = new Set<string>();
const SHARE_TOKEN_PREFIX = "photrix-share-v1";
const SHARE_TOKEN_IV_BYTES = 12;
const SHARE_TOKEN_TAG_BYTES = 16;

// A selection link: a short random id whose files live in the database
// (share_link_selections), not in the URL. A filter link encrypts its whole
// scope into the token, so a link to N chosen files grew with N. The id is all
// the URL carries; the list is loaded into memory at startup and on minting, so
// checking a request costs no query. Revoking drops it from the map.
const SELECTION_TOKEN_PREFIX = "photrix-sel-v1";
type SelectionLink = { paths: string[]; label: string };
const selectionLinks = new Map<string, SelectionLink>();

let db: AsyncSqlite | null = null;

const USERNAME_TABLES = [
  "auth_sessions",
  "api_tokens",
  "share_links",
  "webauthn_credentials",
] as const;

// Earlier versions stored the username as typed at login. Rewrite those rows to
// the canonical key so sessions, keys and links that were hidden from their
// owner become visible and revocable. Idempotent: a no-op once everything is
// canonical.
const normalizeStoredUsernames = async (database: AsyncSqlite): Promise<void> => {
  for (const table of USERNAME_TABLES) {
    const rows = await database.all<{ username: string | null }>(
      `SELECT DISTINCT username FROM ${table}`,
    );
    for (const { username } of rows) {
      if (typeof username !== "string") continue;
      const canonical = canonicalUsername(username);
      if (canonical === username) continue;
      await database.run(`UPDATE ${table} SET username = ? WHERE username = ?`, [
        canonical,
        username,
      ]);
    }
  }
};

// Earlier versions stored raw tokens. Replace each with its digest; rows that
// are already digests are left alone, so this is a no-op after the first run.
const hashStoredTokens = async (database: AsyncSqlite): Promise<void> => {
  for (const table of ["auth_sessions", "api_tokens"] as const) {
    const rows = await database.all<{ token: string }>(
      `SELECT token FROM ${table} WHERE token NOT LIKE '${STORED_PREFIX}%'`,
    );
    for (const { token } of rows) {
      await database.run(`UPDATE ${table} SET token = ? WHERE token = ?`, [
        storedKey(token),
        token,
      ]);
    }
  }
};

export const initAuthService = async (database: AsyncSqlite): Promise<void> => {
  // Fail at startup, not on the first share link, and hash the account
  // passwords now rather than on the first login.
  if (isAuthEnabled()) getShareTokenKey();
  getAccounts();
  db = database;
  await normalizeStoredUsernames(database);
  await hashStoredTokens(database);
  const cutoff = Date.now() - sessionExpiryMs();
  // Hard-delete expired sessions so the DB doesn't grow unboundedly.
  await db.run("DELETE FROM auth_sessions WHERE lastSeenAt < ?", [cutoff]);

  const rows = await db.all<{
    token: string;
    username: string;
    createdAt: number;
    ip: string | null;
    lastSeenAt: number | null;
  }>("SELECT token, username, createdAt, ip, lastSeenAt FROM auth_sessions");
  for (const row of rows) {
    tokens.set(row.token, {
      createdAt: row.createdAt,
      username: row.username,
      ip: row.ip ?? null,
      lastSeenAt: row.lastSeenAt ?? row.createdAt,
    });
  }

  const apiRows = await db.all<{
    token: string;
    username: string;
    name: string;
    createdAt: number;
  }>("SELECT token, username, name, createdAt FROM api_tokens");
  for (const row of apiRows) {
    apiTokens.set(row.token, {
      createdAt: row.createdAt,
      username: row.username,
      name: row.name,
    });
  }

  // Restore share-link revocations so a revoked link stays dead across restarts.
  const revokedRows = await db.all<{ token: string }>(
    "SELECT token FROM share_links WHERE revokedAt IS NOT NULL",
  );
  for (const row of revokedRows) {
    revokedShareTokens.add(tokenDigest(row.token));
  }

  // Live selection links. A revoked one is never loaded, so it can't come back.
  const selectionRows = await db.all<{ token: string; paths: string; label: string | null }>(
    `SELECT s.token, s.paths, l.label FROM share_link_selections s
       JOIN share_links l ON l.token = s.token
      WHERE l.revokedAt IS NULL`,
  );
  selectionLinks.clear();
  for (const row of selectionRows) {
    const paths = parseSelectionPaths(row.paths);
    if (paths.length > 0) selectionLinks.set(row.token, { paths, label: row.label ?? "" });
  }
};

const parseSelectionPaths = (raw: string): string[] => {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === "string") : [];
  } catch {
    return [];
  }
};

// scrypt is deliberately slow (~50 ms) and synchronous, and every request
// carrying a share-shaped token decodes it at least once — so deriving the key
// per call blocked the event loop for real viewers and let anyone stall the
// server by sending made-up `photrix-share-v1.*` tokens. Derive once per secret.
let shareTokenKeyCache: { secret: string; key: Buffer } | null = null;

// Its own random secret, never the account password: every share link carries
// ciphertext under this key, so a password-derived key let anyone holding a
// link test password guesses offline.
const getShareTokenKey = (): Buffer => {
  const { shareTokenSecret: secret, minShareTokenSecretLength } = config().auth;
  if (!secret) {
    throw new Error(
      `PHOTRIX_SHARE_TOKEN_SECRET must be set to a random string of at least ${minShareTokenSecretLength} characters (e.g. \`openssl rand -base64 32\`)`,
    );
  }
  if (shareTokenKeyCache?.secret !== secret) {
    shareTokenKeyCache = { secret, key: scryptSync(secret, "photrix-share-token", 32) };
  }
  return shareTokenKeyCache.key;
};

const isStatelessShareToken = (token: string): boolean =>
  token.startsWith(`${SHARE_TOKEN_PREFIX}.`);

const tokenDigest = (token: string): string =>
  createHash("sha256").update(token).digest("hex");

// Sessions and API keys are stored as a digest, so a copy of the database (a
// backup, a NAS snapshot) holds nothing that signs in. The tokens are 256-bit
// random values, so a plain SHA-256 is enough. The prefix marks a row as
// already hashed, which is what lets the startup migration run every time.
const STORED_PREFIX = "sha256:";
const storedKey = (token: string): string => STORED_PREFIX + tokenDigest(token);

/** A short, stable public id for a session or API key: safe to list and to revoke by. */
export const tokenId = (token: string): string => tokenDigest(token).slice(0, 16);
const idOfStoredKey = (key: string): string =>
  key.slice(STORED_PREFIX.length, STORED_PREFIX.length + 16);

const decodeShareScopePayload = (token: string): ShareScope<unknown> | null => {
  if (!isStatelessShareToken(token) || revokedShareTokens.has(tokenDigest(token))) {
    return null;
  }

  // Only the exact token that was issued: everything that tracks a link goes by
  // its text, so one link must have one spelling.
  const parts = token.split(".").slice(1);
  const [iv, ciphertext, tag] = parts.map((part) => Buffer.from(part, "base64url"));
  if (
    parts.length !== 3 ||
    iv.length !== SHARE_TOKEN_IV_BYTES ||
    tag.length !== SHARE_TOKEN_TAG_BYTES ||
    [iv, ciphertext, tag].some((bytes, i) => bytes.toString("base64url") !== parts[i])
  ) {
    return null;
  }

  try {
    const decipher = createDecipheriv("aes-256-gcm", getShareTokenKey(), iv);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString("utf-8");
    const parsed = JSON.parse(plaintext) as { shareScope?: ShareScope<unknown> };
    return parsed.shareScope ?? null;
  } catch {
    return null;
  }
};

export const isAuthEnabled = () => config().auth.enabled;

export const issueToken = (username = "_test_", ip: string | null = null): string => {
  username = canonicalUsername(username);
  const token = randomBytes(32).toString("hex");
  const createdAt = Date.now();
  const key = storedKey(token);
  tokens.set(key, { createdAt, username, ip, lastSeenAt: createdAt });
  db?.run(
    "INSERT INTO auth_sessions (token, username, createdAt, ip, lastSeenAt) VALUES (?, ?, ?, ?, ?)",
    [key, username, createdAt, ip, createdAt],
  ).catch(logFailure(log, "Could not persist a new session; it will end at the next restart"));
  return token;
};

export const issueShareToken = (shareScope: ShareScope<unknown>): string => {
  const iv = randomBytes(SHARE_TOKEN_IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", getShareTokenKey(), iv);
  const payload = Buffer.from(JSON.stringify({ shareScope }), "utf-8");
  const ciphertext = Buffer.concat([cipher.update(payload), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    SHARE_TOKEN_PREFIX,
    iv.toString("base64url"),
    ciphertext.toString("base64url"),
    tag.toString("base64url"),
  ].join(".");
};

const isSelectionToken = (token: string): boolean =>
  token.startsWith(`${SELECTION_TOKEN_PREFIX}.`);

/**
 * Mints a selection link: a fixed list of files, stored server-side under a
 * short random id. Persisted before it is returned, because unlike a stateless
 * filter token the row *is* the link: a link whose row failed to write would
 * work until the next restart and then silently die.
 */
export const issueSelectionLink = async (
  username: string,
  paths: string[],
  label: string,
): Promise<string> => {
  const token = `${SELECTION_TOKEN_PREFIX}.${randomBytes(16).toString("base64url")}`;
  const owner = canonicalUsername(username);
  if (db) {
    await db.run("INSERT INTO share_link_selections (token, paths) VALUES (?, ?)", [
      token,
      JSON.stringify(paths),
    ]);
    await db.run(
      "INSERT INTO share_links (token, username, label, createdAt, revokedAt) VALUES (?, ?, ?, ?, NULL)",
      [token, owner, label, Date.now()],
    );
  }
  selectionLinks.set(token, { paths: [...paths], label });
  return token;
};

/**
 * What a share token may see, or null when it isn't a live share token.
 * A selection link resolves to exactly its stored files (`selection: true`);
 * a filter link decodes its encrypted scope.
 */
export const getShareScope = (token: string): ShareScope<unknown> | null => {
  if (isSelectionToken(token)) {
    if (revokedShareTokens.has(tokenDigest(token))) return null;
    const link = selectionLinks.get(token);
    if (!link) return null;
    return {
      filter: { relativePath: link.paths },
      selection: true,
      ...(link.label ? { description: link.label } : {}),
    };
  }
  return decodeShareScopePayload(token);
};

export const isShareToken = (token: string): boolean =>
  isStatelessShareToken(token) || isSelectionToken(token);

export type TokenKind = "session" | "api" | "share";

/** Which kind of credential a token is, or null when it isn't valid. A use of it, like validateToken. */
export const validTokenKind = (token: string): TokenKind | null => {
  if (!validateToken(token)) return null;
  if (isShareToken(token)) return "share";
  return tokens.has(storedKey(token)) ? "session" : "api";
};

const forgetRevokedShareToken = (token: string): void => {
  revokedShareTokens.add(tokenDigest(token));
  selectionLinks.delete(token);
};

export const validateCredentials = async (
  username: string,
  password: string,
  ip: string | null = null,
): Promise<string | null> => {
  const storedHash = getAccounts().get(username.toLowerCase());
  // Hash even for an unknown username: returning before the ~50 ms hash told
  // anyone timing the response which usernames exist.
  const inputHash = await hashPasswordAsync(password);
  if (!storedHash || !timingSafeEqual(storedHash, inputHash)) return null;
  return issueToken(canonicalUsername(username), ip);
};

// Throttle lastUsedAt writes so a chatty agent doesn't cause a DB write per call.
const API_TOKEN_TOUCH_INTERVAL_MS = 60_000;
const apiTokenLastTouched = new Map<string, number>();

const touchApiToken = (key: string): void => {
  const now = Date.now();
  const last = apiTokenLastTouched.get(key) ?? 0;
  if (now - last < API_TOKEN_TOUCH_INTERVAL_MS) return;
  apiTokenLastTouched.set(key, now);
  db?.runBookkeeping("UPDATE api_tokens SET lastUsedAt = ? WHERE token = ?", [now, key]).catch(
    logFailure(log, "Could not record API token use"),
  );
};

// Throttle lastSeenAt writes the same way API-token touches are throttled —
// this fires on every authenticated request, so a per-call DB write would be
// far too chatty.
const SESSION_TOUCH_INTERVAL_MS = 60_000;
const sessionLastTouched = new Map<string, number>();

const touchSession = (key: string): void => {
  const data = tokens.get(key);
  if (!data) return;
  const now = Date.now();
  const last = sessionLastTouched.get(key) ?? 0;
  if (now - last < SESSION_TOUCH_INTERVAL_MS) return;
  sessionLastTouched.set(key, now);
  data.lastSeenAt = now;
  db?.runBookkeeping("UPDATE auth_sessions SET lastSeenAt = ? WHERE token = ?", [now, key]).catch(
    logFailure(log, "Could not record session activity"),
  );
};

export const validateToken = (token: string): boolean => {
  const key = storedKey(token);
  const session = tokens.get(key);
  if (session) {
    if (Date.now() - session.lastSeenAt > sessionExpiryMs()) {
      // Expired — evict eagerly so the Map doesn't grow with dead entries. The
      // row needs no care: startup deletes expired rows before loading.
      tokens.delete(key);
      sessionLastTouched.delete(key);
      db?.run("DELETE FROM auth_sessions WHERE token = ?", [key]).catch(
        logFailure(log, "Could not delete an expired session"),
      );
      return false;
    }
    touchSession(key);
    return true;
  }
  if (apiTokens.has(key)) {
    touchApiToken(key);
    return true;
  }
  return getShareScope(token) !== null;
};

// Resolves the username for an *interactive* login session only — API tokens and
// share tokens deliberately do not resolve, so account-management endpoints
// require a real logged-in session.
export const getSessionUsername = (token: string): string | null =>
  tokens.get(storedKey(token))?.username ?? null;

/** Whether a login session still exists and hasn't expired. Unlike validateToken, doesn't extend it. */
export const isSessionActive = (token: string): boolean => {
  const session = tokens.get(storedKey(token));
  return session !== undefined && Date.now() - session.lastSeenAt <= sessionExpiryMs();
};

// Resolves the account that owns a session OR an API key. Share tokens carry no
// owner. Used where a credential acts for its owner (minting share links) but
// must not reach account management, which stays session-only.
export const getTokenOwner = (token: string): string | null => {
  const key = storedKey(token);
  return tokens.get(key)?.username ?? apiTokens.get(key)?.username ?? null;
};

// --- API tokens ("MCP keys") ---

type ApiTokenInfo = {
  id: string;
  name: string;
  createdAt: number;
  lastUsedAt: number | null;
};

export const issueApiToken = (
  username: string,
  name: string,
): { token: string; createdAt: number } => {
  const token = `${API_TOKEN_PREFIX}.${randomBytes(32).toString("hex")}`;
  const createdAt = Date.now();
  const key = storedKey(token);
  apiTokens.set(key, { createdAt, username, name });
  db?.run(
    "INSERT INTO api_tokens (token, username, name, createdAt, lastUsedAt) VALUES (?, ?, ?, ?, ?)",
    [key, username, name, createdAt, null],
  ).catch(logFailure(log, "Could not persist a new API token; it will stop working at the next restart"));
  return { token, createdAt };
};

export const listApiTokens = async (username: string): Promise<ApiTokenInfo[]> => {
  if (db) {
    const rows = await db.all<Omit<ApiTokenInfo, "id"> & { token: string }>(
      "SELECT token, name, createdAt, lastUsedAt FROM api_tokens WHERE username = ? ORDER BY createdAt DESC",
      [username],
    );
    return rows.map(({ token, ...rest }) => ({ id: idOfStoredKey(token), ...rest }));
  }
  return [...apiTokens.entries()]
    .filter(([, data]) => data.username === username)
    .map(([key, data]) => ({
      id: idOfStoredKey(key),
      name: data.name,
      createdAt: data.createdAt,
      lastUsedAt: null as number | null,
    }))
    .sort((a, b) => b.createdAt - a.createdAt);
};

/** Revokes one of the user's API keys by its id (see tokenId). */
export const revokeApiToken = async (username: string, id: string): Promise<boolean> => {
  const key = findStoredKey(apiTokens, username, id);
  if (!key) return false;
  await db?.run("DELETE FROM api_tokens WHERE token = ?", [key]);
  apiTokens.delete(key);
  apiTokenLastTouched.delete(key);
  return true;
};

const findStoredKey = (
  store: Map<string, { username: string }>,
  username: string,
  id: string,
): string | undefined =>
  [...store.entries()].find(
    ([key, data]) => data.username === username && idOfStoredKey(key) === id,
  )?.[0];

// --- Share-link tracking ---

type ShareLinkInfo = {
  token: string;
  label: string;
  createdAt: number;
  revokedAt: number | null;
};

export const recordShareLink = (username: string, token: string, label: string): void => {
  db?.run(
    "INSERT OR REPLACE INTO share_links (token, username, label, createdAt, revokedAt) VALUES (?, ?, ?, ?, NULL)",
    [token, username, label, Date.now()],
  ).catch(logFailure(log, "Could not record a new share link; it won't appear in the account panel"));
};

// Revoked links are excluded here (not just hidden client-side): once revoked
// there is nothing actionable left to show, so the row is dead to the owner.
// The DB row itself is kept (not hard-deleted) — revokedAt also feeds the
// in-memory revocation set on startup (see initAuthService) that permanently
// blocks a stateless share token from decoding again, so the row must survive.
export const listShareLinks = async (username: string): Promise<ShareLinkInfo[]> => {
  if (!db) return [];
  return db.all<ShareLinkInfo>(
    "SELECT token, label, createdAt, revokedAt FROM share_links WHERE username = ? AND revokedAt IS NULL ORDER BY createdAt DESC",
    [username],
  );
};

export const getShareLinkLabel = async (token: string): Promise<string | null> => {
  if (!db) return null;
  const row = await db.get<{ label: string }>(
    "SELECT label FROM share_links WHERE token = ? AND revokedAt IS NULL",
    [token],
  );
  return row?.label ?? null;
};

export const revokeShareLink = async (
  username: string,
  token: string,
): Promise<boolean> => {
  if (!db) {
    forgetRevokedShareToken(token);
    return true;
  }
  const rows = await db.all<{ token: string }>(
    "SELECT token FROM share_links WHERE token = ? AND username = ?",
    [token, username],
  );
  if (!rows[0]) return false;
  await db.run("UPDATE share_links SET revokedAt = ? WHERE token = ? AND username = ?", [
    Date.now(),
    token,
    username,
  ]);
  forgetRevokedShareToken(token);
  return true;
};

export const revokeAllShareLinksForUser = async (username: string): Promise<number> => {
  const now = Date.now();
  if (!db) return 0;
  const active = await db.all<{ token: string }>(
    "SELECT token FROM share_links WHERE username = ? AND revokedAt IS NULL",
    [username],
  );
  await db.run(
    "UPDATE share_links SET revokedAt = ? WHERE username = ? AND revokedAt IS NULL",
    [now, username],
  );
  for (const row of active) {
    forgetRevokedShareToken(row.token);
  }
  return active.length;
};

// --- Sessions ---

type SessionInfo = {
  id: string;
  createdAt: number;
  ip: string | null;
  lastSeenAt: number;
};

export const listSessions = (username: string): SessionInfo[] =>
  [...tokens.entries()]
    .filter(([, data]) => data.username === username)
    .map(([key, data]) => ({
      id: idOfStoredKey(key),
      createdAt: data.createdAt,
      ip: data.ip,
      lastSeenAt: data.lastSeenAt,
    }))
    .sort((a, b) => b.createdAt - a.createdAt);

export const revokeSessionsForUser = async (username: string): Promise<void> => {
  await db?.run("DELETE FROM auth_sessions WHERE username = ?", [username]);
  for (const [key, data] of tokens) {
    if (data.username === username) {
      tokens.delete(key);
      sessionLastTouched.delete(key);
    }
  }
};

/** Signs out one of the user's sessions by its id (see tokenId). */
export const revokeSessionById = async (username: string, id: string): Promise<boolean> => {
  const key = findStoredKey(tokens, username, id);
  if (!key) return false;
  await db?.run("DELETE FROM auth_sessions WHERE token = ?", [key]);
  tokens.delete(key);
  sessionLastTouched.delete(key);
  return true;
};

// Revokes every session for a user except the one making the request — lets a
// user with a pile of old logins (different devices, cleared browser storage,
// etc.) clean up in one action without also signing themselves out.
export const revokeOtherSessions = async (username: string, keepToken: string): Promise<void> => {
  const keepKey = storedKey(keepToken);
  await db?.run("DELETE FROM auth_sessions WHERE username = ? AND token != ?", [
    username,
    keepKey,
  ]);
  for (const [key, data] of tokens) {
    if (data.username === username && key !== keepKey) {
      tokens.delete(key);
      sessionLastTouched.delete(key);
    }
  }
};

export const revokeToken = async (token: string): Promise<void> => {
  const key = storedKey(token);
  await db?.run("DELETE FROM auth_sessions WHERE token = ?", [key]);
  tokens.delete(key);
  sessionLastTouched.delete(key);
  // Held in memory only: a share token revoked here is live again after a
  // restart. (Share links are revoked durably through revokeShareLink.)
  if (isShareToken(token)) {
    revokedShareTokens.add(tokenDigest(token));
  }
};

export const extractToken = (
  authHeader: string | string[] | undefined,
  queryToken: string | null,
): string | null => {
  if (queryToken) return queryToken;
  const header = Array.isArray(authHeader) ? authHeader[0] : authHeader;
  if (!header?.startsWith("Bearer ")) return null;
  return header.slice(7);
};
