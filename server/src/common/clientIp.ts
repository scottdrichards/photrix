import type http from "node:http";
import { config } from "../config/config.ts";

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
