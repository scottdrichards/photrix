import { afterEach, describe, expect, it, jest } from "@jest/globals";
import type http from "node:http";
import type { IndexDatabase } from "../indexDatabase/indexDatabase.ts";
import { overrideConfig } from "../config/config.fixture.ts";

// A short search budget keeps the "slow worker" tests fast.
overrideConfig({ PHOTRIX_SEARCH_TIMEOUT_MS: "200" });

afterEach(() => {
  jest.resetModules();
  jest.restoreAllMocks();
});

const createJsonResponse = () => {
  let status = 0;
  let body = "";
  const res = {
    writeHead: jest.fn((code: number) => {
      status = code;
      return res;
    }),
    end: jest.fn((chunk?: string) => {
      if (chunk) body += chunk;
      return res;
    }),
  } as unknown as http.ServerResponse;
  return { res, getStatus: () => status, getJson: () => JSON.parse(body) };
};

const makeReq = (q: string, limit?: number, offset?: number) =>
  ({
    url:
      `/api/search?q=${encodeURIComponent(q)}${limit ? `&limit=${limit}` : ""}` +
      (offset ? `&offset=${offset}` : ""),
    headers: { host: "localhost" },
  }) as unknown as http.IncomingMessage & Required<Pick<http.IncomingMessage, "url">>;

const transcriptRow = {
  folder: "/trip/",
  fileName: "clip.mp4",
  mimeType: "video/mp4",
  similarity: 0.6,
};

type ModelState = "ready" | "loading" | "cold" | "unavailable";

const loadHandler = async (mocks: {
  embedText?: () => Promise<Float32Array>;
  embedTextWithClap?: () => Promise<Float32Array>;
  imageState?: ModelState;
  audioState?: ModelState;
}) => {
  jest.unstable_mockModule("../imageAnalysis/imageAnalysisWorker.ts", () => ({
    embedText: mocks.embedText ?? (async () => new Float32Array([1])),
    getImageSearchModelState: () => mocks.imageState ?? "ready",
    getImageSearchModelLoad: () => ({}),
  }));
  jest.unstable_mockModule("../audioProcessing/clapWorker.ts", () => ({
    embedTextWithClap: mocks.embedTextWithClap ?? (async () => new Float32Array([1])),
    getAudioSearchModelState: () => mocks.audioState ?? "ready",
    getAudioSearchModelLoad: () => ({}),
  }));
  const { searchRequestHandler } = await import("./searchRequestHandler.ts");
  return searchRequestHandler;
};

