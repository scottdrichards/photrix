import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { overrideConfig } from "../config/config.fixture.ts";
import {
  availableUploadMbps,
  committedUploadMbps,
  noteStream,
  resetUploadBudget,
  streamKey,
} from "./uploadBudget.ts";

beforeEach(() => {
  resetUploadBudget();
  overrideConfig({ PHOTRIX_UPLOAD_BUDGET_MBPS: "20" });
});

afterEach(() => {
  jest.useRealTimers();
  overrideConfig({ PHOTRIX_UPLOAD_BUDGET_MBPS: undefined });
});

describe("the shared upload budget", () => {
  it("leaves a new viewer what the other streams don't use", () => {
    noteStream(streamKey("203.0.113.1", "a.mp4"), 5);
    noteStream(streamKey("203.0.113.2", "b.mp4"), 6);
    expect(availableUploadMbps(streamKey("203.0.113.3", "c.mp4"), true)).toBe(9);
  });

  it("doesn't count a viewer's own stream against them", () => {
    const own = streamKey("203.0.113.1", "a.mp4");
    noteStream(own, 15);
    expect(availableUploadMbps(own, true)).toBe(20);
  });

  it("counts a stream at its latest rate, once, however many requests it makes", () => {
    const key = streamKey("203.0.113.1", "a.mp4");
    noteStream(key, 2.5)();
    noteStream(key, 5)();
    noteStream(key, 5);
    expect(committedUploadMbps()).toBe(5);
  });

  it("forgets a stream 30 s after its last request ends, not while one is open", () => {
    jest.useFakeTimers();
    const end = noteStream(streamKey("203.0.113.1", "a.mp4"), 8);
    jest.advanceTimersByTime(60_000);
    expect(committedUploadMbps()).toBe(8); // a long direct-play response, still open
    end();
    jest.advanceTimersByTime(29_000);
    expect(committedUploadMbps()).toBe(8); // an HLS player on a full buffer
    jest.advanceTimersByTime(2_000);
    expect(committedUploadMbps()).toBe(0);
  });

  it("never goes below zero when the link is oversubscribed", () => {
    noteStream(streamKey("203.0.113.1", "a.mp4"), 30);
    expect(availableUploadMbps(streamKey("203.0.113.2", "b.mp4"), true)).toBe(0);
  });

  it("doesn't apply on the local network or with the budget off", () => {
    noteStream(streamKey("203.0.113.1", "a.mp4"), 30);
    expect(availableUploadMbps(streamKey("192.168.1.5", "b.mp4"), false)).toBeNull();
    overrideConfig({ PHOTRIX_UPLOAD_BUDGET_MBPS: "0" });
    expect(availableUploadMbps(streamKey("203.0.113.2", "b.mp4"), true)).toBeNull();
  });
});
