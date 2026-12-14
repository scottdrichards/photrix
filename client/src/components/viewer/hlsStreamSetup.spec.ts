import Hls from "hls.js";
import { describe, expect, it, vi } from "vitest";
import { attachHlsErrorRecovery, responseOf } from "./hlsStreamSetup";

type Handler = (event: string, data: unknown) => void;

const fakeHls = () => {
  const handlers = new Map<string, Handler[]>();
  const hls = {
    on: (event: string, handler: Handler) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    startLoad: vi.fn(),
    recoverMediaError: vi.fn(),
  };
  const emit = (event: string, data: unknown = {}) =>
    handlers.get(event)?.forEach((handler) => handler(event, data));
  return { hls, emit };
};

const fatal = (type: string, details = "fragLoadTimeOut") => ({
  fatal: true,
  type,
  details,
});

describe("attachHlsErrorRecovery", () => {
  it("retries a fatal network error twice, then gives up", () => {
    const { hls, emit } = fakeHls();
    const onUnrecoverable = vi.fn();
    attachHlsErrorRecovery(hls as unknown as Hls, onUnrecoverable);

    emit(Hls.Events.ERROR, fatal(Hls.ErrorTypes.NETWORK_ERROR));
    emit(Hls.Events.ERROR, fatal(Hls.ErrorTypes.NETWORK_ERROR));
    expect(hls.startLoad).toHaveBeenCalledTimes(2);
    expect(onUnrecoverable).not.toHaveBeenCalled();

    emit(Hls.Events.ERROR, fatal(Hls.ErrorTypes.NETWORK_ERROR));
    expect(onUnrecoverable).toHaveBeenCalledWith("fragLoadTimeOut");
  });

  it("gives a stream that recovered the full budget again", () => {
    const { hls, emit } = fakeHls();
    const onUnrecoverable = vi.fn();
    attachHlsErrorRecovery(hls as unknown as Hls, onUnrecoverable);

    emit(Hls.Events.ERROR, fatal(Hls.ErrorTypes.NETWORK_ERROR));
    emit(Hls.Events.ERROR, fatal(Hls.ErrorTypes.NETWORK_ERROR));
    emit(Hls.Events.FRAG_LOADED);
    emit(Hls.Events.ERROR, fatal(Hls.ErrorTypes.NETWORK_ERROR));
    expect(hls.startLoad).toHaveBeenCalledTimes(3);
    expect(onUnrecoverable).not.toHaveBeenCalled();
  });

  it("recovers media errors separately and ignores non-fatal ones", () => {
    const { hls, emit } = fakeHls();
    const onUnrecoverable = vi.fn();
    attachHlsErrorRecovery(hls as unknown as Hls, onUnrecoverable);

    emit(Hls.Events.ERROR, {
      fatal: false,
      type: Hls.ErrorTypes.MEDIA_ERROR,
      details: "x",
    });
    emit(Hls.Events.ERROR, fatal(Hls.ErrorTypes.MEDIA_ERROR));
    expect(hls.recoverMediaError).toHaveBeenCalledTimes(1);
    expect(onUnrecoverable).not.toHaveBeenCalled();
  });
});

describe("responseOf", () => {
  it("accepts the XMLHttpRequest itself or an { xhr } wrapper", () => {
    const xhr = { getResponseHeader: () => null } as unknown as XMLHttpRequest;
    expect(responseOf(xhr)).toBe(xhr);
    expect(responseOf({ xhr })).toBe(xhr);
    expect(responseOf(null)).toBeUndefined();
  });
});
