// Photrix service worker.
//
// It exists to make the site installable and to show a friendly offline page
// instead of the browser's error screen when the installed app is launched
// without a connection. It deliberately caches nothing else: photos and the API
// always come from the network, and the app shell can never be served stale
// after a deploy. Only top-level navigations are intercepted; every other
// request goes straight to the network without touching this worker.
//
// It also shows the daily "on this day" notification (server/src/onThisDay).

const CACHE = "photrix-offline-v4";
const OFFLINE_URL = "/offline.html";

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll([OFFLINE_URL, "/icons/icon-192.png"]))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith("photrix-") && key !== CACHE)
          .map((key) => caches.delete(key)),
      );
      // Start the navigation request in parallel with worker boot-up, so
      // intercepting navigations costs no extra latency.
      if (self.registration.navigationPreload) {
        await self.registration.navigationPreload.enable();
      }
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  if (event.request.mode !== "navigate") return;

  event.respondWith(
    (async () => {
      try {
        const preloaded = await event.preloadResponse;
        if (preloaded) return preloaded;
        return await fetch(event.request);
      } catch {
        const offline = await caches.match(OFFLINE_URL);
        return offline ?? Response.error();
      }
    })(),
  );
});

// The wording lives here and names nobody, since it shows on the lock screen.
// The push carries the link that opens the photo and two short-lived signed
// links to small copies of it: `image`, the large picture (Chrome and Edge on
// Android and desktop), and `icon`, the thumbnail beside the text (Firefox too).
// The browser fetches both itself without the app's sign-in token, which is
// why they are signed. Safari on iOS shows neither, only the app icon; a
// failed fetch shows the notification without the picture.
self.addEventListener("push", (event) => {
  const data = event.data?.json() ?? {};
  event.waitUntil(
    self.registration.showNotification("Photrix", {
      body: "Check out this photo from the past on this day",
      icon: data.icon ?? "/icons/icon-192.png",
      ...(data.image ? { image: data.image } : {}),
      tag: "on-this-day",
      data,
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(self.clients.openWindow(event.notification.data?.url ?? "/"));
});
