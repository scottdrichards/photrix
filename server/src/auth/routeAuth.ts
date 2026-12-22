import type http from "node:http";
import {
  extractToken,
  getSessionUsername,
  getTokenOwner,
  isAuthEnabled,
  isShareToken,
  validateToken,
} from "./authService.ts";

/**
 * Who may call a route that acts for a signed-in account.
 *
 * - `"session"`: an interactive login session only. Account management and
 *   adding a passkey; an API key or share link may not.
 * - `"owner"`: a login session or an API key, acting for the account that owns
 *   it. Minting share links; a share link may not mint another.
 */
export type RouteAuth = "session" | "owner";

export type RouteCaller = { username: string; token: string };

type Refusal = { status: 401 | 403 | 404; error: string };

/** The signed-in caller of a route with `auth` set, or the response that refuses them. */
export const resolveRouteCaller = (
  req: http.IncomingMessage,
  auth: RouteAuth,
): RouteCaller | Refusal => {
  const token = extractToken(
    req.headers["authorization"],
    new URL(req.url ?? "/", "http://localhost").searchParams.get("token"),
  );
  const valid = token !== null && validateToken(token);
  const username = !valid
    ? null
    : auth === "session"
      ? getSessionUsername(token)
      : isShareToken(token)
        ? null
        : getTokenOwner(token);
  if (token && username) return { username, token };

  // With sign-in off there is no account to act for, and a 401 would be a lie:
  // the client treats any 401 as "signed out" and swaps the whole app for the
  // login screen.
  if (!isAuthEnabled()) {
    return { status: 404, error: "Accounts are not enabled on this server" };
  }
  return valid
    ? { status: 403, error: "Forbidden" }
    : { status: 401, error: "Unauthorized" };
};
