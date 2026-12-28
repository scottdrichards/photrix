import type http from "node:http";
import { randomBytes } from "node:crypto";
import type { IndexDatabase } from "../indexDatabase/indexDatabase.ts";
import { getShareLinkLabel, getShareScope } from "../auth/authService.ts";
import { resolveShareFilter } from "../shareScope/shareScope.ts";
import { sharedViewHref } from "../shareScope/shareView.ts";
import { attempt } from "../common/result.ts";
import { getLogger } from "../observability/logger.ts";
import { config } from "../config/config.ts";

const log = getLogger("sharePreview");

const escapeHtml = (s: string): string =>
  s
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

const getOrigin = (req: http.IncomingMessage): string => {
  const proto =
    (req.headers["x-forwarded-proto"] as string | undefined)?.split(",")[0]?.trim() ??
    "http";
  const host = req.headers.host ?? "localhost";
  return `${proto}://${host}`;
};

/**
 * The page is static apart from its one redirect script, which runs by nonce.
 * Images come from this server, which can sit behind PHOTRIX_PUBLIC_URL.
 * No frame-ancestors: dashboards embed share links on purpose.
 */
const previewPagePolicy = (nonce: string): string => {
  const publicUrl = config().server.publicUrl;
  const imageSources = publicUrl ? `'self' ${new URL(publicUrl).origin}` : "'self'";
  return [
    "default-src 'none'",
    `img-src ${imageSources}`,
    "style-src 'unsafe-inline'",
    `script-src 'nonce-${nonce}'`,
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
};

const VIDEO_EXTENSIONS = /\.(mp4|mov|m4v|mkv|webm|avi|wmv)$/i;

/** Pool the mosaic's 4 images are picked from — see the ranking in the handler. */
const PREVIEW_CANDIDATE_COUNT = 24;

export const sharePreviewRequestHandler = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  database: IndexDatabase,
): Promise<void> => {
  const url = new URL(req.url!, "http://localhost");
  const token = url.searchParams.get("token");

  if (!token) {
    res.writeHead(302, { Location: "/" });
    res.end();
    return;
  }

  const shareScope = getShareScope(token);
  if (!shareScope) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("This share link is invalid or has been revoked.");
    return;
  }

  // Use description embedded in the token (new links) or look it up from DB.
  const description =
    shareScope.description ??
    (await getShareLinkLabel(token)) ??
    shareScope.semanticQuery ??
    "Shared photos";

  // The page works without images; failing to pick them is logged, not fatal.
  const preview = await attempt(
    (async () => {
      // The same resolution every API request makes. The base filter alone is
      // wider than a semantic share (often `{}`, the whole library), and this page
      // is unauthenticated: it once advertised the library's total and out-of-scope
      // file paths in og: tags. If resolution fails, show nothing.
      const shareFilter = await resolveShareFilter(shareScope, database, token);
      // Over-fetch by rating so there is a pool of top-rated candidates to break
      // ties within; the lead image is what most unfurlers actually show.
      const result = await database.queryFiles({
        filter: shareFilter,
        metadata: ["mimeType", "rating"],
        pageSize: PREVIEW_CANDIDATE_COUNT,
        sort: { field: "rating", direction: "desc" },
      });
      // Prefer images over videos for the preview mosaic.
      const candidates = result.items.filter(
        (f) => !f.mimeType?.startsWith("video/") && !VIDEO_EXTENSIONS.test(f.fileName),
      );
      const namedPeople = await database.faces.countNamedPeopleForFiles(candidates);
      const items = candidates
        .map((f) => ({
          file: f,
          rating: f.rating ?? 0,
          people: namedPeople.get(f.folder + f.fileName) ?? 0,
        }))
        // Best rating first, then the photo with the most recognized people —
        // a group shot beats an equally-rated landscape as a link thumbnail.
        .sort((a, b) => b.rating - a.rating || b.people - a.people)
        .slice(0, 4)
        .map(({ file }) => file);
      const previewPaths = items.map((f) => {
        // folder starts and ends with /, so folder + fileName = /path/to/file.jpg
        const rel = (f.folder + f.fileName).slice(1); // strip leading /
        return rel.split("/").map(encodeURIComponent).join("/");
      });
      return { previewPaths, totalCount: result.total };
    })(),
  );
  if (!preview.ok) {
    log.warn({ err: preview.error }, "Could not choose share preview images; serving the page without them");
  }
  const { previewPaths, totalCount } = preview.ok ? preview.value : { previewPaths: [], totalCount: 0 };

  const origin = config().server.publicUrl ?? getOrigin(req);
  // This page, not the view it opens: a client that follows og:url instead of
  // the link itself still lands on the view, and the tag repeats no search words.
  const shareUrl = `${origin}/share?token=${encodeURIComponent(token)}`;
  const openSharedViewHref = sharedViewHref(token, shareScope.view);
  const countLabel =
    totalCount > 0
      ? `${totalCount.toLocaleString("en-US")} ${totalCount === 1 ? "item" : "items"}`
      : "Shared";
  const ogDescription = `${countLabel} · Shared via Photrix`;

  // Serve OG preview images as JPEG: link-unfurl bots (Microsoft Teams, Outlook)
  // can't decode the default WebP and silently drop the entire preview card.
  const imageUrls = previewPaths.map(
    (p) =>
      `${origin}/api/files/${p}?representation=webSafe&height=630&format=jpeg&token=${encodeURIComponent(token)}`,
  );

  const ogImageTags = imageUrls
    .map(
      (u) =>
        `  <meta property="og:image" content="${escapeHtml(u)}" />\n` +
        `  <meta property="og:image:type" content="image/jpeg" />`,
    )
    .join("\n");

  const twitterImageTag = imageUrls[0]
    ? `  <meta name="twitter:image" content="${escapeHtml(imageUrls[0])}" />`
    : "";

  // Mosaic grid for the preview page (up to 4 images in a 2×2 grid).
  const mosaicHtml =
    imageUrls.length > 0
      ? `<div class="mosaic" data-count="${imageUrls.length}">
      ${imageUrls.map((u) => `<img src="${escapeHtml(u)}" alt="" loading="lazy" />`).join("\n      ")}
    </div>`
      : "";

  const nonce = randomBytes(16).toString("base64");
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(description)} – Photrix</title>

  <meta property="og:type" content="website" />
  <meta property="og:url" content="${escapeHtml(shareUrl)}" />
  <meta property="og:title" content="${escapeHtml(description)}" />
  <meta property="og:description" content="${escapeHtml(ogDescription)}" />
  <meta property="og:site_name" content="Photrix" />
