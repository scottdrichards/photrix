import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import type { PhotoItem } from "../../api";
import { FullscreenViewer } from "./FullscreenViewer";
import { FilterProvider, useFilter } from "../filter/FilterContext";
import css from "./FullscreenViewer.module.css";
import swipeCss from "./SwipePhotoViewer.module.css";
import { COMPACT_VIEWER_QUERY } from "./useCompactViewer";

const probeVideoPlaybackProfileMock = vi.fn().mockResolvedValue({
  bandwidthMbps: 20,
  hevcSupported: true,
});

const negotiateVideoPlaybackMock = vi.fn();
const logClientEventMock = vi.fn();
const createClientOperationIdMock = vi.fn(() => "client-op-1");

const {
  fetchPhotoCaptionMock,
  streamPhotoDescriptionMock,
  hlsIsSupportedMock,
  hlsLoadSourceMock,
  hlsAttachMediaMock,
  hlsOnMock,
  hlsOffMock,
  hlsDestroyMock,
  hlsStartLoadMock,
  hlsRecoverMediaErrorMock,
  hlsEventHandlers,
  hlsInstances,
  fetchPeopleFacesForFileMock,
  renameClusterMock,
  assignFaceToPersonMock,
} = vi.hoisted(() => ({
  renameClusterMock: vi.fn((): Promise<void> => Promise.resolve()),
  assignFaceToPersonMock: vi.fn((): Promise<void> => Promise.resolve()),
  fetchPeopleFacesForFileMock: vi.fn((): Promise<unknown[]> => Promise.resolve([])),
  fetchPhotoCaptionMock: vi.fn(() => Promise.resolve(null as string | null)),
  streamPhotoDescriptionMock: vi.fn(
    (_path: string, _onDelta: (text: string) => void): Promise<string | null> =>
      new Promise<string | null>(() => {}),
  ),
  hlsIsSupportedMock: vi.fn(() => false),
  hlsLoadSourceMock: vi.fn(),
  hlsAttachMediaMock: vi.fn(),
  hlsOnMock: vi.fn(),
  hlsOffMock: vi.fn(),
  hlsDestroyMock: vi.fn(),
  hlsStartLoadMock: vi.fn(),
  hlsRecoverMediaErrorMock: vi.fn(),
  hlsEventHandlers: new Map<string, (...args: unknown[]) => void>(),
  hlsInstances: [] as {
    levels: { height: number }[];
    currentLevel: number;
    nextLevel: number;
    config: Record<string, unknown>;
  }[],
}));

const useSelectionContextMock = vi.fn();

vi.mock("../selection/SelectionContext", () => ({
  useSelectionContext: () => useSelectionContextMock(),
}));

vi.mock("../../videoPlaybackProfile", () => ({
  probeVideoPlaybackProfile: () => probeVideoPlaybackProfileMock(),
}));

vi.mock("../../api", () => ({
  buildShareScope: () => ({ filter: {} }),
  negotiateVideoPlayback: (...args: unknown[]) =>
    (negotiateVideoPlaybackMock as (...a: unknown[]) => unknown)(...args),
  fetchTranscriptSegments: () => Promise.resolve([]),
  fetchPeopleFacesForFile: (...args: unknown[]) =>
    (fetchPeopleFacesForFileMock as (...a: unknown[]) => unknown)(...args),
  fetchPhotoCaption: (...args: unknown[]) =>
    (fetchPhotoCaptionMock as (...a: unknown[]) => unknown)(...args),
  streamPhotoDescription: (...args: unknown[]) =>
    (streamPhotoDescriptionMock as (...a: unknown[]) => unknown)(...args),
  // The face-assign panel and face crops (feedback #177).
  buildFaceCropUrl: (face: { faceId: number; frameTimeMs?: number }) =>
    `http://localhost/crop/${face.faceId}?t=${face.frameTimeMs ?? ""}`,
  fetchClusterFacePreview: () => Promise.resolve([]),
  fetchNamedPeople: () => Promise.resolve([{ id: "person-7", name: "Ada" }]),
  mergeClusters: () => Promise.resolve(),
  renameCluster: (...args: unknown[]) =>
    (renameClusterMock as (...a: unknown[]) => unknown)(...args),
  assignFaceToPerson: (...args: unknown[]) =>
    (assignFaceToPersonMock as (...a: unknown[]) => unknown)(...args),
}));

vi.mock("../../diagnostics", () => ({
  logClientEvent: (...args: unknown[]) => logClientEventMock(...args),
  createClientOperationId: () => createClientOperationIdMock(),
}));

vi.mock("hls.js", () => ({
  default: class MockHls {
    static isSupported = hlsIsSupportedMock;
    static Events = {
      MANIFEST_PARSED: "manifestParsed",
      LEVEL_LOADED: "levelLoaded",
      BUFFER_APPENDED: "bufferAppended",
      LEVEL_SWITCHED: "levelSwitched",
      FRAG_LOADED: "fragLoaded",
      FRAG_BUFFERED: "fragBuffered",
      ERROR: "error",
    };
    static ErrorTypes = {
      NETWORK_ERROR: "networkError",
      MEDIA_ERROR: "mediaError",
    };
    static DefaultConfig = {
      loader: class MockLoader {
        load() {}
      },
    };

    media = null;
    levels = [{ height: 720 }];
    currentLevel = -1;
    nextLevel = -1;
    constructor(public config: Record<string, unknown>) {
      hlsInstances.push(this);
    }
    loadSource = hlsLoadSourceMock;
    attachMedia = hlsAttachMediaMock;
    on = vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      hlsOnMock(event, handler);
      hlsEventHandlers.set(event, handler);
    });
    off = hlsOffMock;
    destroy = hlsDestroyMock;
    startLoad = hlsStartLoadMock;
    recoverMediaError = hlsRecoverMediaErrorMock;
  },
}));

vi.mock("../map/MiniMap", () => ({
  MiniMap: () => <div data-testid="mini-map">mini-map</div>,
}));

const createPhoto = (overrides: Partial<PhotoItem> = {}): PhotoItem => ({
  path: "a/1.jpg",
  name: "1.jpg",
  mediaType: "photo",
  originalUrl: "http://localhost/a/1.jpg",
  thumbnailUrl: "http://localhost/a/1.jpg",
  previewUrl: "http://localhost/a/1.jpg",
  fullUrl: "http://localhost/a/1.jpg",
  ...overrides,
});

