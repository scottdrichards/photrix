import { afterAll, beforeEach, describe, expect, it, jest } from "@jest/globals";
import type webpush from "web-push";
import { issueToken, revokeToken } from "../auth/authService.ts";
import { overrideConfig } from "../config/config.fixture.ts";
import type { IndexDatabase } from "../indexDatabase/indexDatabase.ts";
import { withTempDb } from "../indexDatabase/withTempDb.fixture.ts";
import { isApplePushEndpoint, isPushServiceEndpoint } from "./isPushServiceEndpoint.ts";
import { localClock } from "./localClock.ts";
import { pickOnThisDayPhoto, pickOnThisDayPhotos } from "./pickOnThisDayPhoto.ts";
import { PUSH_IMAGE_HEIGHTS, pushImageUrl, verifyPushImageUrl } from "./pushImageUrl.ts";
import { PushSubscriptionStore } from "./pushSubscriptionStore.ts";
import { type RenderPushImage, sendOnThisDay } from "./startOnThisDay.ts";
import { vapidKeys } from "./vapidKeys.ts";
import { DATABASE_TEST_TIMEOUT_MS } from "../indexDatabase/withTempDb.fixture.ts";

jest.setTimeout(DATABASE_TEST_TIMEOUT_MS);

const endpoint = "https://fcm.googleapis.com/fcm/send/device";
const appleEndpoint = "https://web.push.apple.com/device";
// 9:00 on 9 March 2026 in New York (daylight time: UTC-4).
const nineAm = new Date("2026-03-09T13:00:00Z");

const addPhoto = async (
  db: IndexDatabase,
  path: string,
  dateTaken: string,
  data: Record<string, unknown> = {},
) => {
  await db.files.addPaths([path]);
  await db.files.addOrUpdateFileData(path, {
    dateTaken: new Date(dateTaken),
    mimeType: "image/jpeg",
    exifProcessedAt: "2026-01-01T00:00:00.000Z",
    // Fabricated camera, so these fixtures read as camera photos.
    cameraMake: "Example",
    cameraModel: "Model 1",
    ...data,
  });
};

/** Stands in for rendering the picture's two copies; fails for the paths given. */
const mockRender = (...broken: string[]) =>
  jest.fn<RenderPushImage>(async (path) => {
    if (broken.includes(path)) throw new Error("cannot decode");
  });

const mockSend = () =>
  jest.fn<typeof webpush.sendNotification>(async () => ({
    statusCode: 201,
    body: "",
    headers: {},
  }));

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
    expect(localClock(new Date("2026-01-02T03:30:00Z"), "America/New_York")).toEqual({
      date: "2026-01-01",
      hour: 22,
    });
    expect(localClock(new Date("2026-01-02T05:00:00Z"), "America/New_York")).toEqual({
      date: "2026-01-02",
      hour: 0,
    });
    expect(localClock(nineAm, "America/New_York")).toEqual({
      date: "2026-03-09",
      hour: 9,
    });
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

  it("tells Apple's push service, which can't show the photo, from the rest", () => {
    expect(isApplePushEndpoint("https://web.push.apple.com/abc")).toBe(true);
    expect(isApplePushEndpoint("https://api.push.apple.com/abc")).toBe(true);
    expect(isApplePushEndpoint(endpoint)).toBe(false);
    expect(isApplePushEndpoint("https://evilpush.apple.com.example/x")).toBe(false);
    expect(isApplePushEndpoint("nonsense")).toBe(false);
  });
});

