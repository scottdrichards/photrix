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
