import { beforeEach, describe, expect, it, jest } from "@jest/globals";

jest.unstable_mockModule("../shareDescription/ollamaGenerate.ts", () => ({
  getOllamaUrl: () => "http://ollama.test:11434",
  ollamaGenerate: jest.fn(),
}));

const { checkSearchModelOnGpu, forgetGpuCheck, peekGpuCheck, resetGpuGuard, warmSearchModel } =
  await import("./searchModelGpuGuard.ts");

const MODEL = "llama3.2:3b";
const SIZE = 2_300_000_000;
const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);
const EXPIRES = NOW + 30 * 60_000;

type Loaded = { name: string; size: number; size_vram: number; expires_at?: string };
type Call = { url: string; body?: Record<string, unknown> };

/**
 * A stand-in Ollama: `/api/ps` lists `loaded` (or fails), and a load-only
 * `/api/generate` puts `onLoad` into that list.
 */
const mockOllama = ({
  loaded = [] as Loaded[],
  onLoad,
  psFails = false,
}: { loaded?: Loaded[]; onLoad?: Loaded; psFails?: boolean } = {}) => {
  const calls: Call[] = [];
  const fetchFn = jest.fn(async (url: string, init?: { body?: string }) => {
    const body = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    calls.push({ url, body });
    if (url.endsWith("/api/ps")) {
      if (psFails) return new Response("boom", { status: 500 });
      return Response.json({ models: loaded });
    }
    if (url.endsWith("/api/generate")) {
      if (body?.keep_alive === 0) loaded = loaded.filter((entry) => entry.name !== body.model);
      else if (onLoad) loaded = [onLoad];
      return Response.json({ model: body?.model, response: "", done: true });
    }
    return new Response("not found", { status: 404 });
  });
  return { fetch: fetchFn as unknown as typeof fetch, calls };
};

const onGpu: Loaded = {
  name: MODEL,
  size: SIZE,
  size_vram: SIZE,
  expires_at: new Date(EXPIRES).toISOString(),
};
const partial: Loaded = { ...onGpu, size_vram: Math.round(SIZE * 0.6) };
const onCpu: Loaded = { ...onGpu, size_vram: 0 };

const unloads = (calls: Call[]) =>
  calls.filter(({ url, body }) => url.endsWith("/api/generate") && body?.keep_alive === 0);
const prompts = (calls: Call[]) =>
  calls.filter(({ url, body }) => url.endsWith("/api/generate") && body?.keep_alive !== 0);

