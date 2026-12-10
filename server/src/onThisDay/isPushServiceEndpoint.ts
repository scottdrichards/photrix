// The push services browsers use: Chrome, Samsung and other Chromium builds
// (Google), Safari (Apple), Firefox (Mozilla), Edge on Windows (Microsoft).
const PUSH_HOSTS =
  /^(fcm\.googleapis\.com|jmt17\.google\.com|([a-z0-9-]+\.)+push\.apple\.com|([a-z0-9-]+\.)*push\.services\.mozilla\.com|([a-z0-9-]+\.)+notify\.windows\.com)$/;

/**
 * Whether `endpoint` is on a known push service. The client names the URL the
 * server will POST to, so anything else (a LAN address) is refused.
 */
export const isPushServiceEndpoint = (endpoint: string): boolean => {
  if (!URL.canParse(endpoint)) return false;
  const { protocol, hostname, port, username, password } = new URL(endpoint);
  return protocol === "https:" && !port && !username && !password && PUSH_HOSTS.test(hostname);
};

/**
 * Whether `endpoint` is Apple's push service (Safari on iOS, iPadOS and macOS).
 * Safari ignores a notification's `image` and `icon`, so it can't show the photo.
 */
export const isApplePushEndpoint = (endpoint: string): boolean =>
  URL.canParse(endpoint) && /(^|\.)push\.apple\.com$/.test(new URL(endpoint).hostname);
