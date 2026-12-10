import webpush from "web-push";
import { isSessionActive } from "../auth/authService.ts";
import { logFailure } from "../common/logFailure.ts";
import { attempt } from "../common/result.ts";
import { config } from "../config/config.ts";
import type { IndexDatabase } from "../indexDatabase/indexDatabase.ts";
import { getLogger } from "../observability/logger.ts";
import { localClock } from "./localClock.ts";
import { pickOnThisDayPhoto } from "./pickOnThisDayPhoto.ts";
import { pushImageUrl } from "./pushImageUrl.ts";
import type { PushSubscriptionStore } from "./pushSubscriptionStore.ts";
import { vapidKeys } from "./vapidKeys.ts";

const log = getLogger("onThisDay");

/** Sent at this local hour. */
export const SEND_HOUR = 9;
/** A server that was down at 9 catches up until noon, then skips the day. */
const LAST_HOUR = 12;
const CHECK_INTERVAL_MS = 60_000;

// The connection was never made, so the message can't have arrived.
const NEVER_SENT = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH"]);

/** Sends today's photo to every device still owed one. */
export const sendOnThisDay = async (
  database: Parameters<typeof pickOnThisDayPhoto>[0],
  store: PushSubscriptionStore,
  now: Date,
  send: typeof webpush.sendNotification = webpush.sendNotification.bind(webpush),
): Promise<void> => {
  const keys = vapidKeys();
  const { timeZone, vapidSubject } = config().push;
  const { date, hour } = localClock(now, timeZone);
  if (!keys || hour < SEND_HOUR || hour >= LAST_HOUR) return;

  const due = [];
  for (const row of await store.due(date)) {
    if (isSessionActive(row.sessionToken)) due.push(row);
    else await store.remove(row.endpoint);
  }
  if (due.length === 0) return;
  // Every account sees the whole library, so one pick suits every device.
  const path = await pickOnThisDayPhoto(database, date);
  // The picture travels as a signed link, not in the payload, which push
  // services cap at about 4 KB.
  const payload =
    path &&
    JSON.stringify({
      url: `/?${new URLSearchParams({ preview: path })}`,
      image: pushImageUrl(path, "image", now),
      icon: pushImageUrl(path, "icon", now),
    });

  await Promise.all(
    due.map(async ({ endpoint, p256dh, auth }) => {
      // Claimed first: a crash mid-send loses a notification rather than repeating it.
      if (!(await store.claim(endpoint, date)) || !payload) return;
      const sent = await attempt(
        send({ endpoint, keys: { p256dh, auth } }, payload, {
          vapidDetails: { subject: vapidSubject, ...keys },
          // A phone that is off gets it when it wakes, until the evening.
          TTL: 12 * 60 * 60,
          topic: "on-this-day",
          timeout: 30_000,
        }),
      );
      if (sent.ok) return;
      const { statusCode, code } = sent.error as Error & { statusCode?: number; code?: string };
      if (statusCode === 404 || statusCode === 410) return store.remove(endpoint);
      const willRetry =
        statusCode === undefined ? NEVER_SENT.has(code ?? "") : statusCode === 429 || statusCode >= 500;
      if (willRetry) await store.unclaim(endpoint);
      // Not the error itself: it carries the endpoint, which identifies a device.
      log.warn(
        { service: new URL(endpoint).hostname, statusCode, code, willRetry },
        "Could not send an on-this-day notification",
      );
    }),
  );
};

/** Checks every minute whether today's notifications are due. Returns a stop function. */
export const startOnThisDay = (
  database: IndexDatabase,
  store: PushSubscriptionStore,
): (() => void) => {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void sendOnThisDay(database, store, new Date())
      .catch(logFailure(log, "On-this-day notifications failed; retrying in a minute"))
      .finally(() => (running = false));
  }, CHECK_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
};
