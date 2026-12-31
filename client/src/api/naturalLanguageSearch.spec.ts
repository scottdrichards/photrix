import type { SearchInterpretation } from "@photrix/filter-contract";

const fetchJsonOrThrow = vi.hoisted(() => vi.fn());
vi.mock("./http", () => ({ fetchJsonOrThrow }));
vi.mock("../logFailure", () => ({ logFailure: () => () => {} }));

const {
  INTERPRET_COOLDOWN_MS,
  INTERPRET_TIMEOUT_MS,
  interpretSearchQuery,
  resetInterpretState,
  WARM_RETRY_MS,
  warmSearchModel,
} = await import("./naturalLanguageSearch");

const interpreted: SearchInterpretation = {
  interpreted: true,
  query: "Sarah 2019",
  filter: { faceClusterFilter: ["person-12"] },
  chips: [{ field: "faceClusterFilter", label: "Sarah", value: "person-12" }],
  ignored: [],
};

const timeoutError = () => new DOMException("signal timed out", "TimeoutError");

describe("interpretSearchQuery", () => {
  beforeEach(() => {
    resetInterpretState();
    fetchJsonOrThrow.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("gives a model that has to load time to answer, but not forever", async () => {
    // The server's own limits: 8 s for the load, then 3 s for the answer.
    expect(INTERPRET_TIMEOUT_MS).toBeGreaterThan(11_000);
    expect(INTERPRET_TIMEOUT_MS).toBeLessThanOrEqual(15_000);
    fetchJsonOrThrow.mockResolvedValue(interpreted);
    await interpretSearchQuery("Sarah 2019");
    const init = fetchJsonOrThrow.mock.calls[0]?.[2] as RequestInit;
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("reports a client-side timeout as such, not as a generic error", async () => {
    fetchJsonOrThrow.mockRejectedValue(timeoutError());
    expect(await interpretSearchQuery("Sarah 2019")).toEqual({
      interpreted: false,
      reason: "timeout",
    });
  });

  it("reports a failed request as a network problem", async () => {
    fetchJsonOrThrow.mockRejectedValue(new TypeError("Failed to fetch"));
    expect(await interpretSearchQuery("Sarah 2019")).toEqual({
      interpreted: false,
      reason: "network",
    });
  });

  it("after the model failed, skips waiting for it and probes in the background", async () => {
    vi.useFakeTimers();
    fetchJsonOrThrow.mockRejectedValueOnce(timeoutError());
    await interpretSearchQuery("first");

    // The next search does not wait: it answers at once...
    let probe!: (value: SearchInterpretation) => void;
    fetchJsonOrThrow.mockReturnValueOnce(
      new Promise<SearchInterpretation>((resolve) => {
        probe = resolve;
      }),
    );
    expect(await interpretSearchQuery("Sarah 2019")).toEqual({
      interpreted: false,
      reason: "skipped",
    });
    // ...but still asks, so a recovered model is noticed.
    expect(fetchJsonOrThrow).toHaveBeenCalledTimes(2);
    probe(interpreted);
    await vi.runAllTimersAsync();

    // The probe's answer is cached and the skipping is over.
    expect(await interpretSearchQuery("Sarah 2019")).toEqual(interpreted);
    fetchJsonOrThrow.mockResolvedValueOnce({ interpreted: false, reason: "no-filters" });
    expect(await interpretSearchQuery("sunset")).toEqual({
      interpreted: false,
      reason: "no-filters",
    });
  });

  it("waits for the model on the next search when it was only still loading", async () => {
    fetchJsonOrThrow.mockResolvedValueOnce({ interpreted: false, reason: "loading" });
    expect(await interpretSearchQuery("first")).toEqual({ interpreted: false, reason: "loading" });
    fetchJsonOrThrow.mockResolvedValueOnce(interpreted);
    expect(await interpretSearchQuery("Sarah 2019")).toEqual(interpreted);
  });

  it("stops skipping once the cooldown has passed", async () => {
    vi.useFakeTimers();
    fetchJsonOrThrow.mockResolvedValueOnce({ interpreted: false, reason: "unavailable" });
    await interpretSearchQuery("first");
    fetchJsonOrThrow.mockResolvedValue({ interpreted: false, reason: "unavailable" });
    expect((await interpretSearchQuery("second")).interpreted).toBe(false);
    expect(await interpretSearchQuery("third")).toEqual({
      interpreted: false,
      reason: "skipped",
    });

    vi.setSystemTime(Date.now() + INTERPRET_COOLDOWN_MS + 1);
    fetchJsonOrThrow.mockResolvedValueOnce(interpreted);
    expect(await interpretSearchQuery("Sarah 2019")).toEqual(interpreted);
  });

  it("does not cache a model that was unavailable, but does cache 'no filters'", async () => {
    fetchJsonOrThrow.mockResolvedValueOnce({ interpreted: false, reason: "no-filters" });
    await interpretSearchQuery("sunset");
    await interpretSearchQuery("sunset");
    expect(fetchJsonOrThrow).toHaveBeenCalledTimes(1);

    fetchJsonOrThrow.mockResolvedValueOnce({ interpreted: false, reason: "unavailable" });
    await interpretSearchQuery("beach");
    // Not served from the cache: the same query asks again (in the background,
    // as the model just failed).
    fetchJsonOrThrow.mockResolvedValueOnce(interpreted);
    expect(await interpretSearchQuery("beach")).toEqual({
      interpreted: false,
      reason: "skipped",
    });
    expect(fetchJsonOrThrow).toHaveBeenCalledTimes(3);
  });
});

describe("warmSearchModel", () => {
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  beforeEach(() => {
    resetInterpretState();
    fetchJsonOrThrow.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("warms again well before the model is due to unload, as it may have been evicted", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const expiresAt = Date.now() + 30 * 60_000;
    fetchJsonOrThrow.mockResolvedValue({ state: "ready", expiresAt });
    warmSearchModel();
    warmSearchModel();
    await flush();
    warmSearchModel();
    expect(fetchJsonOrThrow).toHaveBeenCalledTimes(1);
    expect(fetchJsonOrThrow.mock.calls[0]?.[0]).toBe("/api/search/warm");

    vi.setSystemTime(Date.now() + WARM_RETRY_MS + 1);
    warmSearchModel();
    expect(fetchJsonOrThrow).toHaveBeenCalledTimes(2);
  });

  it("retries a model that is still loading after a short wait", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    fetchJsonOrThrow.mockResolvedValue({ state: "loading" });
    warmSearchModel();
    await flush();
    warmSearchModel();
    expect(fetchJsonOrThrow).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + WARM_RETRY_MS + 1);
    warmSearchModel();
    expect(fetchJsonOrThrow).toHaveBeenCalledTimes(2);
  });

  it("stops asking a server with no model set up", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    fetchJsonOrThrow.mockResolvedValue({ state: "disabled" });
    warmSearchModel();
    await flush();
    vi.setSystemTime(Date.now() + 24 * 60 * 60_000);
    warmSearchModel();
    expect(fetchJsonOrThrow).toHaveBeenCalledTimes(1);
  });

  it("never throws when the request fails", async () => {
    fetchJsonOrThrow.mockRejectedValue(new TypeError("Failed to fetch"));
    expect(() => warmSearchModel()).not.toThrow();
    await flush();
  });
});