describe("searchModelGpuGuard", () => {
  let now = NOW;
  const clock = () => now;

  beforeEach(() => {
    resetGpuGuard();
    now = NOW;
  });

  it("passes a model that is all in VRAM, until it expires", async () => {
    const ollama = mockOllama({ loaded: [onGpu] });
    expect(await checkSearchModelOnGpu({ fetch: ollama.fetch, now: clock })).toEqual({
      ok: true,
      expiresAt: EXPIRES,
    });
    expect(unloads(ollama.calls)).toHaveLength(0);

    // Warm requests do not ask again.
    now = EXPIRES - 1;
    expect((await checkSearchModelOnGpu({ fetch: ollama.fetch, now: clock })).ok).toBe(true);
    expect(ollama.calls).toHaveLength(1);
  });

  it("asks again once the cached answer has expired", async () => {
    const ollama = mockOllama({ loaded: [onGpu] });
    await checkSearchModelOnGpu({ fetch: ollama.fetch, now: clock });
    now = EXPIRES + 1;
    await checkSearchModelOnGpu({ fetch: ollama.fetch, now: clock });
    expect(ollama.calls.filter(({ url }) => url.endsWith("/api/ps"))).toHaveLength(2);
  });

  it("asks again after a failed query forgot the answer", async () => {
    const ollama = mockOllama({ loaded: [onGpu] });
    await checkSearchModelOnGpu({ fetch: ollama.fetch, now: clock });
    forgetGpuCheck(MODEL);
    await checkSearchModelOnGpu({ fetch: ollama.fetch, now: clock });
    expect(ollama.calls.filter(({ url }) => url.endsWith("/api/ps"))).toHaveLength(2);
  });

  it.each([
    ["partly offloaded to the CPU", partial],
    ["wholly on the CPU (size_vram 0)", onCpu],
  ])("refuses and unloads a model %s", async (_label, entry) => {
    const ollama = mockOllama({ loaded: [entry] });
    const check = await checkSearchModelOnGpu({ fetch: ollama.fetch, now: clock });
    expect(check).toMatchObject({ ok: false, reason: "not-on-gpu" });
    expect(unloads(ollama.calls)).toEqual([
      { url: "http://ollama.test:11434/api/generate", body: { model: MODEL, keep_alive: 0 } },
    ]);
    expect(prompts(ollama.calls)).toHaveLength(0);

    // Backs off rather than loading it onto the CPU again at once.
    const again = await checkSearchModelOnGpu({ fetch: ollama.fetch, now: clock });
    expect(again).toMatchObject({ ok: false, reason: "not-on-gpu" });
    expect(ollama.calls).toHaveLength(2);
  });

  it("fails closed when /api/ps errors, without unloading", async () => {
    const ollama = mockOllama({ loaded: [onGpu], psFails: true });
    expect(await checkSearchModelOnGpu({ fetch: ollama.fetch, now: clock })).toEqual({
      ok: false,
      reason: "unavailable",
    });
    expect(unloads(ollama.calls)).toHaveLength(0);
    expect(peekGpuCheck(now)).toBeNull();
  });

  it("fails closed when Ollama is unreachable", async () => {
    const fetchFn = jest.fn(() => Promise.reject(new TypeError("fetch failed")));
    const check = await checkSearchModelOnGpu({
      fetch: fetchFn as unknown as typeof fetch,
      now: clock,
    });
    expect(check).toEqual({ ok: false, reason: "unavailable" });
  });

  it("never loads the model inside a search: it starts a warm-up and answers loading", async () => {
    const ollama = mockOllama({ onLoad: onGpu });
    expect(await checkSearchModelOnGpu({ fetch: ollama.fetch, now: clock })).toEqual({
      ok: false,
      reason: "loading",
    });
    // The warm-up runs on: an empty prompt with a keep-alive, then the check.
    await warmSearchModel({ fetch: ollama.fetch, now: clock });
    const [load] = prompts(ollama.calls);
    expect(load.body).toEqual({ model: MODEL, prompt: "", keep_alive: "30m" });
    expect((await checkSearchModelOnGpu({ fetch: ollama.fetch, now: clock })).ok).toBe(true);
  });

  it("shares one warm-up between concurrent callers", async () => {
    const ollama = mockOllama({ onLoad: onGpu });
    const [first, second] = await Promise.all([
      warmSearchModel({ fetch: ollama.fetch, now: clock }),
      warmSearchModel({ fetch: ollama.fetch, now: clock }),
    ]);
    expect(first).toEqual(second);
    expect(prompts(ollama.calls)).toHaveLength(1);
  });

  it("unloads a warm-up that landed off the GPU", async () => {
    const ollama = mockOllama({ onLoad: partial });
    const check = await warmSearchModel({ fetch: ollama.fetch, now: clock });
    expect(check).toMatchObject({ ok: false, reason: "not-on-gpu" });
    expect(unloads(ollama.calls)).toHaveLength(1);
    expect(peekGpuCheck(now)).toMatchObject({ ok: false, reason: "not-on-gpu" });
  });

  it("tries again after the not-on-GPU back-off", async () => {
    const ollama = mockOllama({ onLoad: partial });
    await warmSearchModel({ fetch: ollama.fetch, now: clock });
    now += 5 * 60_000 + 1;
    await warmSearchModel({ fetch: ollama.fetch, now: clock });
    expect(prompts(ollama.calls)).toHaveLength(2);
  });
});