describe("pickOnThisDayPhoto", () => {
  it("picks the best-rated still from this day in an earlier year", () =>
    withTempDb(async (db) => {
      await addPhoto(db, "this-year.jpg", "2026-03-09T12:00:00Z", { rating: 5 });
      await addPhoto(db, "day-before.jpg", "2020-03-08T23:59:59Z", { rating: 5 });
      await addPhoto(db, "day-after.jpg", "2020-03-10T00:00:00Z", { rating: 5 });
      expect(await pickOnThisDayPhoto(db, "2026-03-09")).toBeNull();

      await addPhoto(db, "clip.mp4", "2020-03-09T12:00:00Z", {
        rating: 5,
        mimeType: "video/mp4",
      });
      await addPhoto(db, "screenshot.jpg", "2020-03-09T12:00:00Z", {
        rating: 5,
        isScreenCapture: true,
      });
      await addPhoto(db, "plain.jpg", "2021-03-09T12:00:00Z");
      await addPhoto(db, "trip/best.jpg", "2019-03-09T23:59:59Z", { rating: 4 });
      expect(await pickOnThisDayPhoto(db, "2026-03-09")).toBe("/trip/best.jpg");
    }));

  it("leaves out a saved image: no camera make or model and no named person", () =>
    withTempDb(async (db) => {
      const embedding = new Float64Array(128);
      embedding[0] = 1;
      const noCamera = { cameraMake: null, cameraModel: null };
      await addPhoto(db, "flyer.jpg", "2020-03-09T12:00:00Z", { rating: 5, ...noCamera });
      await addPhoto(db, "model-only.jpg", "2020-03-09T12:00:00Z", {
        rating: 2,
        cameraMake: null,
      });
      await addPhoto(db, "shared.jpg", "2020-03-09T12:00:00Z", {
        rating: 3,
        ...noCamera,
      });
      await addPhoto(db, "unnamed.jpg", "2020-03-09T12:00:00Z", {
        rating: 4,
        ...noCamera,
      });
      for (const path of ["shared.jpg", "unnamed.jpg"]) {
        await db.faces.saveFaceDetectionResult(path, [
          {
            box: { x: 0.2, y: 0.2, width: 0.2, height: 0.2 },
            confidence: 0.9,
            embedding,
          },
        ]);
      }
      // Faces without a name do not rescue a no-camera image.
      expect(await pickOnThisDayPhotos(db, "2026-03-09")).toEqual(["/model-only.jpg"]);

      const { clusters } = await db.faceClusters.queryFaceClusters({ filter: {} });
      await db.faceClusters.renameCluster(clusters[0].id, "Pat Example");
      // Both faces share one cluster, so both no-camera photos with faces now
      // count; the flyer has no face and stays out.
      expect(await pickOnThisDayPhotos(db, "2026-03-09")).toEqual(["/unnamed.jpg"]);
    }));

  it("leaves out what the owner hides by default", () =>
    withTempDb(async (db) => {
      await addPhoto(db, "hidden/a.jpg", "2020-03-09T12:00:00Z", { rating: 5 });
      expect(await pickOnThisDayPhoto(db, "2026-03-09")).toBe("/hidden/a.jpg");
      await db.maintenance.setDefaultExclusionFilter({
        folder: { folder: "hidden", recursive: true },
      });
      expect(await pickOnThisDayPhoto(db, "2026-03-09")).toBeNull();
    }));

  it("leaves out a person the owner hides by default, by name tag or by face", () =>
    withTempDb(async (db) => {
      await addPhoto(db, "tagged.jpg", "2020-03-09T12:00:00Z", {
        rating: 5,
        tags: ["Me", "Pat Example"],
      });
      await addPhoto(db, "other.jpg", "2020-03-09T12:00:00Z", { rating: 4 });
      expect(await pickOnThisDayPhoto(db, "2026-03-09")).toBe("/tagged.jpg");
      // The shape the People page writes, widened to the keyword tag.
      await db.maintenance.setDefaultExclusionFilter({
        operation: "or",
        conditions: [{ faceCluster: 12345 }, { tags: "Pat Example" }],
      });
      expect(await pickOnThisDayPhoto(db, "2026-03-09")).toBe("/other.jpg");
    }));

  it("offers every top-rated finalist, up to ten, in random order", () =>
    withTempDb(async (db) => {
      for (let i = 0; i < 12; i++)
        await addPhoto(db, `best/${i}.jpg`, "2020-03-09T12:00:00Z", { rating: 5 });
      await addPhoto(db, "lower.jpg", "2020-03-09T12:00:00Z", { rating: 4 });
      const picks = await pickOnThisDayPhotos(db, "2026-03-09");
      expect(picks).toHaveLength(10);
      expect(new Set(picks).size).toBe(10);
      expect(picks.every((pick) => pick.startsWith("/best/"))).toBe(true);
    }));

  it("doesn't treat 1 March as 29 February in other years", () =>
    withTempDb(async (db) => {
      await addPhoto(db, "march.jpg", "2023-03-01T12:00:00Z");
      expect(await pickOnThisDayPhoto(db, "2028-02-29")).toBeNull();
      await addPhoto(db, "leap.jpg", "2024-02-29T12:00:00Z");
      expect(await pickOnThisDayPhoto(db, "2028-02-29")).toBe("/leap.jpg");
    }));
});

