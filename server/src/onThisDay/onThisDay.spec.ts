import { afterAll, beforeEach, describe, expect, it, jest } from "@jest/globals";
import type webpush from "web-push";
import { issueToken, revokeToken } from "../auth/authService.ts";
import { overrideConfig } from "../config/config.fixture.ts";
import type { IndexDatabase } from "../indexDatabase/indexDatabase.ts";
import { withTempDb } from "../indexDatabase/withTempDb.fixture.ts";
import { isPushServiceEndpoint } from "./isPushServiceEndpoint.ts";
import { localClock } from "./localClock.ts";
import { pickOnThisDayPhoto } from "./pickOnThisDayPhoto.ts";
import { PushSubscriptionStore } from "./pushSubscriptionStore.ts";
import { sendOnThisDay } from "./startOnThisDay.ts";
import { vapidKeys } from "./vapidKeys.ts";

const endpoint = "https://fcm.googleapis.com/fcm/send/device";
// 9:00 on 9 March 2026 in New York (daylight time: UTC-4).
const nineAm = new Date("2026-03-09T13:00:00Z");

const addPhoto = async (
  db: IndexDatabase,
  path: string,
  dateTaken: string,
  data: Record<string, unknown> = {},
) => {
  await db.addPaths([path]);
  await db.addOrUpdateFileData(path, {
    dateTaken: new Date(dateTaken),
    mimeType: "image/jpeg",
    exifProcessedAt: "2026-01-01T00:00:00.000Z",
    ...data,
  });
};

const mockSend = () =>
  jest.fn<typeof webpush.sendNotification>(async () => ({ statusCode: 201, body: "", headers: {} }));

beforeEach(() => {
  overrideConfig({
    PHOTRIX_VAPID_PRIVATE_KEY: Buffer.alloc(32, 7).toString("base64url"),
    PHOTRIX_TIME_ZONE: "America/New_York",
  });
});
afterAll(() => {
  overrideConfig({ PHOTRIX_VAPID_PRIVATE_KEY: undefined, PHOTRIX_TIME_ZONE: undefined });
});

describe("localClock", () => {
  it("reads the date and hour in the given zone, across midnight and daylight saving", () => {
    expect(localClock(new Date("2026-01-02T03:30:00Z"), "America/New_York")).toEqual({ date: "2026-01-01", hour: 22 });
    expect(localClock(new Date("2026-01-02T05:00:00Z"), "America/New_York")).toEqual({ date: "2026-01-02", hour: 0 });
    expect(localClock(nineAm, "America/New_York")).toEqual({ date: "2026-03-09", hour: 9 });
  });
});

describe("isPushServiceEndpoint", () => {
  it.each([
    endpoint,
    "https://web.push.apple.com/abc",
    "https://updates.push.services.mozilla.com/wpush/v2/abc",
    "https://wns2-by3p.notify.windows.com/w/?token=abc",
  ])("accepts %s", (url) => expect(isPushServiceEndpoint(url)).toBe(true));

  it.each([
    "http://fcm.googleapis.com/x",
    "https://fcm.googleapis.com:8443/x",
    "https://fcm.googleapis.com.evil.example/x",
    "https://evilpush.apple.com.example/x",
    "https://fcm.googleapis.com@127.0.0.1/x",
    "https://127.0.0.1/x",
    "nonsense",
  ])("refuses %s", (url) => expect(isPushServiceEndpoint(url)).toBe(false));
});

describe("pickOnThisDayPhoto", () => {
  it("picks the best-rated still from this day in an earlier year", () =>
    withTempDb(async (db) => {
      await addPhoto(db, "this-year.jpg", "2026-03-09T12:00:00Z", { rating: 5 });
      await addPhoto(db, "day-before.jpg", "2020-03-08T23:59:59Z", { rating: 5 });
      await addPhoto(db, "day-after.jpg", "2020-03-10T00:00:00Z", { rating: 5 });
      expect(await pickOnThisDayPhoto(db, "2026-03-09")).toBeNull();

      await addPhoto(db, "clip.mp4", "2020-03-09T12:00:00Z", { rating: 5, mimeType: "video/mp4" });
      await addPhoto(db, "screenshot.jpg", "2020-03-09T12:00:00Z", { rating: 5, isScreenCapture: true });
      await addPhoto(db, "plain.jpg", "2021-03-09T12:00:00Z");
      await addPhoto(db, "trip/best.jpg", "2019-03-09T23:59:59Z", { rating: 4 });
      expect(await pickOnThisDayPhoto(db, "2026-03-09")).toBe("/trip/best.jpg");
    }));

  it("leaves out what the owner hides by default", () =>
    withTempDb(async (db) => {
      await addPhoto(db, "hidden/a.jpg", "2020-03-09T12:00:00Z", { rating: 5 });
      expect(await pickOnThisDayPhoto(db, "2026-03-09")).toBe("/hidden/a.jpg");
      await db.setDefaultExclusionFilter({ folder: { folder: "hidden", recursive: true } });
      expect(await pickOnThisDayPhoto(db, "2026-03-09")).toBeNull();
    }));

  it("doesn't treat 1 March as 29 February in other years", () =>
    withTempDb(async (db) => {
      await addPhoto(db, "march.jpg", "2023-03-01T12:00:00Z");
      expect(await pickOnThisDayPhoto(db, "2028-02-29")).toBeNull();
      await addPhoto(db, "leap.jpg", "2024-02-29T12:00:00Z");
      expect(await pickOnThisDayPhoto(db, "2028-02-29")).toBe("/leap.jpg");
    }));
});

