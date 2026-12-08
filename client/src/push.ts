import { deletePushSubscription, fetchPushKey, savePushSubscription } from "./api/push";
import { hasAccountSession, isShareView } from "./auth";
import { logFailure } from "./logFailure";

// The daily "on this day" notification on this device. The browser's push
// subscription is the on/off switch; the server only keeps a copy to send to.

/** iOS has these only in an app opened from the home screen. */
export const isPushSupported = (): boolean =>
  "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

export const getPushSubscription = async (): Promise<PushSubscription | null> => {
  const registration = await navigator.serviceWorker.getRegistration();
  return (await registration?.pushManager.getSubscription()) ?? null;
};

const toBase64Url = (bytes: ArrayBuffer): string =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

const register = async (publicKey: string): Promise<void> => {
  const { pushManager } = await navigator.serviceWorker.ready;
  const existing = await pushManager.getSubscription();
  const key = existing?.options.applicationServerKey;
  // A subscription made for an old server key can't be sent to any more.
  const stale = existing && key && toBase64Url(key) !== publicKey;
  if (stale) await existing.unsubscribe();
  const subscription =
    existing && !stale
      ? existing
      : await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey });
  await savePushSubscription(subscription);
};

/**
 * Call from a click: browsers only show the permission prompt for one. Resolves
 * false when the person says no.
 */
export const enablePush = async (publicKey: string): Promise<boolean> => {
  if ((await Notification.requestPermission()) !== "granted") return false;
  try {
    await register(publicKey);
  } catch (error) {
    // Without the server's copy it would look on and never send.
    await (await getPushSubscription())?.unsubscribe();
    throw error;
  }
  return true;
};

export const disablePush = async (): Promise<void> => {
  const subscription = await getPushSubscription();
  if (!subscription) return;
  await subscription.unsubscribe();
  // Already off; the server drops its copy at the next send if this fails.
  await deletePushSubscription(subscription.endpoint).catch(
    logFailure("push.unsubscribe.failed", "Could not tell the server notifications are off"),
  );
};

/**
 * Re-registers a device that has notifications on. The server forgets it when
 * its session ends, so this runs on every signed-in start.
 */
export const syncPush = async (): Promise<void> => {
  if (!isPushSupported() || isShareView() || !hasAccountSession()) return;
  if (!(await getPushSubscription())) return;
  const publicKey = await fetchPushKey();
  if (publicKey) await register(publicKey);
};