describe("searchRequestHandler resilience", () => {
  it("returns transcript results promptly when the image-embed worker hangs", async () => {
    const handler = await loadHandler({
      // Never resolves — simulates a wedged/CPU-starved CLIP worker.
      embedText: () => new Promise<Float32Array>(() => {}),
      embedTextWithClap: () => new Promise<Float32Array>(() => {}),
    });

    const database = {
      analysis: {
        semanticSearch: jest.fn(async () => []),
        audioSemanticSearch: jest.fn(async () => []),
        audioTranscriptSearch: jest.fn(async () => [transcriptRow]),
        metadataSearch: jest.fn(async () => []),
        captionSearch: jest.fn(async () => []),
        pathSearch: jest.fn(async () => []),
      },
    } as unknown as IndexDatabase;

    const { res, getStatus, getJson } = createJsonResponse();
    const start = Date.now();
    await handler(makeReq("disney"), res, { database });

    expect(Date.now() - start).toBeLessThan(2_000);
    expect(getStatus()).toBe(200);
    const body = getJson();
    expect(body.total).toBe(1);
    expect(body.items[0].fileName).toBe("clip.mp4");
  });

  it("returns 200 with partial results when both embed workers fail but transcript matches", async () => {
    const handler = await loadHandler({
      embedText: async () => {
        throw new Error("clip down");
      },
      embedTextWithClap: async () => {
        throw new Error("clap down");
      },
    });

    const database = {
      analysis: {
        semanticSearch: jest.fn(async () => []),
        audioSemanticSearch: jest.fn(async () => []),
        audioTranscriptSearch: jest.fn(async () => [transcriptRow]),
        metadataSearch: jest.fn(async () => []),
        captionSearch: jest.fn(async () => []),
        pathSearch: jest.fn(async () => []),
      },
    } as unknown as IndexDatabase;

    const { res, getStatus, getJson } = createJsonResponse();
    await handler(makeReq("disney"), res, { database });

    expect(getStatus()).toBe(200);
    expect(getJson().total).toBe(1);
  });

  it("surfaces a name/tag match that no model would find (feedback #183)", async () => {
    const handler = await loadHandler({
      embedText: async () => new Float32Array([1]),
      embedTextWithClap: async () => new Float32Array([1]),
    });
    const tagged = {
      folder: "/old/",
      fileName: "tagged.jpg",
      mimeType: "image/jpeg",
      similarity: 1,
    };
    const database = {
      analysis: {
        semanticSearch: jest.fn(async () => []),
        audioSemanticSearch: jest.fn(async () => []),
        audioTranscriptSearch: jest.fn(async () => []),
        metadataSearch: jest.fn(async () => [tagged]),
        captionSearch: jest.fn(async () => []),
        pathSearch: jest.fn(async () => []),
      },
    } as unknown as IndexDatabase;

    const { res, getStatus, getJson } = createJsonResponse();
    await handler(makeReq("nate shipp"), res, { database });

    expect(getStatus()).toBe(200);
    const body = getJson();
    expect(body.items.map((i: { fileName: string }) => i.fileName)).toEqual(["tagged.jpg"]);
    expect(body.items[0].sources).toEqual(["text"]);
    expect(body.items[0].matchedBy).toEqual(["metadata"]);
  });

  it("fuses caption matches and reports each source's hit count and time", async () => {
    const handler = await loadHandler({});
    const row = (fileName: string) => ({
      folder: "/xmas/",
      fileName,
      mimeType: "image/jpeg",
      similarity: 0.8,
    });
    const database = {
      analysis: {
        semanticSearch: jest.fn(async () => [row("a.jpg"), row("b.jpg")]),
        audioSemanticSearch: jest.fn(async () => []),
        audioTranscriptSearch: jest.fn(async () => []),
        metadataSearch: jest.fn(async () => []),
        captionSearch: jest.fn(async () => [row("b.jpg"), row("c.jpg")]),
        pathSearch: jest.fn(async () => []),
      },
    } as unknown as IndexDatabase;

    const { res, getStatus, getJson } = createJsonResponse();
    await handler(makeReq("gingerbread"), res, { database });

    expect(getStatus()).toBe(200);
    const body = getJson();
    const byName = Object.fromEntries(
      body.items.map((i: { fileName: string; sources: string[]; matchedBy: string[] }) => [
        i.fileName,
        [i.sources, i.matchedBy],
      ]),
    );
    expect(byName["b.jpg"]).toEqual([["semantic", "text"], ["image", "caption"]]);
    expect(byName["c.jpg"]).toEqual([["text"], ["caption"]]);
    // One outcome per kind; the searches behind it are its parts.
    expect(Object.keys(body.sourceStatus).sort()).toEqual(["semantic", "text"]);
    expect(body.sourceStatus.text).toMatchObject({ status: "ok", count: 2 });
    expect(body.sourceStatus.text.parts.caption).toMatchObject({ status: "ok", count: 2 });
    expect(typeof body.sourceStatus.text.parts.caption.ms).toBe("number");
    expect(body.sourceStatus.text.parts.metadata).toMatchObject({ status: "ok", count: 0 });
    expect(body.sourceStatus.semantic).toMatchObject({ status: "ok", count: 2 });
    expect(body.sourceStatus.semantic.parts.image).toMatchObject({ status: "ok", count: 2 });
  });

  it("does not run any text search when text matching is off", async () => {
    const handler = await loadHandler({});
    const captionSearch = jest.fn(async () => []);
    const pathSearch = jest.fn(async () => []);
    const database = {
      analysis: {
        semanticSearch: jest.fn(async () => []),
        audioSemanticSearch: jest.fn(async () => []),
        audioTranscriptSearch: jest.fn(async () => []),
        metadataSearch: jest.fn(async () => []),
        captionSearch,
        pathSearch,
      },
    } as unknown as IndexDatabase;

    const { res, getJson } = createJsonResponse();
    const req = makeReq("gingerbread");
    req.url += "&sources=semantic";
    await handler(req, res, { database });

    expect(captionSearch).not.toHaveBeenCalled();
    expect(pathSearch).not.toHaveBeenCalled();
    expect(getJson().sourceStatus.text).toEqual({ status: "skipped" });
    expect(getJson().sourceStatus.semantic.status).toBe("ok");
  });

  it("finds a file by its folder or file name", async () => {
    const handler = await loadHandler({});
    const inFolder = {
      folder: "/2019/Gingerbread house/",
      fileName: "IMG_0001.jpg",
      mimeType: "image/jpeg",
      similarity: 0.8,
    };
    const pathSearch = jest.fn(async () => [inFolder]);
    const database = {
      analysis: {
        semanticSearch: jest.fn(async () => []),
        audioSemanticSearch: jest.fn(async () => []),
        audioTranscriptSearch: jest.fn(async () => []),
        metadataSearch: jest.fn(async () => []),
        captionSearch: jest.fn(async () => []),
        pathSearch,
      },
    } as unknown as IndexDatabase;

    const { res, getJson } = createJsonResponse();
    await handler(makeReq("gingerbread"), res, { database });

    expect(pathSearch).toHaveBeenCalledWith("gingerbread", expect.anything(), expect.any(Number));
    const body = getJson();
    expect(body.items[0]).toMatchObject({
      fileName: "IMG_0001.jpg",
      sources: ["text"],
      matchedBy: ["path"],
    });
    expect(body.sourceStatus.text.parts.path).toMatchObject({ status: "ok", count: 1 });
  });

  it.each([
    ["image", "semantic"],
    ["audio", "semantic"],
    ["image,audio", "semantic"],
    ["transcript", "text"],
    ["caption", "text"],
    ["labels", "text"],
    ["metadata,caption", "text"],
  ])("maps the legacy `sources=%s` onto %s matching", async (legacy, kind) => {
    const handler = await loadHandler({});
    const semanticSearch = jest.fn(async () => []);
    const captionSearch = jest.fn(async () => []);
    const database = {
      analysis: {
        semanticSearch,
        audioSemanticSearch: jest.fn(async () => []),
        audioTranscriptSearch: jest.fn(async () => []),
        metadataSearch: jest.fn(async () => []),
        captionSearch,
        pathSearch: jest.fn(async () => []),
      },
    } as unknown as IndexDatabase;

    const { res, getStatus, getJson } = createJsonResponse();
    const req = makeReq("beach");
    req.url += `&sources=${legacy}`;
    await handler(req, res, { database });

    expect(getStatus()).toBe(200);
    const { sourceStatus } = getJson();
    const other = kind === "semantic" ? "text" : "semantic";
    expect(sourceStatus[kind].status).toBe("ok");
    expect(sourceStatus[other]).toEqual({ status: "skipped" });
    expect(semanticSearch).toHaveBeenCalledTimes(kind === "semantic" ? 1 : 0);
    expect(captionSearch).toHaveBeenCalledTimes(kind === "text" ? 1 : 0);
  });

  it("runs both kinds for a legacy list that names one of each", async () => {
    const handler = await loadHandler({});
    const database = {
      analysis: {
        semanticSearch: jest.fn(async () => []),
        audioSemanticSearch: jest.fn(async () => []),
        audioTranscriptSearch: jest.fn(async () => []),
        metadataSearch: jest.fn(async () => []),
        captionSearch: jest.fn(async () => []),
        pathSearch: jest.fn(async () => []),
      },
    } as unknown as IndexDatabase;
    const { res, getJson } = createJsonResponse();
    const req = makeReq("beach");
    req.url += "&sources=image,transcript";
    await handler(req, res, { database });
    expect(getJson().sourceStatus.semantic.status).toBe("ok");
    expect(getJson().sourceStatus.text.status).toBe("ok");
  });

  it("keeps a top image hit in the top-N even when transcript matches flood the results", async () => {
    // Transcript matches all carry a flat 0.6 while image cosine is ~0.2, so a
    // raw-magnitude merge would fill every top slot with transcript hits and
    // truncate the image match out. Rank fusion must keep the image hit visible.
    const handler = await loadHandler({
      embedTextWithClap: async () => {
        throw new Error("clap down");
      },
    });

    const imageHit = {
      folder: "/photos/",
      fileName: "castle.jpg",
      mimeType: "image/jpeg",
      similarity: 0.2,
    };
    const transcriptHits = Array.from({ length: 5 }, (_, i) => ({
      folder: "/trip/",
      fileName: `clip${i}.mp4`,
      mimeType: "video/mp4",
      similarity: 0.6,
    }));

    const database = {
      analysis: {
        semanticSearch: jest.fn(async () => [imageHit]),
        audioSemanticSearch: jest.fn(async () => []),
        audioTranscriptSearch: jest.fn(async () => transcriptHits),
        metadataSearch: jest.fn(async () => []),
        captionSearch: jest.fn(async () => []),
        pathSearch: jest.fn(async () => []),
      },
    } as unknown as IndexDatabase;

    const { res, getStatus, getJson } = createJsonResponse();
    await handler(makeReq("castle", 2), res, { database });

    expect(getStatus()).toBe(200);
    const fileNames = getJson().items.map((it: { fileName: string }) => it.fileName);
    expect(fileNames).toContain("castle.jpg");
  });

  it("boosts a file matched by multiple sources above single-source hits", async () => {
    const handler = await loadHandler({});

    const shared = {
      folder: "/a/",
      fileName: "shared.mp4",
      mimeType: "video/mp4",
      similarity: 0.2,
    };
    const imageOnly = {
      folder: "/a/",
      fileName: "image-only.jpg",
      mimeType: "image/jpeg",
      similarity: 0.9,
    };

    const database = {
      analysis: {
        semanticSearch: jest.fn(async () => [imageOnly, shared]),
        audioSemanticSearch: jest.fn(async () => []),
        audioTranscriptSearch: jest.fn(async () => [shared]),
        metadataSearch: jest.fn(async () => []),
        captionSearch: jest.fn(async () => []),
        pathSearch: jest.fn(async () => []),
      },
    } as unknown as IndexDatabase;

    const { res, getStatus, getJson } = createJsonResponse();
    await handler(makeReq("shared"), res, { database });

    expect(getStatus()).toBe(200);
    // shared is rank-2 in image but appears in two sources, so its fused score
    // (1/62 + 1/61) beats image-only's single rank-1 contribution (1/61).
    expect(getJson().items[0].fileName).toBe("shared.mp4");
  });

  it("tags each result with the modalities that matched it", async () => {
    const handler = await loadHandler({});

    const shared = {
      folder: "/a/",
      fileName: "shared.mp4",
      mimeType: "video/mp4",
      similarity: 0.2,
    };
    const imageOnly = {
      folder: "/a/",
      fileName: "image-only.jpg",
      mimeType: "image/jpeg",
      similarity: 0.9,
    };

    const database = {
      analysis: {
        semanticSearch: jest.fn(async () => [imageOnly, shared]),
        audioSemanticSearch: jest.fn(async () => []),
        audioTranscriptSearch: jest.fn(async () => [shared]),
        metadataSearch: jest.fn(async () => []),
        captionSearch: jest.fn(async () => []),
        pathSearch: jest.fn(async () => []),
      },
    } as unknown as IndexDatabase;

    const { res, getStatus, getJson } = createJsonResponse();
    await handler(makeReq("shared"), res, { database });

    expect(getStatus()).toBe(200);
    const bySource = Object.fromEntries(
      getJson().items.map((it: { fileName: string; sources: string[] }) => [
        it.fileName,
        it.sources,
      ]),
    );
    expect(bySource["shared.mp4"]).toEqual(["semantic", "text"]);
    expect(bySource["image-only.jpg"]).toEqual(["semantic"]);
  });

  it("runs only the sources named in the `sources` param and skips the rest", async () => {
    const handler = await loadHandler({});

    const transcriptHit = {
      folder: "/a/",
      fileName: "spoken.mp4",
      mimeType: "video/mp4",
      similarity: 0.6,
    };
    const semanticSearch = jest.fn(async () => []);
    const audioSemanticSearch = jest.fn(async () => []);
    const database = {
      analysis: {
        semanticSearch,
        audioSemanticSearch,
        audioTranscriptSearch: jest.fn(async () => [transcriptHit]),
        metadataSearch: jest.fn(async () => []),
        captionSearch: jest.fn(async () => []),
        pathSearch: jest.fn(async () => []),
      },
    } as unknown as IndexDatabase;

    const req = {
      url: `/api/search?q=${encodeURIComponent("hello")}&sources=text&debug=1`,
      headers: { host: "localhost" },
    } as unknown as http.IncomingMessage & Required<Pick<http.IncomingMessage, "url">>;

    const { res, getStatus, getJson } = createJsonResponse();
    await handler(req, res, { database });

    expect(getStatus()).toBe(200);
    // The disabled embedding searches must not even touch their (slow) workers.
    expect(semanticSearch).not.toHaveBeenCalled();
    expect(audioSemanticSearch).not.toHaveBeenCalled();
    const json = getJson();
    expect(json.items.map((it: { fileName: string }) => it.fileName)).toEqual([
      "spoken.mp4",
    ]);
    expect(json._diagnostics.clip).toEqual({ status: "skipped" });
    expect(json._diagnostics.clap).toEqual({ status: "skipped" });
  });

  it("runs the user's new query against the already shared result set", async () => {
    const embedText = jest.fn(async () => new Float32Array([1]));
    const handler = await loadHandler({ embedText });

    const database = {
      analysis: {
        semanticSearch: jest.fn(async () => []),
        audioSemanticSearch: jest.fn(async () => []),
        audioTranscriptSearch: jest.fn(async () => []),
        metadataSearch: jest.fn(async () => []),
        captionSearch: jest.fn(async () => []),
        pathSearch: jest.fn(async () => []),
      },
    } as unknown as IndexDatabase;

    const { res, getStatus } = createJsonResponse();
    await handler(makeReq("beach"), res, {
      database,
      shareScope: {
        filter: { relativePath: ["/albums/sunset.jpg"] },
      },
      shareFilter: { relativePath: ["/albums/sunset.jpg"] },
    });

    expect(getStatus()).toBe(200);
    expect(embedText).toHaveBeenCalledWith("beach");
  });

  it("does not let shared searches enable sources outside the shared scope", async () => {
    const handler = await loadHandler({});
    const semanticSearch = jest.fn(async () => []);
    const audioTranscriptSearch = jest.fn(async () => [transcriptRow]);
    const req = {
      url: `/api/search?q=${encodeURIComponent("hello")}&sources=transcript&debug=1`,
      headers: { host: "localhost" },
    } as unknown as http.IncomingMessage & Required<Pick<http.IncomingMessage, "url">>;
    const database = {
      analysis: {
        semanticSearch,
        audioSemanticSearch: jest.fn(async () => []),
        audioTranscriptSearch,
        metadataSearch: jest.fn(async () => []),
        captionSearch: jest.fn(async () => []),
        pathSearch: jest.fn(async () => []),
      },
    } as unknown as IndexDatabase;

    const { res, getStatus, getJson } = createJsonResponse();
    await handler(req, res, {
      database,
      shareScope: {
        filter: { relativePath: ["/albums/sunset.jpg"] },
        semanticQuery: "sunset",
        // A share minted before the kinds merged names the old source.
        searchSources: ["image"] as unknown as ["semantic"],
      },
      shareFilter: { relativePath: ["/albums/sunset.jpg"] },
    });

    expect(getStatus()).toBe(200);
    expect(audioTranscriptSearch).not.toHaveBeenCalled();
    expect(semanticSearch).not.toHaveBeenCalled();
    const json = getJson();
    expect(json.items).toEqual([]);
    expect(json._diagnostics.clip).toEqual({ status: "skipped" });
    expect(json._diagnostics.transcript).toEqual({ status: "skipped" });
  });

  it("drops low-confidence CLAP audio hits below the relevance floor but keeps confident ones", async () => {
    const handler = await loadHandler({});

    // CLAP cosine sits on a higher scale than CLIP and is not relevance-calibrated
    // across queries, so noise can score ~0.4. Only confident audio (>= floor)
    // should reach the results; a sub-floor "match" is dropped before fusion.
    const noiseVideo = {
      folder: "/a/",
      fileName: "noise.mp4",
      mimeType: "video/mp4",
      similarity: 0.49,
    };
    const confidentVideo = {
      folder: "/a/",
      fileName: "music.mp4",
      mimeType: "video/mp4",
      similarity: 0.58,
    };

    const database = {
      analysis: {
        semanticSearch: jest.fn(async () => []),
        audioSemanticSearch: jest.fn(async () => [confidentVideo, noiseVideo]),
        audioTranscriptSearch: jest.fn(async () => []),
        metadataSearch: jest.fn(async () => []),
        captionSearch: jest.fn(async () => []),
        pathSearch: jest.fn(async () => []),
      },
    } as unknown as IndexDatabase;

    const { res, getStatus, getJson } = createJsonResponse();
    await handler(makeReq("music"), res, { database });

    expect(getStatus()).toBe(200);
    const names = getJson().items.map((i: { fileName: string }) => i.fileName);
    expect(names).toContain("music.mp4");
    expect(names).not.toContain("noise.mp4");
  });

  it("returns 503 only when both embed workers fail and there are no results at all", async () => {
    const handler = await loadHandler({
      embedText: async () => {
        throw new Error("clip down");
      },
      embedTextWithClap: async () => {
        throw new Error("clap down");
      },
    });

    const database = {
      analysis: {
        semanticSearch: jest.fn(async () => []),
        audioSemanticSearch: jest.fn(async () => []),
        audioTranscriptSearch: jest.fn(async () => []),
        metadataSearch: jest.fn(async () => []),
        captionSearch: jest.fn(async () => []),
        pathSearch: jest.fn(async () => []),
      },
    } as unknown as IndexDatabase;

    const { res, getStatus, getJson } = createJsonResponse();
    await handler(makeReq("disney"), res, { database });

    expect(getStatus()).toBe(503);
    expect(getJson().error).toBe("Search workers unavailable");
  });

  it("reorders the relevance-ranked hits by date when sort=date:desc", async () => {
    const handler = await loadHandler({
      embedTextWithClap: async () => {
        throw new Error("clap down");
      },
    });

    // Most relevant first (rank order), but with mixed dates so a date sort must
    // visibly reshuffle them.
    const imageHits = [
      {
        folder: "/a/",
        fileName: "old-top.jpg",
        mimeType: "image/jpeg",
        similarity: 0.9,
        dateTaken: new Date("2020-01-01"),
      },
      {
        folder: "/a/",
        fileName: "new-mid.jpg",
        mimeType: "image/jpeg",
        similarity: 0.5,
        dateTaken: new Date("2024-01-01"),
      },
      {
        folder: "/a/",
        fileName: "mid.jpg",
        mimeType: "image/jpeg",
        similarity: 0.3,
        dateTaken: new Date("2022-01-01"),
      },
    ];

    const database = {
      analysis: {
        semanticSearch: jest.fn(async () => imageHits),
        audioSemanticSearch: jest.fn(async () => []),
        audioTranscriptSearch: jest.fn(async () => []),
        metadataSearch: jest.fn(async () => []),
        captionSearch: jest.fn(async () => []),
        pathSearch: jest.fn(async () => []),
      },
    } as unknown as IndexDatabase;

    const req = {
      url: `/api/search?q=${encodeURIComponent("beach")}&sort=date:desc`,
      headers: { host: "localhost" },
    } as unknown as http.IncomingMessage & Required<Pick<http.IncomingMessage, "url">>;

    const { res, getStatus, getJson } = createJsonResponse();
    await handler(req, res, { database });

    expect(getStatus()).toBe(200);
    expect(getJson().items.map((i: { fileName: string }) => i.fileName)).toEqual([
      "new-mid.jpg",
      "mid.jpg",
      "old-top.jpg",
    ]);
  });

  it("orders by date across pages, not just within each page (feedback #147)", async () => {
    const handler = await loadHandler({
      embedTextWithClap: async () => {
        throw new Error("clap down");
      },
    });

    // Relevance order deliberately disagrees with date order, so sorting each
    // page on its own would put 2021 ahead of 2024 on page one.
    const hit = (fileName: string, similarity: number, date: string) => ({
      folder: "/a/",
      fileName,
      mimeType: "image/jpeg",
      similarity,
      dateTaken: new Date(date),
    });
    const imageHits = [
      hit("2021.jpg", 0.9, "2021-01-01"),
      hit("2020.jpg", 0.8, "2020-01-01"),
      hit("2024.jpg", 0.7, "2024-01-01"),
      hit("2023.jpg", 0.6, "2023-01-01"),
    ];

    const database = {
      analysis: {
        semanticSearch: jest.fn(async () => imageHits),
        audioSemanticSearch: jest.fn(async () => []),
        audioTranscriptSearch: jest.fn(async () => []),
        metadataSearch: jest.fn(async () => []),
        captionSearch: jest.fn(async () => []),
        pathSearch: jest.fn(async () => []),
      },
    } as unknown as IndexDatabase;

    const fetchPage = async (offset: number) => {
      const req = {
        url: `/api/search?q=beach&sort=date:desc&limit=2&offset=${offset}`,
        headers: { host: "localhost" },
      } as unknown as http.IncomingMessage & Required<Pick<http.IncomingMessage, "url">>;
      const { res, getJson } = createJsonResponse();
      await handler(req, res, { database });
      return getJson().items.map((i: { fileName: string }) => i.fileName);
    };

    expect([...(await fetchPage(0)), ...(await fetchPage(2))]).toEqual([
      "2024.jpg",
      "2023.jpg",
      "2021.jpg",
      "2020.jpg",
    ]);
    // Same candidate set for both pages, regardless of offset.
    const limits = (database.analysis.semanticSearch as jest.Mock).mock.calls.map((c) => c[2]);
    expect(new Set(limits).size).toBe(1);
  });

  it("keeps relevance (RRF) order when no sort is given", async () => {
    const handler = await loadHandler({
      embedTextWithClap: async () => {
        throw new Error("clap down");
      },
    });

    const imageHits = [
      {
        folder: "/a/",
        fileName: "old-top.jpg",
        mimeType: "image/jpeg",
        similarity: 0.9,
        dateTaken: new Date("2020-01-01"),
      },
      {
        folder: "/a/",
        fileName: "new-mid.jpg",
        mimeType: "image/jpeg",
        similarity: 0.5,
        dateTaken: new Date("2024-01-01"),
      },
    ];

    const database = {
      analysis: {
        semanticSearch: jest.fn(async () => imageHits),
        audioSemanticSearch: jest.fn(async () => []),
        audioTranscriptSearch: jest.fn(async () => []),
        metadataSearch: jest.fn(async () => []),
        captionSearch: jest.fn(async () => []),
        pathSearch: jest.fn(async () => []),
      },
    } as unknown as IndexDatabase;

    const { res, getStatus, getJson } = createJsonResponse();
    await handler(makeReq("beach"), res, { database });

    expect(getStatus()).toBe(200);
    expect(getJson().items.map((i: { fileName: string }) => i.fileName)).toEqual([
      "old-top.jpg",
      "new-mid.jpg",
    ]);
  });

  it("reports the true candidate count in `total`, not just the page size (feedback #113)", async () => {
    const handler = await loadHandler({});

    // 3 floor-passing hits with a page limit of 2 — `total` must still say 3.
    const imageHits = Array.from({ length: 3 }, (_, i) => ({
      folder: "/photos/",
      fileName: `beach${i}.jpg`,
      mimeType: "image/jpeg",
      similarity: 0.5,
    }));

    const database = {
      analysis: {
        semanticSearch: jest.fn(async () => imageHits),
        audioSemanticSearch: jest.fn(async () => []),
        audioTranscriptSearch: jest.fn(async () => []),
        metadataSearch: jest.fn(async () => []),
        captionSearch: jest.fn(async () => []),
        pathSearch: jest.fn(async () => []),
      },
    } as unknown as IndexDatabase;

    const { res, getStatus, getJson } = createJsonResponse();
    await handler(makeReq("beach", 2), res, { database });

    expect(getStatus()).toBe(200);
    const body = getJson();
    expect(body.items).toHaveLength(2);
    expect(body.total).toBe(3);

    // The per-source query is asked for a much larger candidate set than the
    // page limit, not just `limit` itself — that's what makes `total` above
    // meaningfully more than the page size.
    const requestedLimit = (
      database.analysis.semanticSearch as jest.MockedFunction<typeof database.analysis.semanticSearch>
    ).mock.calls[0][2];
    expect(requestedLimit).toBeGreaterThan(2);
  });

  it("flags `total` as a lower bound when a source filled its candidate window (feedback #202)", async () => {
    const handler = await loadHandler({});
    const makeHits = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        folder: "/photos/",
        fileName: `beach${i}.jpg`,
        mimeType: "image/jpeg",
        similarity: 0.5,
      }));
    const run = async (n: number) => {
      const database = {
        analysis: {
          semanticSearch: jest.fn(async () => makeHits(n)),
          audioSemanticSearch: jest.fn(async () => []),
          audioTranscriptSearch: jest.fn(async () => []),
          metadataSearch: jest.fn(async () => []),
          captionSearch: jest.fn(async () => []),
          pathSearch: jest.fn(async () => []),
        },
      } as unknown as IndexDatabase;
      const { res, getJson } = createJsonResponse();
      await handler(makeReq("beach", 2), res, { database });
      return getJson();
    };
    expect((await run(3)).totalIsLowerBound).toBe(false);
    const capped = await run(500);
    expect(capped.totalIsLowerBound).toBe(true);
    expect(capped.total).toBe(500);
  });

  // Feedback #141: search was hard-capped at `limit` (default 50) with no
  // way to see more -- offset pages into the same ranked candidate set
  // CANDIDATE_LIMIT already computes, rather than re-selecting a new top-N.
  it("pages through results with offset, without repeating or skipping any", async () => {
    const handler = await loadHandler({});

    const imageHits = Array.from({ length: 5 }, (_, i) => ({
      folder: "/photos/",
      fileName: `beach${i}.jpg`,
      mimeType: "image/jpeg",
      // Descending similarity so rank order is deterministic.
      similarity: 0.9 - i * 0.1,
    }));

    const database = {
      analysis: {
        semanticSearch: jest.fn(async () => imageHits),
        audioSemanticSearch: jest.fn(async () => []),
        audioTranscriptSearch: jest.fn(async () => []),
        metadataSearch: jest.fn(async () => []),
        captionSearch: jest.fn(async () => []),
        pathSearch: jest.fn(async () => []),
      },
    } as unknown as IndexDatabase;

    const { res: res1, getJson: getJson1 } = createJsonResponse();
    await handler(makeReq("beach", 2, 0), res1, { database });
    const page1 = getJson1();
    expect(page1.items.map((i: { fileName: string }) => i.fileName)).toEqual([
      "beach0.jpg",
      "beach1.jpg",
    ]);
    expect(page1.total).toBe(5);

    const { res: res2, getJson: getJson2 } = createJsonResponse();
    await handler(makeReq("beach", 2, 2), res2, { database });
    const page2 = getJson2();
    expect(page2.items.map((i: { fileName: string }) => i.fileName)).toEqual([
      "beach2.jpg",
      "beach3.jpg",
    ]);

    const { res: res3, getJson: getJson3 } = createJsonResponse();
    await handler(makeReq("beach", 2, 4), res3, { database });
    const page3 = getJson3();
    expect(page3.items.map((i: { fileName: string }) => i.fileName)).toEqual(["beach4.jpg"]);
  });
});