${ogImageTags}

  <meta name="twitter:card" content="${imageUrls.length > 0 ? "summary_large_image" : "summary"}" />
  <meta name="twitter:title" content="${escapeHtml(description)}" />
  <meta name="twitter:description" content="${escapeHtml(ogDescription)}" />
${twitterImageTag}

  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: system-ui, -apple-system, sans-serif;
      background: #0f0f0f;
      color: #e5e5e5;
      min-height: 100svh;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      padding: 1.5rem;
    }
    .card {
      width: 100%;
      max-width: 420px;
      background: #1a1a1a;
      border: 1px solid #2a2a2a;
      border-radius: 16px;
      overflow: hidden;
    }
    .mosaic {
      display: grid;
      width: 100%;
      aspect-ratio: 16 / 9;
      background: #111;
    }
    .mosaic[data-count="1"] { grid-template-columns: 1fr; }
    .mosaic[data-count="2"] { grid-template-columns: 1fr 1fr; }
    .mosaic[data-count="3"] { grid-template-columns: 1fr 1fr; grid-template-rows: 1fr 1fr; }
    .mosaic[data-count="3"] img:first-child { grid-column: 1; grid-row: 1 / 3; }
    .mosaic[data-count="4"] { grid-template-columns: 1fr 1fr; grid-template-rows: 1fr 1fr; }
    .mosaic img {
      width: 100%;
      height: 100%;
      object-fit: cover;
      display: block;
    }
    .body { padding: 1.25rem 1.25rem 1.5rem; }
    .logo { font-size: .75rem; letter-spacing: .08em; text-transform: uppercase; color: #666; margin-bottom: .5rem; }
    h1 { font-size: 1.1rem; font-weight: 600; line-height: 1.3; margin-bottom: .3rem; }
    .meta { font-size: .85rem; color: #888; margin-bottom: 1.25rem; }
    a.open {
      display: block;
      text-align: center;
      padding: .65rem 1rem;
      background: #3b82f6;
      color: #fff;
      text-decoration: none;
      border-radius: 8px;
      font-size: .9rem;
      font-weight: 500;
    }
    a.open:hover { background: #2563eb; }
  </style>
</head>
<body>
  <div class="card">
    ${mosaicHtml}
    <div class="body">
      <div class="logo">Photrix</div>
      <h1>${escapeHtml(description)}</h1>
      <p class="meta">${escapeHtml(ogDescription)}</p>
      <a class="open" href="${escapeHtml(openSharedViewHref)}">Open shared view</a>
    </div>
  </div>
  <script nonce="${nonce}">window.location.replace(${JSON.stringify(openSharedViewHref)});</script>
</body>
</html>`;

  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": previewPagePolicy(nonce),
    "Referrer-Policy": "same-origin",
  });
  res.end(html);
};
