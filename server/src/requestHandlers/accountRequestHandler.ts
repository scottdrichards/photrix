import type http from "node:http";
import type { RouteCaller } from "../auth/routeAuth.ts";
import {
  issueApiToken,
  listApiTokens,
  listSessions,
  listShareLinks,
  revokeAllShareLinksForUser,
  revokeApiToken,
  revokeOtherSessions,
  revokeSessionsForUser,
  revokeSessionById,
  revokeShareLink,
  tokenId,
} from "../auth/authService.ts";
import {
  deletePasskey,
  isPasskeySupported,
  isPublicOriginConfigured,
  listPasskeys,
} from "../auth/passkeyService.ts";
import { classifyIp, compareSessionsForList } from "../auth/ipLocation.ts";
import { roughPlacesFor } from "../auth/ipGeolocation.ts";
import { writeJson } from "../common/writeJson.ts";
import { readValidatedJson } from "../common/readValidatedJson.ts";
import { z } from "zod";

type RouteContext = {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  username: string;
  /** The caller's own session token, so "the current session" can be told apart. */
  token: string;
};

// Ids and tokens here are opaque strings the server handed out; the caps are
// far above their real length. An empty body counts as `{}`, so a missing
// field gets the field's own message.
const MAX_ID_LENGTH = 512;
const MAX_KEY_NAME_LENGTH = 100;

/** `{ [field]: string }`, answering "<field> required" for anything else. */
const requiredString = <Field extends string>(field: Field) => {
  const error = `${field} required`;
  return z.object(
    { [field]: z.string({ error }).max(MAX_ID_LENGTH, error) } as Record<
      Field,
      z.ZodString
    >,
    { error },
  );
};
const idBody = requiredString("id");
const credentialIdBody = requiredString("credentialId");
const tokenBody = requiredString("token");
const NEW_KEY = `name must be text of at most ${MAX_KEY_NAME_LENGTH} characters`;
const newKeyBody = z.object(
  { name: z.string({ error: NEW_KEY }).max(MAX_KEY_NAME_LENGTH, NEW_KEY).optional() },
  { error: NEW_KEY },
);

const readBody = <Schema extends z.ZodType>({ req, res }: RouteContext, schema: Schema) =>
  readValidatedJson(req, res, schema, { withPath: false, ifEmpty: {} });

/** Every route, keyed by `METHOD /path`. */
const routes: Record<string, (ctx: RouteContext) => void | Promise<void>> = {
  // Whoami.
  "GET /api/account": ({ res, username }) => {
    writeJson(res, 200, {
      username,
      // Passkeys only make sense once the server is configured with a real
      // public origin (see isPublicOriginConfigured) — on a bare LAN/localhost
      // deployment there is no meaningful WebAuthn relying party, so the
      // client keeps the section hidden rather than show dead controls.
      passkeysAvailable: isPasskeySupported() && isPublicOriginConfigured(),
    });
  },

  // --- MCP keys (personal API tokens) ---
  "GET /api/account/mcp-keys": async ({ res, username }) => {
    const keys = await listApiTokens(username);
    writeJson(res, 200, {
      keys: keys.map((k) => ({
        id: k.id,
        name: k.name,
        createdAt: k.createdAt,
        lastUsedAt: k.lastUsedAt,
      })),
    });
  },

  "POST /api/account/mcp-keys": async (ctx) => {
    const body = await readBody(ctx, newKeyBody);
    if (!body) return;
    const name = body.name?.trim() || "MCP key";
    const { token: newToken, createdAt } = issueApiToken(ctx.username, name);
    // The raw token is returned exactly once, at creation.
    writeJson(ctx.res, 200, { token: newToken, id: tokenId(newToken), name, createdAt });
  },

  "POST /api/account/mcp-keys/revoke": async (ctx) => {
    const body = await readBody(ctx, idBody);
    if (!body) return;
    const ok = await revokeApiToken(ctx.username, body.id);
    writeJson(ctx.res, ok ? 200 : 404, ok ? { ok: true } : { error: "Key not found" });
  },

  // --- Passkeys ---
  "GET /api/account/passkeys": async ({ res, username }) => {
    writeJson(res, 200, { passkeys: await listPasskeys(username) });
  },

  "POST /api/account/passkeys/remove": async (ctx) => {
    const body = await readBody(ctx, credentialIdBody);
    if (!body) return;
    const ok = await deletePasskey(ctx.username, body.credentialId);
    writeJson(
      ctx.res,
      ok ? 200 : 404,
      ok ? { ok: true } : { error: "Passkey not found" },
    );
  },

  // --- Share links ---
  "GET /api/account/share-links": async ({ res, username }) => {
    writeJson(res, 200, { links: await listShareLinks(username) });
  },

  "POST /api/account/share-links/revoke": async (ctx) => {
    const body = await readBody(ctx, tokenBody);
    if (!body) return;
    const ok = await revokeShareLink(ctx.username, body.token);
    writeJson(ctx.res, ok ? 200 : 404, ok ? { ok: true } : { error: "Link not found" });
  },

  "POST /api/account/share-links/revoke-all": async ({ res, username }) => {
    const count = await revokeAllShareLinksForUser(username);
    writeJson(res, 200, { ok: true, count });
  },

  // --- Sessions ---
  "GET /api/account/sessions": async ({ res, username, token }) => {
    const currentId = tokenId(token);
    const sessions = listSessions(username).map((s) => ({
      session: s,
      ...classifyIp(s.ip),
    }));
    // Rough place names for internet sessions only (feedback #152). Best effort:
    // waits a moment at most, and a failed lookup just leaves the place out.
    const places = await roughPlacesFor(
      sessions.flatMap(({ ip, label }) => (ip && label === "Internet" ? [ip] : [])),
    );
    writeJson(res, 200, {
      sessions: sessions
        .map(({ session: s, ip, label }) => ({
          id: s.id,
          createdAt: s.createdAt,
          lastSeenAt: s.lastSeenAt,
          current: s.id === currentId,
          ip,
          location: label,
          place: (ip && places.get(ip)) ?? null,
        }))
        .sort(compareSessionsForList),
    });
  },

  "POST /api/account/sessions/revoke": async (ctx) => {
    const body = await readBody(ctx, idBody);
    if (!body) return;
    const ok = await revokeSessionById(ctx.username, body.id);
    writeJson(
      ctx.res,
      ok ? 200 : 404,
      ok ? { ok: true } : { error: "Session not found" },
    );
  },

  "POST /api/account/sessions/revoke-all": async ({ res, username }) => {
    await revokeSessionsForUser(username);
    writeJson(res, 200, { ok: true });
  },

  // Cleans up every other session (old devices, cleared-storage re-logins,
  // etc.) while keeping the caller signed in — the non-destructive alternative
  // to "sign out everywhere".
  "POST /api/account/sessions/revoke-others": async ({ res, username, token }) => {
    await revokeOtherSessions(username, token);
    writeJson(res, 200, { ok: true });
  },
};

// Routes every /api/account/* request, for the interactive login session that
// the route's `auth: "session"` resolved.
export const accountRequestHandler = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  { username, token }: RouteCaller,
): Promise<void> => {
  const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
  const key = `${req.method ?? "GET"} ${pathname}`;
  const route = Object.hasOwn(routes, key) ? routes[key] : undefined;
  if (!route) {
    writeJson(res, 404, { error: "Not found" });
    return;
  }
  await route({ req, res, username, token });
};