describe("searchRequestHandler when nothing matches well", () => {
  // Twenty photos that all score about the same: none stands out from the
  // library (mean 0.27, spread 0.01), so none is a real match.
  const flatHits = Array.from({ length: 20 }, (_, i) => ({
    folder: "/photos/",
    fileName: `photo${i}.jpg`,
    mimeType: "image/jpeg",
    similarity: 0.285 - i * 0.0005,
  }));
  const flat = Object.assign([...flatHits], {
    scoreStats: { count: 20, mean: 0.27, std: 0.01 },
  });

  const databaseWith = (overrides: Record<string, unknown> = {}) =>
    ({
      analysis: {
        semanticSearch: jest.fn(async () => flat),
        audioSemanticSearch: jest.fn(async () => []),
        audioTranscriptSearch: jest.fn(async () => []),
        metadataSearch: jest.fn(async () => []),
        captionSearch: jest.fn(async () => []),
        pathSearch: jest.fn(async () => []),
        ...overrides,
      },
    }) as unknown as IndexDatabase;

  it("says so and returns only the closest few", async () => {
    const handler = await loadHandler({});
    const { res, getJson } = createJsonResponse();
    await handler(makeReq("zzqxv purple elephant"), res, { database: databaseWith() });

    const body = getJson();
    expect(body.noGoodMatch).toBe(true);
    expect(body.closestOnly).toBe(true);
    expect(body.items).toHaveLength(8);
    expect(body.total).toBe(8);
    expect(body.items[0].fileName).toBe("photo0.jpg");
  });

  it("returns everything when asked, still flagged", async () => {
    const handler = await loadHandler({});
    const { res, getJson } = createJsonResponse();
    const req = makeReq("zzqxv purple elephant");
    req.url += "&all=1";
    await handler(req, res, { database: databaseWith() });

    const body = getJson();
    expect(body.noGoodMatch).toBe(true);
    expect(body.closestOnly).toBe(false);
    expect(body.total).toBe(20);
  });

  it("is a normal search when a caption matched too", async () => {
    const handler = await loadHandler({});
    const { res, getJson } = createJsonResponse();
    await handler(makeReq("elephant"), res, {
      database: databaseWith({
        captionSearch: jest.fn(async () => [{ ...flatHits[5], similarity: 1 }]),
      }),
    });

    const body = getJson();
    expect(body.noGoodMatch).toBeUndefined();
    expect(body.total).toBe(20);
  });

  it("is a normal search when one photo stands out", async () => {
    const handler = await loadHandler({});
    const standout = Object.assign(
      [{ ...flatHits[0], similarity: 0.33 }, ...flatHits.slice(1)],
      { scoreStats: { count: 20, mean: 0.27, std: 0.01 } },
    );
    const { res, getJson } = createJsonResponse();
    await handler(makeReq("elephant"), res, {
      database: databaseWith({ semanticSearch: jest.fn(async () => standout) }),
    });

    expect(getJson().noGoodMatch).toBeUndefined();
  });
});

