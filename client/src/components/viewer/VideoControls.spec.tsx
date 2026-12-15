import { act, fireEvent, render, screen } from "@testing-library/react";
import { createRef, type ComponentProps } from "react";
import { VideoControls } from "./VideoControls";

const setup = (overrides: Partial<ComponentProps<typeof VideoControls>> = {}) => {
  const videoRef = createRef<HTMLVideoElement>();
  const chooseLevel = vi.fn();
  const setShowCaptions = vi.fn();
  const setShowTranscriptSearch = vi.fn();
  const props: ComponentProps<typeof VideoControls> = {
    videoRef,
    path: "a/clip.mp4",
    durationHint: 90,
    video: {
      videoStatus: "hls",
      hlsLevels: [
        { index: 0, height: 480 },
        { index: 1, height: 1080 },
      ],
      manualLevel: -1,
      activeLevelHeight: 1080,
      chooseLevel,
    },
    transcript: {
      transcriptTrackUrl: "blob:captions",
      transcriptSegments: [{ start: 0, end: 1, text: "hello" }],
      showCaptions: false,
      setShowCaptions,
      showTranscriptSearch: false,
      setShowTranscriptSearch,
    } as unknown as ComponentProps<typeof VideoControls>["transcript"],
    phase: "playing",
    hidden: false,
    onMenuOpenChange: vi.fn(),
    ...overrides,
  };
  render(
    <div>
      <video ref={videoRef}>
        <track kind="captions" />
      </video>
      <VideoControls {...props} />
    </div>,
  );
  const el = videoRef.current!;
  return { ...props, el, chooseLevel, setShowCaptions, setShowTranscriptSearch };
};

const openSettings = () =>
  fireEvent.click(screen.getByRole("button", { name: "Settings" }));

describe("VideoControls", () => {
  it("puts quality, captions, caption search and speed in the player's settings menu", () => {
    const { onMenuOpenChange } = setup();
    openSettings();
    const menu = screen.getByRole("menu", { name: "Settings" });
    expect(
      [...menu.querySelectorAll("[role^=menuitem]")].map((item) => item.textContent),
    ).toEqual(["QualityAuto (1080p)", "CaptionsOff", "Find in captions", "SpeedNormal"]);
    expect(onMenuOpenChange).toHaveBeenLastCalledWith(true);
  });

  it("picks a quality on its own page", () => {
    const { chooseLevel } = setup();
    openSettings();
    fireEvent.click(screen.getByRole("menuitem", { name: /Quality/ }));
    const choices = screen.getAllByRole("menuitemradio");
    expect(choices.map((choice) => choice.textContent)).toEqual([
      "Auto (1080p)",
      "1080p",
      "480p",
    ]);
    expect(choices[0]).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("menuitemradio", { name: "480p" }));
    expect(chooseLevel).toHaveBeenCalledWith(0);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("shows no quality choice for a video played from the original file", () => {
    setup({
      video: {
        videoStatus: "direct",
        hlsLevels: [],
        manualLevel: -1,
        activeLevelHeight: null,
        chooseLevel: vi.fn(),
      },
    });
    openSettings();
    expect(screen.queryByRole("menuitem", { name: /Quality/ })).not.toBeInTheDocument();
  });

  it("turns captions on and opens caption search from the menu", () => {
    const { setShowCaptions, setShowTranscriptSearch } = setup();
    openSettings();
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: /Captions/ }));
    expect(setShowCaptions).toHaveBeenCalled();
    openSettings();
    fireEvent.click(screen.getByRole("menuitem", { name: "Find in captions" }));
    expect(setShowTranscriptSearch).toHaveBeenCalledWith(true);
  });

  it("sets the playback speed", () => {
    const { el } = setup();
    openSettings();
    fireEvent.click(screen.getByRole("menuitem", { name: /Speed/ }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "1.5×" }));
    expect(el.playbackRate).toBe(1.5);
    // Kept when a source loads, which resets the speed to the default.
    expect(el.defaultPlaybackRate).toBe(1.5);
  });

  it("plays and pauses from its button, a click on the picture and the k key", () => {
    const { el } = setup();
    const play = vi.spyOn(el, "play").mockResolvedValue();
    const pause = vi.spyOn(el, "pause").mockImplementation(() => {});
    fireEvent.click(screen.getAllByRole("button", { name: "Play" })[0]!);
    expect(play).toHaveBeenCalledTimes(1);
    fireEvent.click(el);
    expect(play).toHaveBeenCalledTimes(2);
    fireEvent.keyDown(document.body, { key: "k" });
    expect(play).toHaveBeenCalledTimes(3);

    Object.defineProperty(el, "paused", { configurable: true, get: () => false });
    act(() => {
      el.dispatchEvent(new Event("play"));
    });
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    expect(pause).toHaveBeenCalled();
  });

  it("hands a tap on the picture to the viewer on a phone", () => {
    const onTapVideo = vi.fn();
    const { el } = setup({ onTapVideo });
    const play = vi.spyOn(el, "play").mockResolvedValue();
    fireEvent.click(el);
    expect(onTapVideo).toHaveBeenCalled();
    expect(play).not.toHaveBeenCalled();
  });

  it("seeks from the scrub bar", () => {
    const { el } = setup();
    fireEvent.change(screen.getByRole("slider", { name: "Seek" }), {
      target: { value: "30" },
    });
    expect(el.currentTime).toBe(30);
  });

  it("shows a spinner while the stream is set up, and nothing over a can't-play message", () => {
    setup({ phase: "negotiating" });
    expect(screen.getByRole("status", { name: "Loading" })).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Play" })).toHaveLength(1);
  });

  it("shows no controls when the video can't play, leaving its message alone", () => {
    setup({ phase: "unavailable" });
    expect(screen.queryByRole("status", { name: "Loading" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Play" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Settings" })).not.toBeInTheDocument();
  });

  it("can't be reached while the controls are hidden", () => {
    setup({ hidden: true });
    expect(
      screen.getByRole("button", { name: "Settings", hidden: true }).closest("[inert]"),
    ).not.toBeNull();
  });
});
