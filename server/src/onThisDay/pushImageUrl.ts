import { createHmac, timingSafeEqual } from "node:crypto";
import { vapidKeys } from "./vapidKeys.ts";

/** Where a notification fetches its picture. Public: the signature is the access check. */
export const PUSH_IMAGE_PATH = "/api/push/image";

/**
 * The picture sizes a notification may ask for: a small one for `icon` and a
 * larger one for `image`. Anything else is the small one, so a link can't be
 * turned into a full-size download.
 */
export const PUSH_IMAGE_HEIGHTS = { icon: 160, image: 640 } as const;

/** A day: the push lives 12 hours, and a phone shows it, and fetches the picture, when it arrives. */
const LIFETIME_MS = 24 * 60 * 60 * 1000;

// Keyed off the VAPID private key, which notifications can't run without, so
// the links survive a restart. The label keeps this use apart from signing pushes.
const signature = (path: string, expires: number, privateKey: string): string =>
  createHmac("sha256", privateKey)
    .update(`photrix push image\n${expires}\n${path}`)
    .digest("base64url");

/**
 * A short-lived link to a small copy of one photo, for a notification to show.
 * A notification's picture is fetched by the browser without the sign-in token
 * the app sends, so the link carries its own permission. Null while
 * notifications are off.
 */
export const pushImageUrl = (
  path: string,
  size: keyof typeof PUSH_IMAGE_HEIGHTS,
  now: Date,
): string | null => {
  const keys = vapidKeys();
  if (!keys) return null;
  const expires = now.getTime() + LIFETIME_MS;
  const params = new URLSearchParams({
    path,
    size,
    expires: String(expires),
    sig: signature(path, expires, keys.privateKey),
  });
  return `${PUSH_IMAGE_PATH}?${params}`;
};

/**
 * The photo and height a push image link grants, or null when it is forged,
 * altered, expired, or notifications are off.
 */
export const verifyPushImageUrl = (
  searchParams: URLSearchParams,
  now: Date,
): { path: string; height: number } | null => {
  const keys = vapidKeys();
  const path = searchParams.get("path");
  const expires = Number(searchParams.get("expires"));
  const sig = searchParams.get("sig");
  // A path ending in "/" would be a folder query, not a picture.
  if (!keys || !path || path.endsWith("/") || !sig || !Number.isSafeInteger(expires) || expires <= now.getTime()) {
    return null;
  }
  const expected = Buffer.from(signature(path, expires, keys.privateKey));
  const given = Buffer.from(sig);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  const size = searchParams.get("size") === "image" ? "image" : "icon";
  return { path, height: PUSH_IMAGE_HEIGHTS[size] };
};