describe("searchRequestHandler source status", () => {
  const database = () =>
    ({
      analysis: {
        semanticSearch: jest.fn(async () => []),
        audioSemanticSearch: jest.fn(async () => []),
        audioTranscriptSearch: jest.fn(async () => [transcriptRow]),
        metadataSearch: jest.fn(async () => []),
        captionSearch: jest.fn(async () => []),
        pathSearch: jest.fn(async () => []),
      },
    }) as unknown as IndexDatabase;

  it("reports a source that timed out while its model was cold as 'loading'", async () => {
    const handler = await loadHandler({
      embedText: () => new Promise<Float32Array>(() => {}),
      imageState: "cold",
    });
    const { res, getJson } = createJsonResponse();
    await handler(makeReq("beach"), res, { database: database() });

    const { sourceStatus } = getJson();
    expect(sourceStatus.semantic).toMatchObject({ status: "failed", reason: "loading" });
    expect(sourceStatus.semantic.parts.image).toMatchObject({ status: "failed", reason: "loading" });
    expect(sourceStatus.semantic.parts.audio.status).toBe("ok");
    expect(sourceStatus.text).toMatchObject({ status: "ok", count: 1 });
  });

  it("reports a warm model that was too slow as 'timeout', not 'loading'", async () => {
    const handler = await loadHandler({
      embedText: () => new Promise<Float32Array>(() => {}),
      imageState: "ready",
    });
    const { res, getJson } = createJsonResponse();
    await handler(makeReq("beach"), res, { database: database() });

    expect(getJson().sourceStatus.semantic).toMatchObject({
      status: "failed",
      reason: "timeout",
    });
  });

  it("marks sources left out of the `sources` param as skipped", async () => {
    const handler = await loadHandler({});
    const { res, getJson } = createJsonResponse();
    const req = makeReq("beach");
    req.url += "&sources=text";
    await handler(req, res, { database: database() });

    const { sourceStatus } = getJson();
    expect(sourceStatus.semantic).toEqual({ status: "skipped" });
    expect(sourceStatus.text.status).toBe("ok");
  });

  it("carries the source status on a 503 too", async () => {
    const handler = await loadHandler({
      embedText: () => new Promise<Float32Array>(() => {}),
      embedTextWithClap: () => new Promise<Float32Array>(() => {}),
      imageState: "loading",
      audioState: "cold",
    });
    const empty = {
      analysis: {
        semanticSearch: jest.fn(async () => []),
        audioSemanticSearch: jest.fn(async () => []),
        audioTranscriptSearch: jest.fn(async () => []),
        metadataSearch: jest.fn(async () => []),
        captionSearch: jest.fn(async () => []),
        pathSearch: jest.fn(async () => []),
      },
    } as unknown as IndexDatabase;
    const { res, getStatus, getJson } = createJsonResponse();
    await handler(makeReq("beach"), res, { database: empty });

    expect(getStatus()).toBe(503);
    expect(getJson().sourceStatus.semantic.reason).toBe("loading");
    expect(getJson().sourceStatus.semantic.parts.image.reason).toBe("loading");
    expect(getJson().sourceStatus.semantic.parts.audio.reason).toBe("loading");
  });
});