describe("FullscreenViewer", () => {
  beforeAll(() => {
    HTMLDialogElement.prototype.showModal = vi.fn(function showModal(
      this: HTMLDialogElement,
    ) {
      this.setAttribute("open", "");
    });
    HTMLDialogElement.prototype.close = vi.fn(function close(this: HTMLDialogElement) {
      this.removeAttribute("open");
    });
  });

  beforeEach(() => {
    useSelectionContextMock.mockReset();
    vi.restoreAllMocks();
    fetchPhotoCaptionMock.mockReset();
    fetchPhotoCaptionMock.mockResolvedValue(null);
    fetchPeopleFacesForFileMock.mockReset();
    fetchPeopleFacesForFileMock.mockResolvedValue([]);
    streamPhotoDescriptionMock.mockReset();
    streamPhotoDescriptionMock.mockImplementation(
      () => new Promise<string | null>(() => {}),
    );
    probeVideoPlaybackProfileMock.mockReset();
    probeVideoPlaybackProfileMock.mockResolvedValue({
      bandwidthMbps: 20,
      hevcSupported: true,
    });
    negotiateVideoPlaybackMock.mockReset();
    logClientEventMock.mockReset();
    createClientOperationIdMock.mockReset();
    createClientOperationIdMock.mockReturnValue("client-op-1");
    negotiateVideoPlaybackMock.mockResolvedValue({
      mode: "error",
      reason: "Connection too slow for the original and no GPU to transcode",
    });
    hlsIsSupportedMock.mockReset();
    hlsIsSupportedMock.mockReturnValue(false);
    hlsLoadSourceMock.mockReset();
    hlsAttachMediaMock.mockReset();
    hlsOnMock.mockReset();
    hlsOffMock.mockReset();
    hlsDestroyMock.mockReset();
    hlsStartLoadMock.mockReset();
    hlsRecoverMediaErrorMock.mockReset();
    hlsEventHandlers.clear();
    hlsInstances.length = 0;
    window.localStorage.clear();
  });

  it("renders selected image and closes via close button", () => {
    const setSelected = vi.fn();
    useSelectionContextMock.mockReturnValue({
      selected: createPhoto(),
      selectionMode: false,
      setSelected,
      selectNext: vi.fn(),
      selectPrevious: vi.fn(),
    });

    render(<FullscreenViewer />);

    expect(screen.getByRole("img", { name: "1.jpg" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(setSelected).toHaveBeenCalledWith(null);
  });

  it("keeps the low-res placeholder opaque until the full image has faded in (feedback #186)", async () => {
    useSelectionContextMock.mockReturnValue({
      selected: createPhoto(),
      selectionMode: false,
      setSelected: vi.fn(),
      selectNext: vi.fn(),
      selectPrevious: vi.fn(),
    });

    const { container } = render(<FullscreenViewer />);

    const placeholder = container.querySelector(`.${swipeCss.thumb}`);
    const image = screen.getByRole("img", { name: "1.jpg" });

    expect(placeholder).not.toBeNull();
    expect(placeholder).toHaveStyle({ opacity: "1" });
    expect(image).toHaveStyle({ opacity: "0" });

    fireEvent.load(image);

    // No cross-fade: the placeholder stays solid while the image fades in.
    await waitFor(() => expect(image).toHaveStyle({ opacity: "1" }));
    expect(placeholder).toHaveStyle({ opacity: "1" });
    await waitFor(() => expect(placeholder).toHaveStyle({ opacity: "0" }));
  });

  it("never paints the photo just swiped away over the one a swipe lands on", async () => {
    const items = [
      createPhoto({ path: "a/0.jpg", name: "0.jpg", previewUrl: "http://localhost/a/0.jpg" }),
      createPhoto({ path: "a/1.jpg", name: "1.jpg", previewUrl: "http://localhost/a/1.jpg" }),
      createPhoto({ path: "a/2.jpg", name: "2.jpg", previewUrl: "http://localhost/a/2.jpg" }),
    ];
    // jsdom lays nothing out, and the swipe panes draw only once they have a size.
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(390);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(844);
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(() => Promise.reject(new Error("offline")));
    const select = (photo: PhotoItem) =>
      useSelectionContextMock.mockReturnValue({
        items,
        selected: photo,
        selectionMode: false,
        setSelected: vi.fn(),
        selectNext: vi.fn(),
        selectPrevious: vi.fn(),
      });

    // What each commit put on screen, read before any effect of that commit
    // runs: that is the frame a swipe lands on.
    const frames: Array<{ src: string | null; opacity: string }> = [];
    const Probe = (_: { tick: number }) => {
      React.useLayoutEffect(() => {
        const image = document.querySelector<HTMLImageElement>('[data-role="image"]');
        frames.push({ src: image?.getAttribute("src") ?? null, opacity: image?.style.opacity ?? "" });
      });
      return null;
    };
    const Harness = ({ tick }: { tick: number }) => (
      <>
        <FullscreenViewer />
        <Probe tick={tick} />
      </>
    );

    select(items[1]);
    const { container, rerender } = render(<Harness tick={0} />);
    const image = screen.getByRole("img", { name: "1.jpg" });
    await waitFor(() => expect(image).toHaveAttribute("src", "http://localhost/a/1.jpg"));
    fireEvent.load(image);
    await waitFor(() => expect(image).toHaveStyle({ opacity: "1" }));

    // The next pane has finished loading the next photo at the viewer's size.
    const next = container.querySelectorAll<HTMLImageElement>(`.${swipeCss.neighborImage}`)[1];
    expect(next).toHaveAttribute("src", "http://localhost/a/2.jpg");
    fireEvent.load(next);
    fetchSpy.mockClear();

    frames.length = 0;
    select(items[2]);
    rerender(<Harness tick={1} />);

    expect(frames[0]).toEqual({ src: "http://localhost/a/2.jpg", opacity: "0" });
    // Shown from what the pane loaded, not fetched over again.
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("opens share and download quality options from preview actions", () => {
    useSelectionContextMock.mockReturnValue({
      selected: createPhoto(),
      selectionMode: false,
      setSelected: vi.fn(),
      selectNext: vi.fn(),
      selectPrevious: vi.fn(),
    });

    render(<FullscreenViewer />);

    fireEvent.click(screen.getByRole("button", { name: "Share item" }));

    const previewDialog = document.querySelector("dialog[open]");

    expect(screen.getByRole("heading", { name: "Share 1 item" })).toBeInTheDocument();
    expect(screen.getByText("Original")).toBeInTheDocument();
    expect(screen.getByText("Web-safe, original size")).toBeInTheDocument();
    expect(screen.getByText("Smaller size")).toBeInTheDocument();
    expect(
      previewDialog?.querySelector('[role="dialog"][aria-label="Share 1 item"]'),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(
      screen.queryByRole("heading", { name: "Share 1 item" }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Download item" }));

    expect(screen.getByRole("heading", { name: "Download 1 item" })).toBeInTheDocument();
  });

  it("prints from the preview actions", () => {
    useSelectionContextMock.mockReturnValue({
      selected: createPhoto(),
      selectionMode: false,
      setSelected: vi.fn(),
      selectNext: vi.fn(),
      selectPrevious: vi.fn(),
    });

    const originalPrint = window.print;
    const printMock = vi.fn();
    Object.defineProperty(window, "print", {
      configurable: true,
      writable: true,
      value: printMock,
    });

    try {
      render(<FullscreenViewer />);

      fireEvent.click(screen.getByRole("button", { name: "Print item" }));

      expect(printMock).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(window, "print", {
        configurable: true,
        writable: true,
        value: originalPrint,
      });
    }
  });

  it("hides the print action for videos", () => {
    useSelectionContextMock.mockReturnValue({
      selected: createPhoto({
        path: "a/clip.mp4",
        name: "clip.mp4",
        mediaType: "video",
      }),
      selectionMode: false,
      setSelected: vi.fn(),
      selectNext: vi.fn(),
      selectPrevious: vi.fn(),
    });

    render(<FullscreenViewer />);

    expect(screen.queryByRole("button", { name: "Print item" })).not.toBeInTheDocument();
  });

  it("puts the AI caption in the tab title without a toast (feedback #148)", async () => {
    fetchPhotoCaptionMock.mockResolvedValue("Sunset at the beach");
    useSelectionContextMock.mockReturnValue({
      selected: createPhoto(),
      selectionMode: false,
      setSelected: vi.fn(),
      selectNext: vi.fn(),
      selectPrevious: vi.fn(),
    });

    render(<FullscreenViewer />);

    await waitFor(() => expect(document.title).toBe("Sunset at the beach"));
    expect(screen.queryByText("Sunset at the beach")).toBeNull();
  });

  it("streams the AI description into the file info panel only once it is open (feedback #148)", async () => {
    let finish: (value: string) => void = () => {};
    streamPhotoDescriptionMock.mockImplementation(
      (_path: string, onDelta: (text: string) => void) => {
        onDelta("Two girls hug ");
        onDelta("in a red armchair.");
        return new Promise<string>((resolve) => {
          finish = resolve;
        });
      },
    );
    useSelectionContextMock.mockReturnValue({
      selected: createPhoto(),
      selectionMode: false,
      setSelected: vi.fn(),
      selectNext: vi.fn(),
      selectPrevious: vi.fn(),
    });

    render(<FullscreenViewer />);
    expect(streamPhotoDescriptionMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Show file info" }));
    expect(await screen.findByText("Two girls hug in a red armchair.")).toHaveAttribute(
      "aria-busy",
      "true",
    );

    React.act(() => finish("Two girls hug in a red armchair beside a door."));
    expect(
      await screen.findByText("Two girls hug in a red armchair beside a door."),
    ).toBeInTheDocument();
  });

  it("opens a folder from the file info path, dropping the search (feedback #164)", () => {
    let selected: PhotoItem | null = createPhoto({ path: "/trips/2024/beach.jpg", name: "beach.jpg" });
    const setSelected = vi.fn((next: PhotoItem | null) => {
      selected = next;
    });
    useSelectionContextMock.mockImplementation(() => ({
      selected,
      selectionMode: false,
      setSelected,
      selectNext: vi.fn(),
      selectPrevious: vi.fn(),
    }));
    let current: ReturnType<typeof useFilter>["filter"] = {};
    const FilterProbe = () => {
      current = useFilter().filter;
      return null;
    };
    window.history.replaceState(null, "", "/?q=sunset&camera=X-T5");

    const tree = () => (
      <FilterProvider>
        <FullscreenViewer />
        <FilterProbe />
      </FilterProvider>
    );
    const { rerender } = render(tree());
    expect(current.semanticQuery).toBe("sunset");

    fireEvent.click(screen.getByRole("button", { name: "Show file info" }));
    const dd = screen.getByText("Path").nextElementSibling;
    expect(dd).toHaveTextContent("/trips/2024/beach.jpg");
    expect(screen.getAllByRole("button", { name: /^(trips|2024)$/ })).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "2024" }));
    expect(setSelected).toHaveBeenCalledWith(null);
    // The folder applies once the viewer has closed.
    expect(current.path).toBe("");
    rerender(tree());

    expect(current.path).toBe("trips/2024/");
    expect(current.semanticQuery).toBeUndefined();
    expect(current.cameraModelFilter).toBeUndefined();
    window.history.replaceState(null, "", "/");
  });

  it("shows file info and keeps the info panel open across close/open", () => {
    const setSelected = vi.fn();
    const selectedRef: { current: PhotoItem | null } = {
      current: createPhoto({
        path: "folder-a/1.jpg",
        name: "1.jpg",
        metadata: {
          mimeType: "image/jpeg",
          dimensionWidth: 4032,
          dimensionHeight: 3024,
        },
      }),
    };

    useSelectionContextMock.mockImplementation(() => ({
      selected: selectedRef.current,
      selectionMode: false,
      setSelected,
      selectNext: vi.fn(),
      selectPrevious: vi.fn(),
    }));

    const { rerender } = render(<FullscreenViewer />);

    fireEvent.click(screen.getByRole("button", { name: "Show file info" }));

    expect(screen.getByText("Path")).toBeInTheDocument();
    expect(screen.getByText("folder-a/1.jpg")).toBeInTheDocument();
    expect(screen.getByText("Filename")).toBeInTheDocument();
    expect(screen.getByText("1.jpg")).toBeInTheDocument();
    expect(screen.getByText("Type")).toBeInTheDocument();
    expect(screen.getByText("image/jpeg")).toBeInTheDocument();

    selectedRef.current = null;
    rerender(<FullscreenViewer />);

    selectedRef.current = createPhoto({
      path: "folder-b/2.jpg",
      name: "2.jpg",
      metadata: {
        cameraModel: "A7R V",
      },
    });
    rerender(<FullscreenViewer />);

    expect(screen.getByRole("button", { name: "Hide file info" })).toBeInTheDocument();
    expect(screen.getByText("folder-b/2.jpg")).toBeInTheDocument();
    expect(screen.getByText("2.jpg")).toBeInTheDocument();
    expect(screen.getAllByText("Camera").length).toBeGreaterThan(0);
    expect(screen.getByText("A7R V")).toBeInTheDocument();
  });

  // Regression test for feedback #63 ("can't click and drag the [crop]
  // handles"): the editor <aside> docks flush against the media container's
  // right edge, and the crop box's handles are centered *on* the photo's
  // edge — so on a photo wide enough to fill the shrunk container, the
  // right-side handles were half-clipped by the container's overflow and
  // half-covered by the editor panel, leaving no clickable pixels. The fix
  // reserves a clearance strip on that edge while editing.
  it("reserves clearance from the editor panel so crop handles aren't clipped/covered", () => {
    useSelectionContextMock.mockReturnValue({
      selected: createPhoto(),
      selectionMode: false,
      setSelected: vi.fn(),
      selectNext: vi.fn(),
      selectPrevious: vi.fn(),
    });

    const { container } = render(<FullscreenViewer />);

    const mediaContainer = container.querySelector(`.${css.container}`);
    expect(mediaContainer?.className).not.toContain(css.containerEditing);

    fireEvent.click(screen.getByRole("button", { name: "Edit photo" }));

    expect(
      screen.getByRole("complementary", { name: "Photo editor" }),
    ).toBeInTheDocument();
    const editingContainer = container.querySelector(`.${css.container}`);
    expect(editingContainer?.className).toContain(css.containerEditing);
  });

  it("toggles face overlays for photo regions", () => {
    useSelectionContextMock.mockReturnValue({
      selected: createPhoto({
        metadata: {
          regions: [
            {
              name: "Person A",
              area: {
                x: 0.5,
                y: 0.6,
                width: 0.4,
                height: 0.4,
              },
            },
            {
              name: "Person B",
              area: {
                x: 0.7,
                y: 0.3,
                width: 0.2,
                height: 0.2,
              },
            },
          ],
        },
      }),
      selectionMode: false,
      setSelected: vi.fn(),
      selectNext: vi.fn(),
      selectPrevious: vi.fn(),
    });

    const { container } = render(<FullscreenViewer />);

    expect(container.querySelectorAll(`.${css.faceBackdropLayer}`)).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Show faces" }));

    const layers = container.querySelectorAll(`.${css.faceBackdropLayer}`);
    expect(layers).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Hide faces" })).toBeInTheDocument();
    expect((layers[0] as HTMLElement).style.maskImage).toContain("data:image/svg+xml");
  });

  it("renders face rectangles from stringified regions metadata", () => {
    useSelectionContextMock.mockReturnValue({
      selected: createPhoto({
        metadata: {
          regions:
            '[{"name":"Scott Douglas Richards","type":"Face","area":{"x":0.48237,"y":0.15012,"width":0.08638,"height":0.15357},"rotation":-0.08126},{"type":"Face","area":{"x":0.25385,"y":0.37243,"width":0.09242,"height":0.1643},"rotation":-0.0916},{"type":"Face","area":{"x":0.76768,"y":0.58686,"width":0.14158,"height":0.25171},"rotation":0.23}]',
        },
      }),
      selectionMode: false,
      setSelected: vi.fn(),
      selectNext: vi.fn(),
      selectPrevious: vi.fn(),
    });

    const { container } = render(<FullscreenViewer />);
    fireEvent.click(screen.getByRole("button", { name: "Show faces" }));

    expect(container.querySelectorAll(`.${css.faceFrameRect}`)).toHaveLength(3);
  });

  it("enables and renders face overlay from face table boxes", () => {
    useSelectionContextMock.mockReturnValue({
      selected: createPhoto({
        metadata: {
          faceTableBoxes: [{ x: 0.2, y: 0.3, width: 0.15, height: 0.2 }],
        },
      }),
      selectionMode: false,
      setSelected: vi.fn(),
      selectNext: vi.fn(),
      selectPrevious: vi.fn(),
    });

    const { container } = render(<FullscreenViewer />);
    const faceToggle = screen.getByRole("button", { name: "Show faces" });

    expect(faceToggle).toBeEnabled();
    fireEvent.click(faceToggle);

    expect(container.querySelectorAll(`.${css.faceTableFrameRect}`)).toHaveLength(1);
    expect(container.querySelectorAll(`.${css.exifFaceFrameRect}`)).toHaveLength(0);
  });

  it("renders exif and face-table overlays with different classes", () => {
    useSelectionContextMock.mockReturnValue({
      selected: createPhoto({
        metadata: {
          regions: [
            {
              type: "Face",
              area: {
                x: 0.4,
                y: 0.4,
                width: 0.2,
                height: 0.2,
              },
            },
          ],
          faceTableBoxes: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.2 }],
        },
      }),
      selectionMode: false,
      setSelected: vi.fn(),
      selectNext: vi.fn(),
      selectPrevious: vi.fn(),
    });

    const { container } = render(<FullscreenViewer />);
    fireEvent.click(screen.getByRole("button", { name: "Show faces" }));

    expect(container.querySelectorAll(`.${css.exifFaceFrameRect}`)).toHaveLength(1);
    expect(container.querySelectorAll(`.${css.faceTableFrameRect}`)).toHaveLength(1);
  });

  it("disables face toggle for video media items", () => {
    useSelectionContextMock.mockReturnValue({
      selected: createPhoto({
        mediaType: "video",
      }),
      selectionMode: false,
      setSelected: vi.fn(),
      selectNext: vi.fn(),
      selectPrevious: vi.fn(),
    });

    render(<FullscreenViewer />);

    expect(screen.getByRole("button", { name: "Show faces" })).toBeDisabled();
  });

  it("toggles zoom on tap and centres the transform", () => {
    useSelectionContextMock.mockReturnValue({
      selected: createPhoto(),
      selectionMode: false,
      setSelected: vi.fn(),
      selectNext: vi.fn(),
      selectPrevious: vi.fn(),
    });

    const { container } = render(<FullscreenViewer />);

    const image = screen.getByRole("img", { name: "1.jpg" });
    const box = container.querySelector(`.${swipeCss.box}`) as HTMLElement;
    expect(box).not.toBeNull();

    // A mouse tap (pointer down + up without movement) zooms in.
    fireEvent.pointerDown(image, { pointerId: 1, pointerType: "mouse", button: 0 });
    fireEvent.pointerUp(image, { pointerId: 1, pointerType: "mouse" });
    expect(box.style.transform).toContain("scale(2.5)");

    // Tapping again zooms back out.
    fireEvent.pointerDown(image, { pointerId: 1, pointerType: "mouse", button: 0 });
    fireEvent.pointerUp(image, { pointerId: 1, pointerType: "mouse" });
    expect(box.style.transform).toContain("scale(1)");
  });

  it("supports scroll zoom while already zoomed", () => {
    useSelectionContextMock.mockReturnValue({
      selected: createPhoto(),
      selectionMode: false,
      setSelected: vi.fn(),
      selectNext: vi.fn(),
      selectPrevious: vi.fn(),
    });

    const { container } = render(<FullscreenViewer />);

    const image = screen.getByRole("img", { name: "1.jpg" });
    const box = container.querySelector(`.${swipeCss.box}`) as HTMLElement;

    fireEvent.pointerDown(image, { pointerId: 1, pointerType: "mouse", button: 0 });
    fireEvent.pointerUp(image, { pointerId: 1, pointerType: "mouse" });
    expect(box.style.transform).toContain("scale(2.5)");

    fireEvent.wheel(image, { deltaY: -1 });
    expect(box.style.transform).toContain("scale(2.75)");

    fireEvent.wheel(image, { deltaY: 1 });
    expect(box.style.transform).toContain("scale(2.5)");
  });

  it("handles keyboard navigation and escape", () => {
    const selectNext = vi.fn();
    const selectPrevious = vi.fn();
    const setSelected = vi.fn();

    useSelectionContextMock.mockReturnValue({
      selected: createPhoto(),
      selectionMode: false,
      setSelected,
      selectNext,
      selectPrevious,
    });

    render(<FullscreenViewer />);

    fireEvent.keyDown(window, { key: "ArrowRight" });
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    fireEvent.keyDown(window, { key: "Escape" });

    expect(selectNext).toHaveBeenCalledTimes(1);
    expect(selectPrevious).toHaveBeenCalledTimes(1);
    expect(setSelected).toHaveBeenCalledWith(null);
  });

  it("starts each photo with a fresh star rating, no preview carried over", () => {
    const items = [
      createPhoto({ path: "a/0.jpg", name: "0.jpg" }),
      createPhoto({ path: "a/1.jpg", name: "1.jpg" }),
    ];
    const selection = (selected: PhotoItem) => ({
      items,
      selected,
      selectionMode: false,
      setSelected: vi.fn(),
      selectNext: vi.fn(),
      selectPrevious: vi.fn(),
    });
    useSelectionContextMock.mockReturnValue(selection(items[0]));
    const { rerender } = render(<FullscreenViewer />);

    const star3 = () => screen.getByRole("button", { name: "3 stars" });
    fireEvent.pointerEnter(star3(), { pointerType: "mouse" });
    expect(star3()).toHaveAttribute("data-preview");

    useSelectionContextMock.mockReturnValue(selection(items[1]));
    rerender(<FullscreenViewer />);
    expect(star3()).not.toHaveAttribute("data-preview");
  });

  it("handles swipe gestures for next and previous", () => {
    const selectNext = vi.fn();
    const selectPrevious = vi.fn();

    // The carousel only navigates towards a neighbour, so provide a middle item.
    const items = [
      createPhoto({ path: "a/0.jpg", name: "0.jpg" }),
      createPhoto({ path: "a/1.jpg", name: "1.jpg" }),
      createPhoto({ path: "a/2.jpg", name: "2.jpg" }),
    ];

    useSelectionContextMock.mockReturnValue({
      items,
      selected: items[1],
      selectionMode: false,
      setSelected: vi.fn(),
      selectNext,
      selectPrevious,
    });

    const { container } = render(<FullscreenViewer />);
    const viewport = container.querySelector(`.${swipeCss.viewport}`) as HTMLElement;
    const track = container.querySelector(`.${swipeCss.track}`) as HTMLElement;
    expect(viewport).not.toBeNull();
    expect(track).not.toBeNull();

    // Swipe left → next. Navigation commits once the slide transition ends.
    fireEvent.pointerDown(viewport, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 200,
      clientY: 100,
    });
    fireEvent.pointerMove(viewport, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 100,
      clientY: 100,
    });
    fireEvent.pointerUp(viewport, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 100,
      clientY: 100,
    });
    fireEvent.transitionEnd(track, { propertyName: "transform" });

    // Swipe right → previous.
    fireEvent.pointerDown(viewport, {
      pointerId: 2,
      pointerType: "touch",
      clientX: 100,
      clientY: 100,
    });
    fireEvent.pointerMove(viewport, {
      pointerId: 2,
      pointerType: "touch",
      clientX: 200,
      clientY: 100,
    });
    fireEvent.pointerUp(viewport, {
      pointerId: 2,
      pointerType: "touch",
      clientX: 200,
      clientY: 100,
    });
    fireEvent.transitionEnd(track, { propertyName: "transform" });

    expect(selectNext).toHaveBeenCalledTimes(1);
    expect(selectPrevious).toHaveBeenCalledTimes(1);
  });

  it("scrubs a video on the seek bar without moving to the next item", async () => {
    negotiateVideoPlaybackMock.mockResolvedValue({
      mode: "direct",
      url: "http://localhost/a/v.mp4",
      reason: "Direct playback",
    });
    const selectNext = vi.fn();
    useSelectionContextMock.mockReturnValue({
      selected: createPhoto({ path: "a/v.mp4", name: "v.mp4", mediaType: "video" }),
      selectionMode: false,
      setSelected: vi.fn(),
      selectNext,
      selectPrevious: vi.fn(),
    });

    const { container } = render(<FullscreenViewer />);
    const drag = (target: Element) => {
      fireEvent.touchStart(target, { changedTouches: [{ clientX: 300, clientY: 400 }] });
      fireEvent.touchEnd(target, { changedTouches: [{ clientX: 100, clientY: 400 }] });
    };

    drag(await screen.findByRole("slider", { name: "Seek" }));
    expect(selectNext).not.toHaveBeenCalled();

    // The same drag on the picture itself still moves on.
    drag(container.querySelector("dialog video") as HTMLVideoElement);
    expect(selectNext).toHaveBeenCalledTimes(1);
  });

  it("locks body scroll when open and restores on close", () => {
    const setSelected = vi.fn();
    useSelectionContextMock.mockReturnValue({
      selected: createPhoto(),
      selectionMode: false,
      setSelected,
      selectNext: vi.fn(),
      selectPrevious: vi.fn(),
    });

    const { unmount } = render(<FullscreenViewer />);

    expect(document.documentElement.style.overflow).toBe("hidden");
    expect(document.documentElement.style.scrollbarGutter).toBe("unset");

    unmount();
    expect(document.documentElement.style.overflow).toBe("");
    expect(document.documentElement.style.scrollbarGutter).toBe("");
  });

  it("renders media when a selected photo exists", () => {
    useSelectionContextMock.mockReturnValue({
      selected: createPhoto(),
      selectionMode: true,
      setSelected: vi.fn(),
      selectNext: vi.fn(),
      selectPrevious: vi.fn(),
    });

    render(<FullscreenViewer />);

    expect(screen.getByRole("img", { name: "1.jpg" })).toBeInTheDocument();
  });

  it("closes when backdrop or empty container area is clicked", () => {
    const setSelected = vi.fn();
    useSelectionContextMock.mockReturnValue({
      selected: createPhoto(),
      selectionMode: false,
      setSelected,
      selectNext: vi.fn(),
      selectPrevious: vi.fn(),
    });

    const { container } = render(<FullscreenViewer />);
    const dialog = container.querySelector("dialog");
    const innerContainer = container.querySelector("dialog div");

    expect(dialog).not.toBeNull();
    expect(innerContainer).not.toBeNull();

    fireEvent.click(dialog!);
    fireEvent.click(innerContainer!);

    expect(setSelected).toHaveBeenCalledWith(null);
  });

  it("replaces the video when moving to the next one (feedback #185)", () => {
    const selection = (path: string) => ({
      selected: createPhoto({ path, name: path, mediaType: "video" }),
      selectionMode: false,
      setSelected: vi.fn(),
      selectNext: vi.fn(),
      selectPrevious: vi.fn(),
    });
    useSelectionContextMock.mockReturnValue(selection("a/one.mp4"));
    const { rerender } = render(<FullscreenViewer />);
    expect(document.querySelectorAll("video")).toHaveLength(1);

    useSelectionContextMock.mockReturnValue(selection("a/two.mp4"));
    rerender(<FullscreenViewer />);
    useSelectionContextMock.mockReturnValue(selection("a/three.mp4"));
    rerender(<FullscreenViewer />);

    expect(document.querySelectorAll("video")).toHaveLength(1);
  });

  it("renders video element for selected video media", () => {
    useSelectionContextMock.mockReturnValue({
      selected: createPhoto({
        path: "a/clip.mp4",
        name: "clip.mp4",
        mediaType: "video",
      }),
      selectionMode: false,
      setSelected: vi.fn(),
      selectNext: vi.fn(),
      selectPrevious: vi.fn(),
    });

    const { container } = render(<FullscreenViewer />);
    const video = container.querySelector("video");

    expect(video).not.toBeNull();
  });

  it("shows who is in a video and jumps to their longest stretch", async () => {
    fetchPeopleFacesForFileMock.mockResolvedValue([
      {
        faceId: 1,
        box: { x: 0.5, y: 0.5, width: 0.1, height: 0.1 },
        personId: "person-7",
        name: "Ada",
        frameTimeMs: 12_000,
        appearances: [
          { startMs: 1_000, endMs: 3_000 },
          { startMs: 10_000, endMs: 20_000 },
        ],
      },
    ]);
    useSelectionContextMock.mockReturnValue({
      selected: createPhoto({
        path: "a/clip.mp4",
        name: "clip.mp4",
        mediaType: "video",
        metadata: { duration: 30 },
      }),
      selectionMode: false,
      setSelected: vi.fn(),
      selectNext: vi.fn(),
      selectPrevious: vi.fn(),
    });
    const play = vi
      .spyOn(HTMLMediaElement.prototype, "play")
      .mockResolvedValue(undefined);

    const { container } = render(<FullscreenViewer />);
    // Feedback #173: hidden until the faces button asks for it.
    const facesButton = await screen.findByRole("button", { name: "Show faces" });
    await waitFor(() => expect(facesButton).toBeEnabled());
    expect(screen.queryByText("Ada")).not.toBeInTheDocument();
    fireEvent.click(facesButton);
    expect(await screen.findByRole("button", { name: "Longest" })).toBeInTheDocument();
    expect(screen.getAllByText("Ada").length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "Hide faces" })).toHaveAttribute("aria-pressed", "true");
    const video = container.querySelector("video")!;

    fireEvent.click(screen.getByRole("button", { name: "Longest" }));
    expect(video.currentTime).toBe(10);
    fireEvent.click(screen.getByRole("button", { name: "First" }));
    expect(video.currentTime).toBe(1);
    expect(play).toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Hide faces" }));
    expect(screen.queryByText("Ada")).not.toBeInTheDocument();
  });

  it("names a video's face from its crop (feedback #177)", async () => {
    fetchPeopleFacesForFileMock.mockResolvedValue([
      {
        faceId: 1,
        box: { x: 0.5, y: 0.5, width: 0.1, height: 0.1 },
        personId: "person-7",
        name: "Ada",
        frameTimeMs: 12_000,
        appearances: [{ startMs: 10_000, endMs: 20_000 }],
      },
      {
        faceId: 2,
        box: { x: 0.2, y: 0.3, width: 0.1, height: 0.1 },
        personId: "person-9",
        name: null,
        frameTimeMs: 4_000,
        appearances: [{ startMs: 2_000, endMs: 6_000 }],
      },
      // The same unnamed person, split into a second track: one crop for them.
      {
        faceId: 3,
        box: { x: 0.2, y: 0.3, width: 0.1, height: 0.1 },
        personId: "person-9",
        name: null,
        frameTimeMs: 25_000,
        appearances: [{ startMs: 24_000, endMs: 26_000 }],
      },
    ]);
    selectVideo({ metadata: { duration: 30 } });

    render(<FullscreenViewer />);
    const facesButton = await screen.findByRole("button", { name: "Show faces" });
    await waitFor(() => expect(facesButton).toBeEnabled());
    fireEvent.click(facesButton);

    const strip = await screen.findByRole("group", { name: "Faces in this video" });
    // In the order they first appear, the unnamed person once.
    const tiles = [...strip.querySelectorAll("button")];
    expect(tiles.map((tile) => tile.getAttribute("aria-label"))).toEqual([
      "Who is this?",
      "Ada: not them?",
    ]);
    // Each crop is cut from the frame the face was found on.
    expect(tiles[0].querySelector("img")?.getAttribute("src")).toContain("crop/2?t=4000");

    fireEvent.click(tiles[0]);
    expect(await screen.findByRole("heading", { name: "Who is this?" })).toBeInTheDocument();
    expect(screen.getByAltText("The face to name")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Person's name"), { target: { value: "Grace" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(renameClusterMock).toHaveBeenCalledWith("person-9", "Grace"));
    // Saved: the panel closes and the faces are fetched again with the new name.
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Who is this?" })).not.toBeInTheDocument(),
    );
    expect(fetchPeopleFacesForFileMock).toHaveBeenCalledTimes(2);
  });

  it("moves a misnamed video face to the right person (feedback #177)", async () => {
    fetchPeopleFacesForFileMock.mockResolvedValue([
      {
        faceId: 1,
        box: { x: 0.5, y: 0.5, width: 0.1, height: 0.1 },
        personId: "person-7",
        name: "Ada",
        frameTimeMs: 12_000,
        appearances: [{ startMs: 10_000, endMs: 20_000 }],
      },
    ]);
    selectVideo({ metadata: { duration: 30 } });

    render(<FullscreenViewer />);
    const facesButton = await screen.findByRole("button", { name: "Show faces" });
    await waitFor(() => expect(facesButton).toBeEnabled());
    fireEvent.click(facesButton);
    fireEvent.click(await screen.findByRole("button", { name: "Ada: not them?" }));

    expect(await screen.findByRole("heading", { name: "Not Ada? Who is this?" })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Person's name"), { target: { value: "Grace" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(assignFaceToPersonMock).toHaveBeenCalledWith(1, { name: "Grace" }));
  });

  it("disables the faces button on a video nobody was found in", async () => {
    selectVideo({ metadata: { duration: 30 } });
    render(<FullscreenViewer />);
    await waitFor(() => expect(fetchPeopleFacesForFileMock).toHaveBeenCalled());
    expect(screen.getByRole("button", { name: "Show faces" })).toBeDisabled();
  });

  const selectVideo = (overrides: Partial<PhotoItem> = {}) =>
    useSelectionContextMock.mockReturnValue({
      selected: createPhoto({
        path: "a/clip.mp4",
        name: "clip.mp4",
        mediaType: "video",
        ...overrides,
      }),
      selectionMode: false,
      setSelected: vi.fn(),
      selectNext: vi.fn(),
      selectPrevious: vi.fn(),
    });

  it("opens a video found by image search at the moment that matched (feedback #150)", async () => {
    negotiateVideoPlaybackMock.mockResolvedValue({
      mode: "direct",
      url: "http://localhost/a/clip.mp4",
      reason: "Direct playback — connection can carry the original",
    });
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    selectVideo({ searchMatchMs: 42_000, metadata: { duration: 90 } });

    const { container } = render(<FullscreenViewer />);
    await waitFor(() => expect(negotiateVideoPlaybackMock).toHaveBeenCalled());
    const video = container.querySelector("video")!;
    await waitFor(() => {
      fireEvent(video, new Event("loadedmetadata"));
      expect(video.currentTime).toBe(42);
    });
  });

  it("hands a search match's start time to hls.js instead of seeking after metadata loads", async () => {
    hlsIsSupportedMock.mockReturnValue(true);
    negotiateVideoPlaybackMock.mockResolvedValue({
      mode: "hls",
      url: "http://localhost/a/clip.m3u8",
      reason: "Hardware-accelerated HLS encoding available",
    });
    selectVideo({ searchMatchMs: 83_000, metadata: { duration: 92 } });

    const { container } = render(<FullscreenViewer />);
    await waitFor(() => expect(hlsInstances).toHaveLength(1));
    expect(hlsInstances[0].config).toMatchObject({ startPosition: 83 });

    // No seek of its own once metadata loads: hls.js already starts there.
    const video = container.querySelector("video")!;
    fireEvent(video, new Event("loadedmetadata"));
    expect(video.currentTime).toBe(0);
  });

  it("starts hls.js from the top when there is no position to resume", async () => {
    hlsIsSupportedMock.mockReturnValue(true);
    negotiateVideoPlaybackMock.mockResolvedValue({
      mode: "hls",
      url: "http://localhost/a/clip.m3u8",
      reason: "Hardware-accelerated HLS encoding available",
    });
    selectVideo();

    render(<FullscreenViewer />);
    await waitFor(() => expect(hlsInstances).toHaveLength(1));
    expect(hlsInstances[0].config).not.toHaveProperty("startPosition");
  });

  it("shows nothing over a video while it loads or buffers (feedback #175)", async () => {
    let finishProbe: (profile: unknown) => void = () => {};
    probeVideoPlaybackProfileMock.mockReturnValue(
      new Promise((resolve) => {
        finishProbe = resolve;
      }),
    );
    hlsIsSupportedMock.mockReturnValue(true);
    negotiateVideoPlaybackMock.mockResolvedValue({
      mode: "hls",
      url: "http://localhost/a/clip.m3u8",
      reason: "Hardware-accelerated HLS encoding available",
    });
    selectVideo();

    const { container } = render(<FullscreenViewer />);
    await waitFor(() => expect(probeVideoPlaybackProfileMock).toHaveBeenCalled());
    expect(screen.queryByText(/Checking your connection/)).toBeNull();
    finishProbe({ bandwidthMbps: 5, hevcSupported: false });
    await waitFor(() => expect(hlsInstances).toHaveLength(1));
    expect(screen.queryByText(/Starting stream/)).toBeNull();

    fireEvent(container.querySelector("video")!, new Event("waiting"));
    expect(screen.queryByText(/Buffering/)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says whether the network or the encoder is why a video buffers (feedback #178)", async () => {
    hlsIsSupportedMock.mockReturnValue(true);
    negotiateVideoPlaybackMock.mockResolvedValue({
      mode: "hls",
      url: "http://localhost/a/clip.m3u8",
      reason: "Hardware-accelerated HLS encoding available",
    });
    selectVideo();

    const { container } = render(<FullscreenViewer />);
    await waitFor(() => expect(hlsInstances).toHaveLength(1));
    const fragLoaded = hlsOnMock.mock.calls
      .filter(([event]) => event === "fragLoaded")
      .map(([, handler]) => handler as (...args: unknown[]) => void);
    const loadSegments = (transferMs: number, headers: Record<string, string>) =>
      React.act(() => {
        for (let i = 0; i < 4; i++) {
          const data = {
            frag: {
              type: "main",
              duration: 1,
              stats: { loaded: 500_000, loading: { start: 0, first: 10, end: 10 + transferMs } },
            },
            networkDetails: { getResponseHeader: (name: string) => headers[name] ?? null },
          };
          fragLoaded.forEach((handler) => handler("fragLoaded", data));
        }
      });
    const video = container.querySelector("video")!;

    // Segments arrive quickly from a fast encoder: nothing to say.
    loadSegments(100, { "X-Photrix-Segment-Wait-Ms": "0" });
    fireEvent(video, new Event("waiting"));
    expect(screen.queryByTestId("playback-bottleneck")).toBeNull();

    // The encoder falls below realtime while the player is stalled.
    loadSegments(100, { "X-Photrix-Segment-Wait-Ms": "900", "X-Photrix-Encode-Speed": "0.8" });
    expect(screen.getByTestId("playback-bottleneck").dataset.kind).toBe("encoder");
    expect(screen.getByTestId("playback-bottleneck").getAttribute("aria-label")).toMatch(
      /encoding this quality at 0.8× realtime/,
    );

    // Then the downloads are what is slow.
    loadSegments(1500, { "X-Photrix-Segment-Wait-Ms": "0", "X-Photrix-Encode-Speed": "2" });
    expect(screen.getByTestId("playback-bottleneck").dataset.kind).toBe("network");
    expect(logClientEventMock).toHaveBeenCalledWith(
      expect.objectContaining({ event: "video.playback.bottleneck" }),
    );
  });

  it("starts HLS at the quality the measured connection supports instead of climbing from the lowest", async () => {
    hlsIsSupportedMock.mockReturnValue(true);
    negotiateVideoPlaybackMock.mockResolvedValue({
      mode: "hls",
      url: "http://localhost/a/clip.m3u8",
      reason: "Hardware-accelerated HLS encoding available",
    });
    selectVideo();

    render(<FullscreenViewer />);

    await waitFor(() => expect(hlsInstances).toHaveLength(1));
    expect(hlsInstances[0].config).toMatchObject({
      abrEwmaDefaultEstimate: 20_000_000,
      testBandwidth: false,
    });
    expect(hlsInstances[0].config).not.toHaveProperty("startLevel");
  });

  it("explains why a video can't play and offers a retry", async () => {
    negotiateVideoPlaybackMock.mockResolvedValue({
      mode: "error",
      reason: "Connection too slow for the original and no GPU to transcode",
    });
    selectVideo();

    render(<FullscreenViewer />);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Connection too slow for the original and no GPU to transcode",
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(negotiateVideoPlaybackMock).toHaveBeenCalledTimes(2));
  });

  it("logs a playback summary (startup time, stalls) when the video is closed", async () => {
    negotiateVideoPlaybackMock.mockResolvedValue({
      mode: "direct",
      url: "http://localhost/a/clip.mp4",
      reason: "Direct playback — connection can carry the original",
    });
    selectVideo();

    const { container, unmount } = render(<FullscreenViewer />);
    await waitFor(() =>
      expect(screen.getByTestId("video-status")).toHaveTextContent("Original"),
    );
    const video = container.querySelector("video")!;
    fireEvent(video, new Event("playing"));
    fireEvent(video, new Event("waiting"));
    fireEvent(video, new Event("playing"));
    unmount();

    const summary = logClientEventMock.mock.calls
      .map(([event]) => event as { event: string; data: Record<string, unknown> })
      .find((event) => event.event === "video.playback.summary");
    expect(summary?.data).toMatchObject({
      mode: "direct",
      stalls: 1,
      timeToFirstFrameMs: expect.any(Number),
    });
  });

  it("logs media element waiting and stalled events for videos", async () => {
    useSelectionContextMock.mockReturnValue({
      selected: createPhoto({
        path: "a/clip.mp4",
        name: "clip.mp4",
        mediaType: "video",
      }),
      selectionMode: false,
      setSelected: vi.fn(),
      selectNext: vi.fn(),
      selectPrevious: vi.fn(),
    });

    const { container } = render(<FullscreenViewer />);
    const video = container.querySelector("video");

    expect(video).not.toBeNull();
    fireEvent(video!, new Event("waiting"));
    fireEvent(video!, new Event("stalled"));

    await waitFor(() => {
      expect(logClientEventMock).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "video.element.waiting",
          clientOperationId: "client-op-1",
        }),
      );
      expect(logClientEventMock).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "video.element.stalled",
          clientOperationId: "client-op-1",
        }),
      );
    });
  });

  it("plays the raw original when server negotiates direct mode", async () => {
    negotiateVideoPlaybackMock.mockResolvedValue({
      mode: "direct",
      url: "http://localhost/a/fast.mp4",
      reason: "Direct playback — connection can carry the original",
    });

    useSelectionContextMock.mockReturnValue({
      selected: createPhoto({
        path: "a/fast.mp4",
        name: "fast.mp4",
        mediaType: "video",
        originalUrl: "http://localhost/a/fast.mp4?token=abc",
        metadata: {
          sizeInBytes: 2_000_000,
          duration: 2,
          videoCodec: "h264",
        },
      }),
      selectionMode: false,
      setSelected: vi.fn(),
      selectNext: vi.fn(),
      selectPrevious: vi.fn(),
    });

    const { container } = render(<FullscreenViewer />);
    const video = container.querySelector("video");

    expect(video).not.toBeNull();
    await waitFor(() => {
      // Plays the token-bearing client URL directly; no HLS involved.
      expect(video?.getAttribute("src")).toBe("http://localhost/a/fast.mp4?token=abc");
      expect(hlsLoadSourceMock).not.toHaveBeenCalled();
      expect(screen.getByTestId("video-status")).toHaveTextContent("Original");
    });
  });

  it("uses HLS when server negotiates HLS mode and HLS.js is available", async () => {
    hlsIsSupportedMock.mockReturnValue(true);
    negotiateVideoPlaybackMock.mockResolvedValue({
      mode: "hls",
      url: "http://localhost/a/standard.m3u8",
      reason: "Hardware-accelerated HLS encoding available",
    });

    useSelectionContextMock.mockReturnValue({
      selected: createPhoto({
        path: "a/standard.mp4",
        name: "standard.mp4",
        mediaType: "video",
        originalUrl: "http://localhost/a/standard.mp4",
        hlsUrl: "http://localhost/a/standard.m3u8",
        metadata: {
          sizeInBytes: 2_000_000,
          duration: 2,
          videoCodec: "hevc",
        },
      }),
      selectionMode: false,
      setSelected: vi.fn(),
      selectNext: vi.fn(),
      selectPrevious: vi.fn(),
    });

    const { container } = render(<FullscreenViewer />);
    const video = container.querySelector("video");

    expect(video).not.toBeNull();
    await waitFor(() => {
      expect(hlsLoadSourceMock).toHaveBeenCalledWith("http://localhost/a/standard.m3u8");
      expect(hlsAttachMediaMock).toHaveBeenCalledWith(video);
      expect(video?.getAttribute("src")).toBeNull();
      expect(screen.getByTestId("video-status")).toHaveTextContent("Streaming");
    });
  });

  it("remembers the chosen video quality and switches without a buffer flush (feedback #149)", async () => {
    hlsIsSupportedMock.mockReturnValue(true);
    negotiateVideoPlaybackMock.mockResolvedValue({
      mode: "hls",
      url: "http://localhost/a/clip.m3u8",
      reason: "Hardware-accelerated HLS encoding available",
    });
    useSelectionContextMock.mockReturnValue({
      selected: createPhoto({
        path: "a/clip.mp4",
        name: "clip.mp4",
        mediaType: "video",
        originalUrl: "http://localhost/a/clip.mp4",
        hlsUrl: "http://localhost/a/clip.m3u8",
        metadata: { sizeInBytes: 2_000_000, duration: 2, videoCodec: "hevc" },
      }),
      selectionMode: false,
      setSelected: vi.fn(),
      selectNext: vi.fn(),
      selectPrevious: vi.fn(),
    });

    const parseManifest = async (levels: { height: number }[]) => {
      await waitFor(() => expect(hlsEventHandlers.has("manifestParsed")).toBe(true));
      const hls = hlsInstances[hlsInstances.length - 1];
      hls.levels = levels;
      // Several listeners subscribe to MANIFEST_PARSED (the ABR guard too), and
      // hlsEventHandlers keeps only the last one, so fire them all.
      const handlers = hlsOnMock.mock.calls
        .filter(([event]) => event === "manifestParsed")
        .map(([, handler]) => handler as () => void);
      React.act(() => handlers.forEach((handler) => handler()));
      return hls;
    };

    const first = render(<FullscreenViewer />);
    const firstHls = await parseManifest([
      { height: 360 },
      { height: 720 },
      { height: 1080 },
    ]);
    expect(firstHls.currentLevel).toBe(-1);

    // Quality is chosen in the player's own settings menu.
    fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Quality/ }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "720p" }));
    // nextLevel switches at the next fragment; currentLevel would flush the buffer.
    expect(firstHls.nextLevel).toBe(1);
    expect(firstHls.currentLevel).toBe(-1);
    first.unmount();

    // A different video with a shorter ladder starts at the closest rung at or
    // below the remembered 720p.
    hlsEventHandlers.clear();
    hlsOnMock.mockClear();
    render(<FullscreenViewer />);
    const secondHls = await parseManifest([{ height: 480 }, { height: 540 }]);
    expect(secondHls.currentLevel).toBe(1);
    fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Quality/ }));
    expect(screen.getByRole("menuitemradio", { name: "540p" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
  });

  it("marks playback unavailable — never raw — after repeated HLS network failures", async () => {
    hlsIsSupportedMock.mockReturnValue(true);
    negotiateVideoPlaybackMock.mockResolvedValue({
      mode: "hls",
      url: "http://localhost/a/standard.m3u8",
      reason: "Hardware-accelerated HLS encoding available",
    });

    useSelectionContextMock.mockReturnValue({
      selected: createPhoto({
        path: "a/standard.mp4",
        name: "standard.mp4",
        mediaType: "video",
        fullUrl: "http://localhost/a/standard.mp4",
        originalUrl: "http://localhost/a/standard.mp4",
        metadata: {
          sizeInBytes: 2_000_000,
          duration: 2,
          videoCodec: "h264",
        },
      }),
      selectionMode: false,
      setSelected: vi.fn(),
      selectNext: vi.fn(),
      selectPrevious: vi.fn(),
    });

    const { container } = render(<FullscreenViewer />);
    const video = container.querySelector("video");

    expect(video).not.toBeNull();
    await waitFor(() => {
      expect(hlsLoadSourceMock).toHaveBeenCalledWith("http://localhost/a/standard.m3u8");
    });

    const errorHandler = hlsEventHandlers.get("error");
    expect(errorHandler).toBeDefined();

    errorHandler?.("error", {
      fatal: true,
      type: "networkError",
      details: "manifestLoadError",
    });
    errorHandler?.("error", {
      fatal: true,
      type: "networkError",
      details: "manifestLoadError",
    });
    errorHandler?.("error", {
      fatal: true,
      type: "networkError",
      details: "manifestLoadError",
    });

    expect(hlsStartLoadMock).toHaveBeenCalledTimes(2);
    await waitFor(() => {
      // No raw fallback: an unrecoverable HLS error fails visibly.
      expect(video?.getAttribute("src")).toBeNull();
      expect(screen.getByRole("alert")).toHaveTextContent("Can't play this video");
    });
  });

  it("keeps recovering a long stream whose timeouts are separated by successful loads", async () => {
    hlsIsSupportedMock.mockReturnValue(true);
    negotiateVideoPlaybackMock.mockResolvedValue({
      mode: "hls",
      url: "http://localhost/a/long.m3u8",
      reason: "Hardware-accelerated HLS encoding available",
    });
    useSelectionContextMock.mockReturnValue({
      selected: createPhoto({
        path: "a/long.mp4",
        name: "long.mp4",
        mediaType: "video",
        fullUrl: "http://localhost/a/long.mp4",
        originalUrl: "http://localhost/a/long.mp4",
        metadata: { sizeInBytes: 200_000_000, duration: 600, videoCodec: "hevc" },
      }),
      selectionMode: false,
      setSelected: vi.fn(),
      selectNext: vi.fn(),
      selectPrevious: vi.fn(),
    });

    render(<FullscreenViewer />);
    await waitFor(() => {
      expect(hlsLoadSourceMock).toHaveBeenCalledWith("http://localhost/a/long.m3u8");
    });
    const errorHandler = hlsEventHandlers.get("error");
    const fragLoaded = hlsEventHandlers.get("fragLoaded");
    expect(fragLoaded).toBeDefined();

    // Three timeouts minutes apart (a seek, a flaky moment, another seek), with
    // the stream playing normally in between: each is its own recoverable blip.
    for (let i = 0; i < 3; i++) {
      errorHandler?.("error", { fatal: true, type: "networkError", details: "fragLoadTimeOut" });
      fragLoaded?.("fragLoaded", {});
    }

    expect(hlsStartLoadMock).toHaveBeenCalledTimes(3);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("marks playback unavailable — never raw — when server negotiates error mode", async () => {
    negotiateVideoPlaybackMock.mockResolvedValue({
      mode: "error",
      reason: "Connection too slow for the original and no GPU to transcode",
    });

    useSelectionContextMock.mockReturnValue({
      selected: createPhoto({
        path: "a/weird.mkv",
        name: "weird.mkv",
        mediaType: "video",
        originalUrl: "http://localhost/a/weird.mkv",
        fullUrl: "http://localhost/a/weird-websafe.mp4",
        metadata: {
          sizeInBytes: 2_000_000,
          duration: 2,
          videoCodec: "vp9",
        },
      }),
      selectionMode: false,
      setSelected: vi.fn(),
      selectNext: vi.fn(),
      selectPrevious: vi.fn(),
    });

    const { container } = render(<FullscreenViewer />);
    const video = container.querySelector("video");

    expect(video).not.toBeNull();
    await waitFor(() => {
      // The raw original is never loaded, even for a codec the browser might play.
      expect(video?.getAttribute("src")).toBeNull();
      expect(screen.getByRole("alert")).toHaveTextContent("Can't play this video");
    });
  });

  describe("live photo", () => {
    it("shows live photo button for photos with livePhotoUrl", () => {
      useSelectionContextMock.mockReturnValue({
        selected: createPhoto({ livePhotoUrl: "http://localhost/a/1.MOV" }),
        selectionMode: false,
        setSelected: vi.fn(),
        selectNext: vi.fn(),
        selectPrevious: vi.fn(),
      });

      render(<FullscreenViewer />);

      expect(screen.getByRole("button", { name: "Play live photo" })).toBeInTheDocument();
    });

    it("does not show live photo button for photos without livePhotoUrl", () => {
      useSelectionContextMock.mockReturnValue({
        selected: createPhoto(),
        selectionMode: false,
        setSelected: vi.fn(),
        selectNext: vi.fn(),
        selectPrevious: vi.fn(),
      });

      render(<FullscreenViewer />);

      expect(
        screen.queryByRole("button", { name: "Play live photo" }),
      ).not.toBeInTheDocument();
    });

    it("does not show live photo button for video media items", () => {
      useSelectionContextMock.mockReturnValue({
        selected: createPhoto({
          mediaType: "video",
          livePhotoUrl: "http://localhost/a/1.MOV",
        }),
        selectionMode: false,
        setSelected: vi.fn(),
        selectNext: vi.fn(),
        selectPrevious: vi.fn(),
      });

      const { container } = render(<FullscreenViewer />);

      expect(
        screen.queryByRole("button", { name: "Play live photo" }),
      ).not.toBeInTheDocument();
      expect(container.querySelector("video")).not.toBeNull();
    });

    it("clicking live photo button shows the live video and hides the still image", () => {
      useSelectionContextMock.mockReturnValue({
        selected: createPhoto({ livePhotoUrl: "http://localhost/a/1.MOV" }),
        selectionMode: false,
        setSelected: vi.fn(),
        selectNext: vi.fn(),
        selectPrevious: vi.fn(),
      });

      const { container } = render(<FullscreenViewer />);

      expect(screen.getByRole("img", { name: "1.jpg" })).toBeInTheDocument();
      expect(container.querySelector("video")).toBeNull();

      // Feedback #136: the toggle used to give no visual sign of which
      // state it was in.
      expect(screen.getByRole("button", { name: "Play live photo" })).toHaveAttribute(
        "aria-pressed",
        "false",
      );

      fireEvent.click(screen.getByRole("button", { name: "Play live photo" }));

      expect(screen.queryByRole("img", { name: "1.jpg" })).not.toBeInTheDocument();
      expect(
        container.querySelector("video[src='http://localhost/a/1.MOV']"),
      ).not.toBeNull();
      expect(screen.getByRole("button", { name: "Show photo" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Show photo" })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
    });

    it("clicking live photo button again switches back to the still image", () => {
      useSelectionContextMock.mockReturnValue({
        selected: createPhoto({ livePhotoUrl: "http://localhost/a/1.MOV" }),
        selectionMode: false,
        setSelected: vi.fn(),
        selectNext: vi.fn(),
        selectPrevious: vi.fn(),
      });

      const { container } = render(<FullscreenViewer />);

      fireEvent.click(screen.getByRole("button", { name: "Play live photo" }));
      fireEvent.click(screen.getByRole("button", { name: "Show photo" }));

      expect(screen.getByRole("img", { name: "1.jpg" })).toBeInTheDocument();
      expect(container.querySelector("video[src='http://localhost/a/1.MOV']")).toBeNull();
    });
  });

  describe("on a phone-sized screen", () => {
    const originalMatchMedia = window.matchMedia;
    beforeEach(() => {
      window.matchMedia = vi.fn((query: string) => ({
        matches: query === COMPACT_VIEWER_QUERY,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })) as unknown as typeof window.matchMedia;
    });
    afterEach(() => {
      window.matchMedia = originalMatchMedia;
    });

    it("trades the toolbar for a top bar with an overflow menu", () => {
      useSelectionContextMock.mockReturnValue({
        selected: createPhoto(),
        selectionMode: false,
        setSelected: vi.fn(),
        selectNext: vi.fn(),
        selectPrevious: vi.fn(),
      });
      render(<FullscreenViewer />);

      expect(screen.getByRole("button", { name: "More options" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Share item" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Download item" })).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "More options" }));
      expect(screen.getByRole("menuitem", { name: "Download" })).toBeInTheDocument();
    });

    it("hides and shows the controls on a single tap of the photo, and still zooms on a double tap", async () => {
      useSelectionContextMock.mockReturnValue({
        selected: createPhoto(),
        selectionMode: false,
        setSelected: vi.fn(),
        selectNext: vi.fn(),
        selectPrevious: vi.fn(),
      });
      const { container } = render(<FullscreenViewer />);
      const layout = container.querySelector(`.${css.viewerLayout}`) as HTMLElement;
      const image = screen.getByRole("img", { name: "1.jpg" });
      const tap = () => {
        fireEvent.pointerDown(image, { pointerId: 1, pointerType: "touch" });
        fireEvent.pointerUp(image, { pointerId: 1, pointerType: "touch" });
      };

      tap();
      await waitFor(() => expect(layout).toHaveAttribute("data-chrome-hidden"));
      await new Promise((resolve) => setTimeout(resolve, 350));
      tap();
      await waitFor(() => expect(layout).not.toHaveAttribute("data-chrome-hidden"));

      await new Promise((resolve) => setTimeout(resolve, 350));
      const box = container.querySelector(`.${swipeCss.box}`) as HTMLElement;
      tap();
      tap();
      expect(box.style.transform).toContain("scale(2.5)");
      await new Promise((resolve) => setTimeout(resolve, 350));
      expect(layout).not.toHaveAttribute("data-chrome-hidden");
    });
  });
});
