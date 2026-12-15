import { act, renderHook } from "@testing-library/react";
import {
  CONTROLS_AUTO_HIDE_MS,
  useViewerChromeVisibility,
} from "./useViewerChromeVisibility";

const makeVideo = () => {
  const video = document.createElement("video");
  let paused = true;
  Object.defineProperty(video, "paused", { get: () => paused });
  const setPlaying = (playing: boolean) => {
    paused = !playing;
    video.dispatchEvent(new Event(playing ? "playing" : "pause"));
  };
  return { video, setPlaying };
};

describe("useViewerChromeVisibility", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("hides a playing video's controls after a pause in touches, and shows them on a touch or a pause", () => {
    const { video, setPlaying } = makeVideo();
    const { result } = renderHook(() =>
      useViewerChromeVisibility({
        enabled: true,
        photoPath: "c.mp4",
        isVideo: true,
        videoRef: { current: video },
        holdOpen: false,
      }),
    );
    act(() => setPlaying(true));
    act(() => vi.advanceTimersByTime(CONTROLS_AUTO_HIDE_MS - 1));
    expect(result.current.hidden).toBe(false);
    act(() => vi.advanceTimersByTime(1));
    expect(result.current.hidden).toBe(true);

    act(() => result.current.reveal());
    expect(result.current.hidden).toBe(false);
    act(() => vi.advanceTimersByTime(CONTROLS_AUTO_HIDE_MS));
    expect(result.current.hidden).toBe(true);

    act(() => setPlaying(false));
    expect(result.current.hidden).toBe(false);
    act(() => vi.advanceTimersByTime(CONTROLS_AUTO_HIDE_MS * 2));
    expect(result.current.hidden).toBe(false);
  });

  it("keeps them up while the menu is open", () => {
    const { video, setPlaying } = makeVideo();
    const { result, rerender } = renderHook(
      ({ holdOpen }) =>
        useViewerChromeVisibility({
          enabled: true,
          photoPath: "c.mp4",
          isVideo: true,
          videoRef: { current: video },
          holdOpen,
        }),
      { initialProps: { holdOpen: true } },
    );
    act(() => setPlaying(true));
    act(() => vi.advanceTimersByTime(CONTROLS_AUTO_HIDE_MS * 2));
    expect(result.current.hidden).toBe(false);
    rerender({ holdOpen: false });
    act(() => vi.advanceTimersByTime(CONTROLS_AUTO_HIDE_MS));
    expect(result.current.hidden).toBe(true);
  });

  it("toggles on a photo, and never hides on a desktop-sized screen", () => {
    const { result, rerender } = renderHook(
      ({ enabled }) =>
        useViewerChromeVisibility({
          enabled,
          photoPath: "b.jpg",
          isVideo: false,
          videoRef: { current: null },
          holdOpen: false,
        }),
      { initialProps: { enabled: true } },
    );
    act(() => result.current.toggle());
    expect(result.current.hidden).toBe(true);
    act(() => result.current.toggle());
    expect(result.current.hidden).toBe(false);
    act(() => result.current.toggle());
    rerender({ enabled: false });
    expect(result.current.hidden).toBe(false);
  });
});