describe("searchStatusRequestHandler", () => {
  it("reports each kind's model state, and each search's, text always ready", async () => {
    jest.unstable_mockModule("../imageAnalysis/imageAnalysisWorker.ts", () => ({
      embedText: async () => new Float32Array([1]),
      getImageSearchModelState: () => "loading",
      getImageSearchModelLoad: () => ({ loadingForMs: 12_000, lastLoadMs: 38_000 }),
    }));
    jest.unstable_mockModule("../audioProcessing/clapWorker.ts", () => ({
      embedTextWithClap: async () => new Float32Array([1]),
      getAudioSearchModelState: () => "unavailable",
      getAudioSearchModelLoad: () => ({}),
    }));
    const { searchStatusRequestHandler } = await import("./searchSourceStatus.ts");
    const { res, getStatus, getJson } = createJsonResponse();
    searchStatusRequestHandler(res);

    expect(getStatus()).toBe(200);
    expect(getJson()).toEqual({
      // Audio is off on this server, so semantic is as ready as image is.
      sources: { semantic: "loading", text: "ready" },
      parts: {
        image: "loading",
        audio: "unavailable",
        transcript: "ready",
        caption: "ready",
        metadata: "ready",
        path: "ready",
      },
      // Feedback #162: how far along a load is, against the last one.
      loads: { image: { loadingForMs: 12_000, lastLoadMs: 38_000 }, audio: {} },
    });
  });
});

