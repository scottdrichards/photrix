import { describe, expect, it, jest, beforeEach } from "@jest/globals";
import { EventEmitter } from "node:events";
import type http from "node:http";
import type { SearchInterpretation } from "@photrix/filter-contract";
import type { IndexDatabase } from "../indexDatabase/indexDatabase.ts";

// A configured-but-stubbed Ollama: the handler's "no model configured"
// short-circuit keys off this export.
jest.unstable_mockModule("../shareDescription/ollamaGenerate.ts", () => ({
  getOllamaUrl: () => "http://ollama.test:11434",
  ollamaGenerate: jest.fn(),
}));

const interpretSearchQuery = jest.fn<() => Promise<SearchInterpretation>>();
jest.unstable_mockModule("../naturalLanguageSearch/interpretSearchQuery.ts", () => ({
  interpretSearchQuery,
}));

const loadSearchVocabulary = jest.fn(() =>
  Promise.resolve({ people: [], folders: [] }),
);
jest.unstable_mockModule("../naturalLanguageSearch/searchVocabulary.ts", () => ({
  loadSearchVocabulary,
}));

type GpuCheck = import("../naturalLanguageSearch/searchModelGpuGuard.ts").GpuCheck;
const checkSearchModelOnGpu = jest.fn<() => Promise<GpuCheck>>();
const forgetGpuCheck = jest.fn();
const peekGpuCheck = jest.fn<() => GpuCheck | null>();
const warmSearchModel = jest.fn<() => Promise<GpuCheck>>();
jest.unstable_mockModule("../naturalLanguageSearch/searchModelGpuGuard.ts", () => ({
  checkSearchModelOnGpu,
  forgetGpuCheck,
  peekGpuCheck,
  warmSearchModel,
  resetGpuGuard: jest.fn(),
}));

const {
  searchInterpretRequestHandler,
  searchWarmRequestHandler,
  clearSearchInterpretationCache,
} = await import(
  "./searchInterpretRequestHandler.ts"
);

const database = {} as IndexDatabase;

const post = async (body: string) => {
  const req = new EventEmitter() as http.IncomingMessage & EventEmitter;
  req.url = "/api/search/interpret";
  req.method = "POST";
  req.headers = { host: "photos.example.com" };
  (req as unknown as { destroy: () => void }).destroy = () => {};

  let status = 0;
  let payload = "";
  const res = {
    writeHead: jest.fn((code: number) => {
      status = code;
      return res;
    }),
    end: jest.fn((chunk?: string) => {
      if (chunk) payload += chunk;
      return res;
    }),
  } as unknown as http.ServerResponse;

  const pending = searchInterpretRequestHandler(req, res, { database });
  req.emit("data", Buffer.from(body));
  req.emit("end");
  await pending;

  return { status, body: payload ? (JSON.parse(payload) as SearchInterpretation) : null };
};

const interpretation: SearchInterpretation = {
  interpreted: true,
  query: "photos of Sarah",
  filter: { faceClusterFilter: ["person-12"] },
  chips: [{ field: "faceClusterFilter", label: "Sarah", value: "person-12" }],
  ignored: [],
};

