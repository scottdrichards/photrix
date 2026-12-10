import webpush from "web-push";
import { isSessionActive } from "../auth/authService.ts";
import { logFailure } from "../common/logFailure.ts";
import { attempt } from "../common/result.ts";
import type { StandardHeight } from "../common/standardHeights.ts";
import { config } from "../config/config.ts";
import type { IndexDatabase } from "../indexDatabase/indexDatabase.ts";
import { getLogger } from "../observability/logger.ts";
import { isApplePushEndpoint } from "./isPushServiceEndpoint.ts";
import { localClock } from "./localClock.ts";
import { pickOnThisDayPhotos } from "./pickOnThisDayPhoto.ts";
import { PUSH_IMAGE_HEIGHTS, pushImageUrl } from "./pushImageUrl.ts";
import type { PushSubscriptionRow, PushSubscriptionStore } from "./pushSubscriptionStore.ts";
import { vapidKeys } from "./vapidKeys.ts";

const log = getLogger("onThisDay");

/** Sent at this local hour. */
export const SEND_HOUR = 9;
/** A server that was down at 9 catches up until noon, then skips the day. */
const LAST_HOUR = 12;
const CHECK_INTERVAL_MS = 60_000;
/** Photos tried before the day is skipped because none of them would render. */
const MAX_TRIES = 3;

// The connection was never made, so the message can't have arrived.
const NEVER_SENT = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH"]);

type Send = typeof webpush.sendNotification;
/**
 * Makes the small JPEG copy a push image link serves, as `/api/push/image`
 * will serve it, and throws when it can't. Run before sending, so a photo that
 * can't be shown is caught first and the phone's fetch is a cache hit.
 */
export type RenderPushImage = (relativePath: string, height: StandardHeight) => Promise<void>;

/**
 * Today's push payload: the link that opens a photo and signed links to its two
 * small copies, both already rendered. Null when there is no photo, none of the
 * first few would render, or notifications are off: a notification without the
 * picture is not worth sending.
 */
export const buildOnThisDayMessage = async (
  database: Parameters<typeof pickOnThisDayPhotos>[0],
  date: string,
  now: Date,
  render: RenderPushImage,
): Promise<string | null> => {
  const candidates = await pickOnThisDayPhotos(database, date);
  if (candidates.length === 0) {
    log.info({ date }, "No photo from this day in an earlier year; skipping today's notification");
    return null;
  }
  for (const photo of candidates.slice(0, MAX_TRIES)) {
    const image = pushImageUrl(photo, "image", now);
    const icon = pushImageUrl(photo, "icon", now);
    if (!image || !icon) return null;
    const rendered = await attempt(
      Promise.all([render(photo, PUSH_IMAGE_HEIGHTS.image), render(photo, PUSH_IMAGE_HEIGHTS.icon)]),
    );
    if (!rendered.ok) {
      log.warn({ err: rendered.error, date }, "The picked photo would not render; trying another");
      continue;
    }
    // The picture travels as a signed link, not in the payload, which push
    // services cap at about 4 KB.
    return JSON.stringify({ url: `/?${new URLSearchParams({ preview: photo })}`, image, icon });
  }
  log.warn({ date }, "No picked photo would render; skipping today's notification");
  return null;
};

export type PushOutcome = "sent" | "gone" | "retry" | "failed";

/** Sends `payload` to one device. Never throws; says what became of it. */
export const pushOnThisDay = async (
  { endpoint, p256dh, auth }: Pick<PushSubscriptionRow, "endpoint" | "p256dh" | "auth">,
  payload: string,
  send: Send = webpush.sendNotification.bind(webpush),
): Promise<{ outcome: PushOutcome; statusCode?: number }> => {
  const keys = vapidKeys();
  if (!keys) return { outcome: "failed" };
  const sent = await attempt(
    send({ endpoint, keys: { p256dh, auth } }, payload, {
      vapidDetails: { subject: config().push.vapidSubject, ...keys },
      // A phone that is off gets it when it wakes, until the evening.
      TTL: 12 * 60 * 60,
      topic: "on-this-day",
      timeout: 30_000,
    }),
  );
  if (sent.ok) return { outcome: "sent", statusCode: sent.value.statusCode };
  const { statusCode, code } = sent.error as Error & { statusCode?: number; code?: string };
  if (statusCode === 404 || statusCode === 410) return { outcome: "gone", statusCode };
  const willRetry =
    statusCode === undefined ? NEVER_SENT.has(code ?? "") : statusCode === 429 || statusCode >= 500;
  // Not the error itself: it carries the endpoint, which identifies a device.
  log.warn(
    { service: new URL(endpoint).hostname, statusCode, code, willRetry },
    "Could not send an on-this-day notification",
  );
  return { outcome: willRetry ? "retry" : "failed", statusCode };
};

/** Sends today's photo to every device still owed one. */
export const sendOnThisDay = async (
  database: Parameters<typeof pickOnThisDayPhotos>[0],
  store: PushSubscriptionStore,
  now: Date,
  render: RenderPushImage,
  send: Send = webpush.sendNotification.bind(webpush),
): Promise<void> => {
  const { date, hour } = localClock(now, config().push.timeZone);
  if (!vapidKeys() || hour < SEND_HOUR || hour >= LAST_HOUR) return;

  const due = [];
  for (const row of await store.due(date)) {
    if (!isSessionActive(row.sessionToken)) {
      await store.remove(row.endpoint);
    } else if (isApplePushEndpoint(row.endpoint)) {
      // Safari shows only the app icon, never the photo, so it gets nothing.
      // Claimed so the skip is logged once a day, not every minute until noon.
      if (await store.claim(row.endpoint, date)) {
        log.info(
          { service: new URL(row.endpoint).hostname, date },
          "Skipping an on-this-day notification: Safari can't show its photo",
        );
      }
    } else {
      due.push(row);
    }
  }
  if (due.length === 0) return;

  // Every account sees the whole library, so one pick suits every device.
  const payload = await buildOnThisDayMessage(database, date, now, render);
  if (!payload) {
    // Nothing worth sending today: close the day so it isn't retried every minute.
    for (const { endpoint } of due) await store.claim(endpoint, date);
    return;
  }

  await Promise.all(
    due.map(async (row) => {
      // Claimed first: a crash mid-send loses a notification rather than repeating it.
      if (!(await store.claim(row.endpoint, date))) return;
      const { outcome } = await pushOnThisDay(row, payload, send);
      if (outcome === "gone") await store.remove(row.endpoint);
      else if (outcome === "retry") await store.unclaim(row.endpoint);
    }),
  );
};

/** Checks every minute whether today's notifications are due. Returns a stop function. */
export const startOnThisDay = (
  database: IndexDatabase,
  store: PushSubscriptionStore,
  render: RenderPushImage,
): (() => void) => {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void sendOnThisDay(database, store, new Date(), render)
      .catch(logFailure(log, "On-this-day notifications failed; retrying in a minute"))
      .finally(() => (running = false));
  }, CHECK_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
};
