import { fireEvent, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import type { PhotoItem } from "../../api";
import { ViewerTopBar } from "./ViewerTopBar";

const photo = {
  path: "a/b.jpg",
  name: "b.jpg",
  mediaType: "photo",
} as unknown as PhotoItem;
const video = {
  path: "a/c.mp4",
  name: "c.mp4",
  mediaType: "video",
} as unknown as PhotoItem;

const setup = (overrides: Partial<ComponentProps<typeof ViewerTopBar>> = {}) => {
  const props: ComponentProps<typeof ViewerTopBar> = {
    photo,
    video: {
      videoStatus: null,
      hlsLevels: [],
      manualLevel: -1,
      activeLevelHeight: null,
      chooseLevel: vi.fn(),
    } as unknown as ComponentProps<typeof ViewerTopBar>["video"],
    transcript: {
      transcriptSegments: [],
      transcriptTrackUrl: null,
      showCaptions: false,
      setShowCaptions: vi.fn(),
      showTranscriptSearch: false,
      setShowTranscriptSearch: vi.fn(),
    } as unknown as ComponentProps<typeof ViewerTopBar>["transcript"],
    showFaces: false,
    faceToggleDisabled: false,
    onToggleFaces: vi.fn(),
    editMode: false,
    onToggleEdit: vi.fn(),
    showFileInfo: false,
    onToggleFileInfo: vi.fn(),
    onExport: vi.fn(),
    onClose: vi.fn(),
    hidden: false,
    onMenuOpenChange: vi.fn(),
    ...overrides,
  };
  render(<ViewerTopBar {...props} />);
  return props;
};

describe("ViewerTopBar", () => {
  it("keeps only back, share and the menu on the bar", () => {
    setup();
    expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Share item" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "More options" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(
      screen.queryByRole("button", { name: "Download item" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("puts the rest in the menu, and a choice closes it", () => {
    const props = setup();
    fireEvent.click(screen.getByRole("button", { name: "More options" }));
    const items = screen.getAllByRole("menuitem").map((item) => item.textContent);
    expect(items).toEqual(["Download", "Print", "Show faces", "Edit", "Info"]);
    expect(props.onMenuOpenChange).toHaveBeenLastCalledWith(true);

    fireEvent.click(screen.getByRole("menuitem", { name: "Download" }));
    expect(props.onExport).toHaveBeenCalledWith("download");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(props.onMenuOpenChange).toHaveBeenLastCalledWith(false);
  });

  it("leaves out what can't be used right now", () => {
    setup({ faceToggleDisabled: true });
    fireEvent.click(screen.getByRole("button", { name: "More options" }));
    const items = screen.getAllByRole("menuitem").map((item) => item.textContent);
    expect(items).toEqual(["Download", "Print", "Edit", "Info"]);
  });

  it("closes the menu on Escape without closing the viewer", () => {
    setup();
    fireEvent.click(screen.getByRole("button", { name: "More options" }));
    const escape = fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    // A cancelled Escape is what stops the dialog from closing.
    expect(escape).toBe(false);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("closes the menu on a press outside the bar", () => {
    setup();
    fireEvent.click(screen.getByRole("button", { name: "More options" }));
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("offers the stream's qualities on a page of their own", () => {
    const chooseLevel = vi.fn();
    setup({
      photo: video,
      video: {
        videoStatus: "hls",
        hlsLevels: [
          { index: 0, height: 480 },
          { index: 1, height: 1080 },
        ],
        manualLevel: -1,
        activeLevelHeight: 1080,
        chooseLevel,
      } as unknown as ComponentProps<typeof ViewerTopBar>["video"],
    });
    fireEvent.click(screen.getByRole("button", { name: "More options" }));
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

  it("can't be reached while the controls are hidden", () => {
    setup({ hidden: true });
    expect(
      screen.getByRole("button", { name: "Close", hidden: true }).closest("[inert]"),
    ).not.toBeNull();
  });
});