describe("pushImageUrl", () => {
  const params = (link: string | null) =>
    new URL(link ?? "", "https://photos.example").searchParams;

  it("grants one photo, for a day", () => {
    const link = params(pushImageUrl("/a.jpg", "image", nineAm));
    expect(verifyPushImageUrl(link, nineAm)).toEqual({ path: "/a.jpg", height: 640 });
    expect(
      verifyPushImageUrl(link, new Date(nineAm.getTime() + 23 * 3_600_000)),
    ).not.toBeNull();
    expect(
      verifyPushImageUrl(link, new Date(nineAm.getTime() + 24 * 3_600_000)),
    ).toBeNull();
  });

  it("refuses an altered link, an unknown size and a folder", () => {
    const link = params(pushImageUrl("/a.jpg", "icon", nineAm));
    for (const [name, value] of [
      ["path", "/b.jpg"],
      ["expires", "99999999999999"],
      ["sig", "x"],
    ]) {
      const altered = new URLSearchParams(link);
      altered.set(name, value);
      expect(verifyPushImageUrl(altered, nineAm)).toBeNull();
    }
    const original = new URLSearchParams(link);
    original.set("size", "original");
    expect(verifyPushImageUrl(original, nineAm)?.height).toBe(160);
    expect(
      verifyPushImageUrl(params(pushImageUrl("/a/", "icon", nineAm)), nineAm),
    ).toBeNull();
  });

  it("is off, and no link verifies, without a VAPID key", () => {
    const link = params(pushImageUrl("/a.jpg", "icon", nineAm));
    overrideConfig({ PHOTRIX_VAPID_PRIVATE_KEY: undefined });
    expect(pushImageUrl("/a.jpg", "icon", nineAm)).toBeNull();
    expect(verifyPushImageUrl(link, nineAm)).toBeNull();
  });
});

