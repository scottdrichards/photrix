import type http from "node:http";
import { extractToken, getSessionUsername } from "../auth/authService.ts";
import { readJsonRequest } from "../common/readBody.ts";
import { writeJson } from "../common/writeJson.ts";
import { config } from "../config/config.ts";
import { isPushServiceEndpoint } from "../onThisDay/isPushServiceEndpoint.ts";
import { localClock } from "../onThisDay/localClock.ts";
import type { PushSubscriptionStore } from "../onThisDay/pushSubscriptionStore.ts";
import { SEND_HOUR } from "../onThisDay/startOnThisDay.ts";
import { vapidKeys } from "../onThisDay/vapidKeys.ts";

type SubscriptionBody = { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };

const isKey = (value: unknown, bytes: number): value is string =>
  typeof value === "string" && Buffer.from(value, "base64url").length === bytes;

/**
 * The daily "on this day" notification (`/api/push…`).
 *
 * - `GET /api/push`: `{ publicKey }`, null when notifications are off
 * - `POST /api/push/subscribe`: a browser `PushSubscription` as JSON
 * - `POST /api/push/unsubscribe`: `{ endpoint }`
 *
 * Needs a login session, which the subscription is tied to: an API key has no
 * device, and a share link must not hear about the rest of the library.
 */
export const pushRequestHandler = async (
  req: http.IncomingMessage & Required<Pick<http.IncomingMessage, "url">>,
  res: http.ServerResponse,
  store: PushSubscriptionStore,
): Promise<void> => {
  const { pathname, searchParams } = new URL(req.url, "http://localhost");
  const token = extractToken(req.headers["authorization"], searchParams.get("token"));
  const sessionToken = token && getSessionUsername(token) ? token : null;
  const keys = vapidKeys();

  if (pathname === "/api/push" && req.method === "GET") {
    writeJson(res, 200, { publicKey: (sessionToken && keys?.publicKey) || null });
    return;
  }
  if (req.method !== "POST" || !/^\/api\/push\/(un)?subscribe$/.test(pathname)) {
    writeJson(res, 404, { error: "Not found" });
    return;
  }
  if (!sessionToken) {
    writeJson(res, 403, { error: "Sign in to manage notifications" });
    return;
  }

  // A browser PushSubscription is a few hundred bytes.
  const body = await readJsonRequest<SubscriptionBody>(req, res, {
    ifEmpty: {},
    maxBytes: 8 * 1024,
  });
  if (!body) return;
  const { endpoint, keys: { p256dh, auth } = {} } = body;
  if (typeof endpoint !== "string") {
    writeJson(res, 400, { error: "endpoint required" });
    return;
  }
  if (pathname === "/api/push/unsubscribe") {
    await store.remove(endpoint);
    writeJson(res, 200, { ok: true });
    return;
  }

  if (!keys) {
    writeJson(res, 404, { error: "Notifications are not enabled on this server" });
    return;
  }
  if (!isPushServiceEndpoint(endpoint) || !isKey(p256dh, 65) || !isKey(auth, 16)) {
    writeJson(res, 400, { error: "Not a push subscription from a supported browser" });
    return;
  }
  const { date, hour } = localClock(new Date(), config().push.timeZone);
  // Past today's send: start tomorrow, so switching off and on can't repeat it.
  await store.save({ endpoint, p256dh, auth, sessionToken }, hour >= SEND_HOUR ? date : null);
  writeJson(res, 200, { ok: true });
};
