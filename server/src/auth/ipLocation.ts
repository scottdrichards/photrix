import type http from "node:http";
import { config } from "../config/config.ts";

/**
 * Coarse, fully offline IP classification for the account "sessions" list:
 * "Local network" (private, CGNAT, link-local), "Internet", or "This server"
 * (loopback). It needs no network and always works. The rough place name shown
 * next to an internet session is a separate, best-effort lookup in
 * ipGeolocation.ts, which this classification gates: only "Internet" addresses
 * are ever looked up.
 */
type IpLocation = { ip: string | null; label: string };

const isIPv4PrivateOrReserved = (octets: number[]): boolean => {
  const [a, b] = octets;
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  return false;
};

type AddressKind = "server" | "local" | "public";

const classifyAddress = (ip: string): AddressKind => {
  const v4 = ip.startsWith("::ffff:") ? ip.slice(7) : ip;
  const v4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(v4);
  if (v4Match) {
    const octets = v4Match.slice(1, 5).map(Number);
    if (octets[0] === 127) return "server";
    return isIPv4PrivateOrReserved(octets) ? "local" : "public";
  }
  const lower = ip.toLowerCase();
  if (lower === "::1") return "server";
  if (lower.startsWith("fc") || lower.startsWith("fd")) return "local"; // fc00::/7 ULA
  if (lower.startsWith("fe80")) return "local"; // link-local
  return "public";
};

/**
 * Loopback is its own label: a request only arrives from loopback when
 * something on the server host itself signed in (a script, a test run, a
 * maintenance tool), since browsers reach the app through the reverse proxy,
 * which forwards their real address. Calling those "Local network" made a
 * list of scripts look like a house full of devices.
 */
const LABELS: Record<AddressKind, string> = {
  public: "Internet",
  local: "Local network",
  server: "This server",
};

/**
 * Whether a request from `ip` travels over the server's internet link: true
 * for a public address, and for an unknown one (the safe guess), false for the
 * local network and the server itself.
 */
export const usesUplink = (ip: string | null): boolean =>
  ip === null || classifyAddress(ip) === "public";

export const classifyIp = (ip: string | null): IpLocation => {
  if (!ip) return { ip: null, label: "Unknown" };
  return { ip, label: LABELS[classifyAddress(ip)] };
};

/**
 * Sessions list order (feedback #152): internet sessions first, since those
 * are the ones worth checking, then the local network, the server itself,
 * and sessions too old to have recorded an address.
 */
const LABEL_ORDER = ["Internet", "Local network", "This server", "Unknown"];

export const compareSessionsForList = (
  a: { location: string; lastSeenAt: number },
  b: { location: string; lastSeenAt: number },
): number =>
  LABEL_ORDER.indexOf(a.location) - LABEL_ORDER.indexOf(b.location) ||
  b.lastSeenAt - a.lastSeenAt;

/**
 * The client address for a request, as far as the configured proxies vouch
 * for it.
 *
 * Each reverse proxy appends the address it received the request from to
 * X-Forwarded-For, so with N trusted proxies the client is the entry N places
 * from the right. Anything further left came from the client itself: taking
 * the first entry let a client pick its own address, and with it a fresh login
 * failure budget on every attempt. With hops set to 0, or no header, the
 * connection's own address is used.
 */
export const clientIpFromRequest = (req: http.IncomingMessage): string | null => {
  const socketIp = req.socket?.remoteAddress ?? null;
  const hops = config().server.trustedProxyHops;
  if (hops === 0) return socketIp;
  const xff = req.headers["x-forwarded-for"];
  const header = Array.isArray(xff) ? xff.join(",") : xff;
  const entries = (header ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (entries.length === 0) return socketIp;
  // Fewer entries than proxies means some proxy didn't append; the leftmost
  // entry is still one a proxy wrote, since a client can only add entries.
  return entries[Math.max(0, entries.length - hops)];
};
