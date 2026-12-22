import type { Plugin } from "vite";

/**
 * The Content-Security-Policy for the built app, sent as a `<meta>` tag in
 * index.html so it applies wherever `client/build` is hosted. It is the main
 * defence if a dependency or a rendered caption ever lets script in: only the
 * app's own bundles run, and nothing can be sent to another origin.
 *
 * What each source is for:
 * - `blob:` workers and media: hls.js transmuxes in a blob worker and plays
 *   through MediaSource blob URLs.
 * - `blob:`/`data:` images: photo edits and small assets Vite inlines.
 * - tile.openstreetmap.org: the map's base layer (OpenLayers' OSM source).
 * - `'unsafe-inline'` styles: React `style` props are safe without it, but
 *   libraries can add `<style>` tags; styles can't run script.
 *
 * `frame-ancestors` is ignored in a `<meta>` tag, and the app is embedded in
 * dashboards on purpose, so framing is left to the host.
 */
export const contentSecurityPolicy = [
  "default-src 'self'",
  "script-src 'self'",
  "worker-src 'self' blob:",
  "connect-src 'self'",
  "img-src 'self' blob: data: https://tile.openstreetmap.org",
  "media-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");

/**
 * Adds the policy to index.html in production builds only. The dev server
 * injects inline scripts (React Refresh), which this policy would block.
 */
export const contentSecurityPolicyPlugin = (): Plugin => ({
  name: "photrix-content-security-policy",
  apply: "build",
  transformIndexHtml: () => [
    {
      tag: "meta",
      attrs: { "http-equiv": "Content-Security-Policy", content: contentSecurityPolicy },
      injectTo: "head-prepend",
    },
  ],
});