describe("sendOnThisDay", () => {
  const withDevice = (
    test: (ctx: { db: IndexDatabase; store: PushSubscriptionStore; sessionToken: string }) => Promise<void>,
  ) =>
    withTempDb(async (db, sqlite) => {
      await addPhoto(db, "trip/a & b.jpg", "2020-03-09T12:00:00Z");
      const store = new PushSubscriptionStore(sqlite);
      const sessionToken = issueToken("alice");
      await store.save({ endpoint, p256dh: "p", auth: "a", sessionToken }, null);
      await test({ db, store, sessionToken });
    });

  it("sends once a day, between 9:00 and noon, even after a restart", () =>
    withDevice(async ({ db, store }) => {
      const send = mockSend();
      await sendOnThisDay(db, store, new Date("2026-03-09T12:59:00Z"), send);
      await sendOnThisDay(db, store, new Date("2026-03-09T16:00:00Z"), send);
      expect(send).not.toHaveBeenCalled();

      await sendOnThisDay(db, store, nineAm, send);
      await sendOnThisDay(db, store, nineAm, send);
      expect(send).toHaveBeenCalledTimes(1);
      const [subscription, payload] = send.mock.calls[0];
      expect(subscription).toEqual({ endpoint, keys: { p256dh: "p", auth: "a" } });
      expect(JSON.parse(String(payload))).toEqual({ url: "/?preview=%2Ftrip%2Fa+%26+b.jpg" });
    }));

  it("sends nothing on a day without a photo, or while notifications are off", () =>
    withDevice(async ({ db, store }) => {
      const send = mockSend();
      await sendOnThisDay(db, store, new Date("2026-03-10T13:00:00Z"), send);
      overrideConfig({ PHOTRIX_VAPID_PRIVATE_KEY: undefined });
      expect(vapidKeys()).toBeNull();
      await sendOnThisDay(db, store, nineAm, send);
      expect(send).not.toHaveBeenCalled();
    }));

  it("forgets a device whose session was revoked", () =>
    withDevice(async ({ db, store, sessionToken }) => {
      const send = mockSend();
      await revokeToken(sessionToken);
      await sendOnThisDay(db, store, nineAm, send);
      expect(send).not.toHaveBeenCalled();
      expect(await store.due("2026-03-09")).toEqual([]);
    }));

  it.each([404, 410])("forgets a device the push service reports gone (%i)", (statusCode) =>
    withDevice(async ({ db, store }) => {
      const send = mockSend().mockRejectedValue(Object.assign(new Error("gone"), { statusCode }));
      await sendOnThisDay(db, store, nineAm, send);
      expect(await store.due("2099-01-01")).toEqual([]);
    }),
  );

  it.each([
    [{ statusCode: 503 }, 2],
    [{ code: "ENOTFOUND" }, 2],
    // Might have arrived, or will never work: not worth a duplicate.
    [{ code: "ECONNRESET" }, 1],
    [{ statusCode: 403 }, 1],
  ])("after %j, two checks make %i attempt(s)", (failure, attempts) =>
    withDevice(async ({ db, store }) => {
      const send = mockSend().mockRejectedValue(Object.assign(new Error("failed"), failure));
      await sendOnThisDay(db, store, nineAm, send);
      await sendOnThisDay(db, store, nineAm, send);
      expect(send).toHaveBeenCalledTimes(attempts);
      expect(await store.due("2099-01-01")).toHaveLength(1);
    }),
  );

  it("keeps a device's day when it registers again", () =>
    withDevice(async ({ db, store }) => {
      const send = mockSend();
      await sendOnThisDay(db, store, nineAm, send);
      const sessionToken = issueToken("alice");
      await store.save({ endpoint, p256dh: "p", auth: "a", sessionToken }, null);
      await sendOnThisDay(db, store, nineAm, send);
      expect(send).toHaveBeenCalledTimes(1);
    }));
});