describe("sendOnThisDay", () => {
  const withDevice = (
    test: (ctx: {
      db: IndexDatabase;
      store: PushSubscriptionStore;
      sessionToken: string;
    }) => Promise<void>,
  ) =>
    withTempDb(async (db, sqlite) => {
      await addPhoto(db, "trip/a & b.jpg", "2020-03-09T12:00:00Z");
      const store = new PushSubscriptionStore(sqlite);
      const sessionToken = issueToken("alice");
      await store.save({ endpoint, p256dh: "p", auth: "a", sessionToken }, null);
      await test({ db, store, sessionToken });
    });

  const render = mockRender();

  it("sends once a day, between 9:00 and noon, even after a restart", () =>
    withDevice(async ({ db, store }) => {
      const send = mockSend();
      await sendOnThisDay(db, store, new Date("2026-03-09T12:59:00Z"), render, send);
      await sendOnThisDay(db, store, new Date("2026-03-09T16:00:00Z"), render, send);
      expect(send).not.toHaveBeenCalled();

      await sendOnThisDay(db, store, nineAm, render, send);
      await sendOnThisDay(db, store, nineAm, render, send);
      expect(send).toHaveBeenCalledTimes(1);
      const [subscription, payload] = send.mock.calls[0];
      expect(subscription).toEqual({ endpoint, keys: { p256dh: "p", auth: "a" } });
      const message = JSON.parse(String(payload)) as {
        url: string;
        image: string;
        icon: string;
      };
      expect(message.url).toBe("/?preview=%2Ftrip%2Fa+%26+b.jpg");
      // The picture comes as small signed copies the browser can fetch without signing in.
      for (const [size, link] of [
        ["image", message.image],
        ["icon", message.icon],
      ] as const) {
        const { pathname, searchParams } = new URL(link, "https://photos.example");
        expect(pathname).toBe("/api/push/image");
        expect(verifyPushImageUrl(searchParams, nineAm)).toEqual({
          path: "/trip/a & b.jpg",
          height: PUSH_IMAGE_HEIGHTS[size],
        });
      }
    }));

  it("renders the picture before sending it", () =>
    withDevice(async ({ db, store }) => {
      const send = mockSend();
      const rendering = mockRender();
      await sendOnThisDay(db, store, nineAm, rendering, send);
      expect(rendering.mock.calls).toEqual(
        expect.arrayContaining([
          ["/trip/a & b.jpg", 640],
          ["/trip/a & b.jpg", 160],
        ]),
      );
      expect(send).toHaveBeenCalledTimes(1);
    }));

  it("tries another photo when the first won't render", () =>
    withDevice(async ({ db, store }) => {
      // Same rating, so the two are finalists in random order.
      await addPhoto(db, "other.jpg", "2021-03-09T12:00:00Z");
      const send = mockSend();
      let broken: string | undefined;
      const rendering = jest.fn<RenderPushImage>(async (path) => {
        broken ??= path;
        if (path === broken) throw new Error("cannot decode");
      });
      await sendOnThisDay(db, store, nineAm, rendering, send);
      expect(send).toHaveBeenCalledTimes(1);
      const message = JSON.parse(String(send.mock.calls[0][1])) as { url: string };
      const sent = new URLSearchParams(message.url.slice(2)).get("preview");
      expect(["/trip/a & b.jpg", "/other.jpg"]).toContain(sent);
      expect(sent).not.toBe(broken);
    }));

  it("skips the day, rather than sending no picture, when no photo will render", () =>
    withDevice(async ({ db, store }) => {
      const send = mockSend();
      const broken = mockRender("/trip/a & b.jpg");
      await sendOnThisDay(db, store, nineAm, broken, send);
      expect(send).not.toHaveBeenCalled();
      // The day is closed, so it isn't retried every minute until noon.
      const tries = broken.mock.calls.length;
      await sendOnThisDay(db, store, nineAm, broken, send);
      expect(broken.mock.calls).toHaveLength(tries);
      expect(await store.due("2026-03-09")).toEqual([]);
    }));

  it("sends nothing to Safari, which can't show the photo, once a day", () =>
    withDevice(async ({ db, store, sessionToken }) => {
      await store.save(
        { endpoint: appleEndpoint, p256dh: "p", auth: "a", sessionToken },
        null,
      );
      const send = mockSend();
      await sendOnThisDay(db, store, nineAm, render, send);
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][0].endpoint).toBe(endpoint);
      expect(await store.due("2026-03-09")).toEqual([]);
    }));

  it("sends nothing on a day without a photo, or while notifications are off", () =>
    withDevice(async ({ db, store }) => {
      const send = mockSend();
      await sendOnThisDay(db, store, new Date("2026-03-10T13:00:00Z"), render, send);
      expect(await store.due("2026-03-10")).toEqual([]);
      overrideConfig({ PHOTRIX_VAPID_PRIVATE_KEY: undefined });
      expect(vapidKeys()).toBeNull();
      await sendOnThisDay(db, store, nineAm, render, send);
      expect(send).not.toHaveBeenCalled();
    }));

  it("forgets a device whose session was revoked", () =>
    withDevice(async ({ db, store, sessionToken }) => {
      const send = mockSend();
      await revokeToken(sessionToken);
      await sendOnThisDay(db, store, nineAm, render, send);
      expect(send).not.toHaveBeenCalled();
      expect(await store.due("2026-03-09")).toEqual([]);
    }));

  it.each([404, 410])(
    "forgets a device the push service reports gone (%i)",
    (statusCode) =>
      withDevice(async ({ db, store }) => {
        const send = mockSend().mockRejectedValue(
          Object.assign(new Error("gone"), { statusCode }),
        );
        await sendOnThisDay(db, store, nineAm, render, send);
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
      const send = mockSend().mockRejectedValue(
        Object.assign(new Error("failed"), failure),
      );
      await sendOnThisDay(db, store, nineAm, render, send);
      await sendOnThisDay(db, store, nineAm, render, send);
      expect(send).toHaveBeenCalledTimes(attempts);
      expect(await store.due("2099-01-01")).toHaveLength(1);
    }),
  );

  it("keeps a device's day when it registers again", () =>
    withDevice(async ({ db, store }) => {
      const send = mockSend();
      await sendOnThisDay(db, store, nineAm, render, send);
      const sessionToken = issueToken("alice");
      await store.save({ endpoint, p256dh: "p", auth: "a", sessionToken }, null);
      await sendOnThisDay(db, store, nineAm, render, send);
      expect(send).toHaveBeenCalledTimes(1);
    }));
});