describe("searchRequestHandler error text", () => {
  const throwing = (message: string) => async () => {
    throw new Error(message);
  };
  const search = async (clipError: string) => {
    const handler = await loadHandler({
      embedText: throwing(clipError),
      embedTextWithClap: throwing("clap: /srv/library/model.bin"),
    });
    const failing = throwing("SQLITE_ERROR: /srv/library/index.db");
    const database = {
      analysis: {
        semanticSearch: failing,
        audioSemanticSearch: failing,
        audioTranscriptSearch: failing,
        metadataSearch: failing,
        captionSearch: failing,
        pathSearch: jest.fn(async () => [
          { folder: "/a/", fileName: "beach.jpg", mimeType: "image/jpeg", similarity: 1 },
        ]),
      },
    } as unknown as IndexDatabase;
    return { handler, database };
  };

  it("gives only a coarse reason in the debug diagnostics", async () => {
    const { handler, database } = await search("clip /srv/library timed out after 5000ms");
    const { res, getStatus, getJson } = createJsonResponse();
    const req = makeReq("beach");
    req.url += "&debug=1";
    await handler(req, res, { database });

    expect(getStatus()).toBe(200);
    const { _diagnostics: diagnostics } = getJson();
    expect(diagnostics.metadata).toMatchObject({ status: "rejected", reason: "error" });
    expect(JSON.stringify(diagnostics)).toContain('"reason":"timeout"');
    expect(JSON.stringify(getJson())).not.toMatch(/srv|SQLITE/);
  });

  it("leaves the cause out of a 503", async () => {
    const { handler, database } = await search("clip: /srv/library/model.bin");
    (database.analysis as unknown as { pathSearch: unknown }).pathSearch = async () => [];
    const { res, getStatus, getJson } = createJsonResponse();
    await handler(makeReq("beach"), res, { database });

    expect(getStatus()).toBe(503);
    expect(getJson().error).toBe("Search workers unavailable");
    expect(JSON.stringify(getJson())).not.toMatch(/srv|SQLITE/);
  });
});
