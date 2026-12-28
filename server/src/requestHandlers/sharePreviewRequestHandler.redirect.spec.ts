import { describe, expect, it, jest } from "@jest/globals";
import { EventEmitter } from "node:events";
import type http from "node:http";
import type { IndexDatabase } from "../indexDatabase/indexDatabase.ts";

let view: string | undefined;

jest.unstable_mockModule("../auth/authService.ts", () => ({
  getShareScope: () => ({ filter: {}, description: "Trip Favorites", ...(view ? { view } : {}) }),
  getShareLinkLabel: () => Promise.resolve(null),
}));

const { sharePreviewRequestHandler } = await import("./sharePreviewRequestHandler.ts");

describe("sharePreviewRequestHandler redirect", () => {
  const render = async () => {
    const req = new EventEmitter() as http.IncomingMessage & EventEmitter;
    req.url = "/share?token=t";
    req.headers = { host: "photos.example.com" };

    let body = "";
    const res = {
      writeHead: jest.fn(() => res),
      end: jest.fn((chunk?: string) => {
        if (chunk) body += chunk;
        return res;
      }),
    } as unknown as http.ServerResponse;

    const database = {
      queryFiles: jest.fn(() => Promise.resolve({ items: [], total: 0 })),
      faces: {
        countNamedPeopleForFiles: jest.fn(() => Promise.resolve(new Map())),
      },
    } as unknown as IndexDatabase;

    await sharePreviewRequestHandler(req, res, database);
    return body;
  };

  it("uses a relative app URL so mounted deployments keep their base path", async () => {
    view = undefined;
    const body = await render();
    expect(body).toContain('href="./?token=t"');
    expect(body).toContain('window.location.replace("./?token=t")');
  });

  it("opens the view the link was shared from, without naming it to link previews", async () => {
    view = "/2024/trip?q=beach+day&sort=rating%3Adesc";
    const body = await render();
    expect(body).toContain(
      'window.location.replace("./2024/trip?token=t&q=beach+day&sort=rating%3Adesc")',
    );
    expect(body).toContain('<meta property="og:url" content="http://photos.example.com/share?token=t" />');
    expect(body.slice(0, body.indexOf("</head>"))).not.toContain("beach");
  });

  it("can't be broken out of by a view", async () => {
    view = "/a?q=%3C/script%3E%22%27%3Cimg%20onerror=x%3E";
    const body = await render();
    expect(body.match(/<\/script>/g)).toHaveLength(1);
    expect(body).not.toContain("<img onerror");
  });
});