describe("searchInterpretRequestHandler", () => {
  beforeEach(() => {
    clearSearchInterpretationCache();
    interpretSearchQuery.mockReset();
    interpretSearchQuery.mockResolvedValue(interpretation);
    checkSearchModelOnGpu.mockReset();
    checkSearchModelOnGpu.mockResolvedValue({ ok: true, expiresAt: Date.now() + 60_000 });
    forgetGpuCheck.mockReset();
  });

  it("returns the interpretation for a query", async () => {
    const { status, body } = await post(JSON.stringify({ q: "photos of Sarah" }));
    expect(status).toBe(200);
    expect(body).toEqual(interpretation);
  });

  it("serves an identical query from cache instead of re-running the model", async () => {
    await post(JSON.stringify({ q: "photos of Sarah" }));
    await post(JSON.stringify({ q: "  Photos of Sarah  " }));
    expect(interpretSearchQuery).toHaveBeenCalledTimes(1);
  });

  it("runs the model again for a different query", async () => {
    await post(JSON.stringify({ q: "photos of Sarah" }));
    await post(JSON.stringify({ q: "photos of Ben" }));
    expect(interpretSearchQuery).toHaveBeenCalledTimes(2);
  });

  it("answers 200 with no interpretation when the translation throws", async () => {
    interpretSearchQuery.mockRejectedValue(new Error("model exploded"));
    const { status, body } = await post(JSON.stringify({ q: "photos of Sarah" }));
    expect(status).toBe(200);
    expect(body).toEqual({ interpreted: false, reason: "error" });
  });

  it("does not cache a failed interpretation", async () => {
    interpretSearchQuery.mockRejectedValueOnce(new Error("model exploded"));
    await post(JSON.stringify({ q: "photos of Sarah" }));
    const { body } = await post(JSON.stringify({ q: "photos of Sarah" }));
    expect(body).toEqual(interpretation);
  });

  it("does not cache a model that was down or too slow", async () => {
    interpretSearchQuery.mockResolvedValueOnce({ interpreted: false, reason: "unavailable" });
    const first = await post(JSON.stringify({ q: "photos of Sarah" }));
    expect(first.body).toEqual({ interpreted: false, reason: "unavailable" });
    const { body } = await post(JSON.stringify({ q: "photos of Sarah" }));
    expect(body).toEqual(interpretation);
    expect(interpretSearchQuery).toHaveBeenCalledTimes(2);
  });

  it("caches an answer that simply found no filters", async () => {
    interpretSearchQuery.mockResolvedValue({ interpreted: false, reason: "no-filters" });
    await post(JSON.stringify({ q: "sunset" }));
    await post(JSON.stringify({ q: "sunset" }));
    expect(interpretSearchQuery).toHaveBeenCalledTimes(1);
  });

  it.each(["not-on-gpu", "loading", "unavailable"] as const)(
    "does not send the query when the GPU check says %s, and does not cache that",
    async (reason) => {
      checkSearchModelOnGpu.mockResolvedValueOnce({ ok: false, reason });
      const first = await post(JSON.stringify({ q: "photos of Sarah" }));
      expect(first.status).toBe(200);
      expect(first.body).toEqual({ interpreted: false, reason });
      expect(interpretSearchQuery).not.toHaveBeenCalled();

      const { body } = await post(JSON.stringify({ q: "photos of Sarah" }));
      expect(body).toEqual(interpretation);
    },
  );

  it("gives the model what is left of the deadline after the GPU check", async () => {
    await post(JSON.stringify({ q: "photos of Sarah" }));
    const [{ timeoutMs }] = interpretSearchQuery.mock.calls[0] as unknown as [{ timeoutMs: number }];
    expect(timeoutMs).toBeGreaterThanOrEqual(500);
    expect(timeoutMs).toBeLessThanOrEqual(3_000);
  });

  it("re-checks the GPU after the model failed to answer", async () => {
    interpretSearchQuery.mockResolvedValueOnce({ interpreted: false, reason: "unavailable" });
    await post(JSON.stringify({ q: "photos of Sarah" }));
    expect(forgetGpuCheck).toHaveBeenCalledTimes(1);
  });

  it("rejects a body that is not JSON", async () => {
    const { status } = await post("not json");
    expect(status).toBe(400);
  });

  it("short-circuits an empty query without touching the model", async () => {
    const { status, body } = await post(JSON.stringify({ q: "   " }));
    expect(status).toBe(200);
    expect(body).toEqual({ interpreted: false, reason: "empty-query" });
    expect(interpretSearchQuery).not.toHaveBeenCalled();
  });
});

describe("searchWarmRequestHandler", () => {
  const warm = () => {
    let payload = "";
    const res = {
      writeHead: jest.fn(() => res),
      end: jest.fn((chunk?: string) => {
        if (chunk) payload += chunk;
        return res;
      }),
    } as unknown as http.ServerResponse;
    searchWarmRequestHandler(res);
    return JSON.parse(payload) as unknown;
  };

  beforeEach(() => {
    peekGpuCheck.mockReset();
    warmSearchModel.mockReset();
    warmSearchModel.mockResolvedValue({ ok: true, expiresAt: 1 });
  });

  it("starts a load in the background and answers at once", () => {
    peekGpuCheck.mockReturnValue(null);
    expect(warm()).toEqual({ state: "loading" });
    expect(warmSearchModel).toHaveBeenCalledTimes(1);
  });

  it("reports a model already on the GPU without loading it again", () => {
    peekGpuCheck.mockReturnValue({ ok: true, expiresAt: 1234 });
    expect(warm()).toEqual({ state: "ready", expiresAt: 1234 });
    expect(warmSearchModel).not.toHaveBeenCalled();
  });

  it("reports a model that would not fit on the GPU", () => {
    peekGpuCheck.mockReturnValue({ ok: false, reason: "not-on-gpu", retryAt: 99 });
    expect(warm()).toEqual({ state: "not-on-gpu", retryAt: 99 });
    expect(warmSearchModel).not.toHaveBeenCalled();
  });
});
