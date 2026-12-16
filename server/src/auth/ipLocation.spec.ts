import { afterEach, describe, expect, it } from "@jest/globals";
import type http from "node:http";
import { overrideConfig } from "../config/config.fixture.ts";
import { clientIpFromRequest } from "../common/clientIp.ts";
import { classifyIp, compareSessionsForList, usesUplink } from "./ipLocation.ts";

describe("classifyIp", () => {
  it("labels private IPv4 ranges as local network", () => {
    expect(classifyIp("192.168.1.5").label).toBe("Local network");
    expect(classifyIp("10.0.0.42").label).toBe("Local network");
    expect(classifyIp("172.20.3.1").label).toBe("Local network");
    expect(classifyIp("100.64.0.5").label).toBe("Local network"); // CGNAT
  });

  it("labels public IPv4 addresses as internet", () => {
    expect(classifyIp("203.0.113.7").label).toBe("Internet");
    expect(classifyIp("8.8.8.8").label).toBe("Internet");
  });

  it("labels loopback as the server itself", () => {
    expect(classifyIp("127.0.0.1").label).toBe("This server");
    expect(classifyIp("::1").label).toBe("This server");
    expect(classifyIp("::ffff:127.0.0.1").label).toBe("This server");
  });

  it("labels IPv6 unique-local and link-local ranges as local network", () => {
    expect(classifyIp("fd12:3456:789a::1").label).toBe("Local network");
    expect(classifyIp("fe80::1").label).toBe("Local network");
  });

  it("labels public IPv6 addresses as internet", () => {
    expect(classifyIp("2001:4860:4860::8888").label).toBe("Internet");
  });

  it("handles IPv4-mapped IPv6 addresses", () => {
    expect(classifyIp("::ffff:192.168.1.5").label).toBe("Local network");
  });

  it("returns Unknown when there is no address", () => {
    expect(classifyIp(null)).toEqual({ ip: null, label: "Unknown" });
  });
});

describe("compareSessionsForList", () => {
  it("puts internet first, then local network, the server and unknown, newest first in each", () => {
    const sessions = [
      { id: "lan-old", location: "Local network", lastSeenAt: 1 },
      { id: "server", location: "This server", lastSeenAt: 9 },
      { id: "unknown", location: "Unknown", lastSeenAt: 10 },
      { id: "net-old", location: "Internet", lastSeenAt: 2 },
      { id: "lan-new", location: "Local network", lastSeenAt: 8 },
      { id: "net-new", location: "Internet", lastSeenAt: 5 },
    ];
    expect([...sessions].sort(compareSessionsForList).map((s) => s.id)).toEqual([
      "net-new",
      "net-old",
      "lan-new",
      "lan-old",
      "server",
      "unknown",
    ]);
  });
});

describe("clientIpFromRequest", () => {
  const requestFrom = (socketIp: string, forwardedFor?: string) =>
    ({
      headers: forwardedFor === undefined ? {} : { "x-forwarded-for": forwardedFor },
      socket: { remoteAddress: socketIp },
    }) as unknown as http.IncomingMessage;

  afterEach(() => {
    overrideConfig({ PHOTRIX_TRUSTED_PROXY_HOPS: undefined });
  });

  it("takes the entry the one proxy appended, not one the client wrote in front of it", () => {
    expect(clientIpFromRequest(requestFrom("127.0.0.1", "6.6.6.6, 203.0.113.7"))).toBe(
      "203.0.113.7",
    );
  });

  it("counts back past each trusted proxy", () => {
    overrideConfig({ PHOTRIX_TRUSTED_PROXY_HOPS: "2" });
    expect(
      clientIpFromRequest(requestFrom("127.0.0.1", "6.6.6.6, 203.0.113.7, 198.51.100.2")),
    ).toBe("203.0.113.7");
  });

  it("uses the leftmost entry when fewer proxies appended than configured", () => {
    overrideConfig({ PHOTRIX_TRUSTED_PROXY_HOPS: "3" });
    expect(
      clientIpFromRequest(requestFrom("127.0.0.1", "203.0.113.7, 198.51.100.2")),
    ).toBe("203.0.113.7");
  });

  it("ignores the header when no proxy is trusted", () => {
    overrideConfig({ PHOTRIX_TRUSTED_PROXY_HOPS: "0" });
    expect(clientIpFromRequest(requestFrom("198.51.100.9", "203.0.113.7"))).toBe(
      "198.51.100.9",
    );
  });

  it("falls back to the connection's address when there is no header", () => {
    expect(clientIpFromRequest(requestFrom("198.51.100.9"))).toBe("198.51.100.9");
    expect(clientIpFromRequest(requestFrom("198.51.100.9", " , "))).toBe("198.51.100.9");
  });
});

describe("usesUplink", () => {
  it("is true for an internet address and for an unknown one", () => {
    expect(usesUplink("203.0.113.9")).toBe(true);
    expect(usesUplink("2001:db8::1")).toBe(true);
    expect(usesUplink(null)).toBe(true);
  });

  it("is false for the local network and the server itself", () => {
    expect(usesUplink("100.64.1.20")).toBe(false);
    expect(usesUplink("::ffff:169.254.0.4")).toBe(false);
    expect(usesUplink("127.0.0.1")).toBe(false);
    expect(usesUplink("::1")).toBe(false);
  });
});
