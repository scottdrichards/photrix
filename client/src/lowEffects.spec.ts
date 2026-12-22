import { afterEach, describe, expect, it, vi } from "vitest";
import {
  initLowEffects,
  isEmbedded,
  readLowFxParam,
  resolveLowFxRequest,
} from "./lowEffects";

const memoryStore = () => {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
  };
};

const reducedTransparency = (matches: boolean) => {
  const target = Object.assign(new EventTarget(), { matches, media: "" });
  vi.stubGlobal("matchMedia", () => target);
  return target;
};

describe("readLowFxParam", () => {
  it("reads on, off and absent", () => {
    expect(readLowFxParam("?lowfx=1")).toBe(true);
    expect(readLowFxParam("?lowfx")).toBe(true);
    expect(readLowFxParam("?token=x&lowfx=0")).toBe(false);
    expect(readLowFxParam("?lowfx=off")).toBe(false);
    expect(readLowFxParam("?token=x")).toBeNull();
  });
});

describe("resolveLowFxRequest", () => {
  it("keeps ?lowfx=1 for the session and lets ?lowfx=0 clear it", () => {
    const store = memoryStore();
    expect(resolveLowFxRequest("", store)).toBe(false);
    expect(resolveLowFxRequest("?lowfx=1", store)).toBe(true);
    expect(resolveLowFxRequest("?folder=2024", store)).toBe(true);
    expect(resolveLowFxRequest("?lowfx=0", store)).toBe(false);
    expect(resolveLowFxRequest("", store)).toBe(false);
  });

  it("still honours the query when storage is unavailable", () => {
    const broken = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
      removeItem: () => {
        throw new Error("blocked");
      },
    };
    expect(resolveLowFxRequest("?lowfx=1", broken)).toBe(true);
    expect(resolveLowFxRequest("", broken)).toBe(false);
    expect(resolveLowFxRequest("", null)).toBe(false);
  });
});

describe("isEmbedded", () => {
  it("is false at the top level and true in a frame", () => {
    const top = {} as Window;
    expect(isEmbedded({ self: top, top } as unknown as Window)).toBe(false);
    expect(isEmbedded({ self: {}, top } as unknown as Window)).toBe(true);
  });

  it("treats a cross-origin parent that throws as a frame", () => {
    const win = {
      self: {},
      get top(): Window {
        throw new DOMException("cross-origin", "SecurityError");
      },
    };
    expect(isEmbedded(win as unknown as Window)).toBe(true);
  });
});

describe("initLowEffects", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    window.sessionStorage.clear();
    window.history.replaceState(null, "", "/");
    delete document.documentElement.dataset.lowfx;
  });

  it("leaves a top-level page alone", () => {
    reducedTransparency(false);
    const stop = initLowEffects();
    expect(document.documentElement.dataset.lowfx).toBeUndefined();
    stop();
  });

  it("turns on for ?lowfx=1 and keeps it after the query is gone", () => {
    reducedTransparency(false);
    window.history.replaceState(null, "", "/?lowfx=1");
    initLowEffects()();
    window.history.replaceState(null, "", "/?folder=2024");
    const stop = initLowEffects();
    expect(document.documentElement.dataset.lowfx).toBe("");
    stop();
    expect(document.documentElement.dataset.lowfx).toBeUndefined();
  });

  it("follows prefers-reduced-transparency", () => {
    const query = reducedTransparency(true);
    const stop = initLowEffects();
    expect(document.documentElement.dataset.lowfx).toBe("");
    query.matches = false;
    query.dispatchEvent(new Event("change"));
    expect(document.documentElement.dataset.lowfx).toBeUndefined();
    stop();
  });

  it("turns on inside an iframe", () => {
    reducedTransparency(false);
    vi.spyOn(window, "top", "get").mockReturnValue({} as Window);
    const stop = initLowEffects();
    expect(document.documentElement.dataset.lowfx).toBe("");
    stop();
    vi.restoreAllMocks();
  });
});
