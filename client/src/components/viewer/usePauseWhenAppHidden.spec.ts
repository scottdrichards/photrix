import { renderHook } from "@testing-library/react";
import { usePauseWhenAppHidden } from "./usePauseWhenAppHidden";

const setVisibility = (state: DocumentVisibilityState) =>
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });

const playingVideo = () => {
  const video = document.createElement("video");
  document.body.append(video);
  let paused = false;
  Object.defineProperty(video, "paused", { configurable: true, get: () => paused });
  video.pause = vi.fn(() => {
    paused = true;
  });
  return video;
};

describe("usePauseWhenAppHidden", () => {
  afterEach(() => {
    setVisibility("visible");
    Object.defineProperty(document, "pictureInPictureElement", { configurable: true, value: null });
    document.body.innerHTML = "";
  });

  it("pauses the video when the app goes out of sight", () => {
    const video = playingVideo();
    renderHook(() => usePauseWhenAppHidden({ current: video }));

    setVisibility("hidden");
    document.dispatchEvent(new Event("visibilitychange"));

    expect(video.pause).toHaveBeenCalledTimes(1);
  });

  it("pauses on pagehide, and stops playback that starts while the app is away", () => {
    const video = playingVideo();
    renderHook(() => usePauseWhenAppHidden({ current: video }));

    window.dispatchEvent(new Event("pagehide"));
    expect(video.pause).toHaveBeenCalledTimes(1);

    setVisibility("hidden");
    video.dispatchEvent(new Event("play"));
    expect(video.pause).toHaveBeenCalledTimes(2);
  });

  it("leaves a picture-in-picture video playing", () => {
    const video = playingVideo();
    Object.defineProperty(document, "pictureInPictureElement", { configurable: true, value: video });
    renderHook(() => usePauseWhenAppHidden({ current: video }));

    setVisibility("hidden");
    document.dispatchEvent(new Event("visibilitychange"));

    expect(video.pause).not.toHaveBeenCalled();
  });
});
