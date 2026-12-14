import { describe, expect, it } from "vitest";
import {
  contentSecurityPolicy,
  contentSecurityPolicyPlugin,
} from "./contentSecurityPolicy";

const directive = (name: string) =>
  contentSecurityPolicy
    .split("; ")
    .find((d) => d === name || d.startsWith(`${name} `));

describe("contentSecurityPolicy", () => {
  it("runs only the app's own scripts", () => {
    expect(directive("script-src")).toBe("script-src 'self'");
    expect(directive("object-src")).toBe("object-src 'none'");
    expect(contentSecurityPolicy).not.toContain("unsafe-eval");
  });

  it("allows what video playback and the map need", () => {
    expect(directive("worker-src")).toContain("blob:");
    expect(directive("media-src")).toContain("blob:");
    expect(directive("img-src")).toContain("https://tile.openstreetmap.org");
  });

  it("only talks to its own origin", () => {
    expect(directive("connect-src")).toBe("connect-src 'self'");
  });
});

describe("contentSecurityPolicyPlugin", () => {
  it("adds the meta tag to production builds only", () => {
    const plugin = contentSecurityPolicyPlugin();
    expect(plugin.apply).toBe("build");
    const transform = plugin.transformIndexHtml as () => unknown;
    expect(transform()).toEqual([
      {
        tag: "meta",
        attrs: { "http-equiv": "Content-Security-Policy", content: contentSecurityPolicy },
        injectTo: "head-prepend",
      },
    ]);
  });
});
