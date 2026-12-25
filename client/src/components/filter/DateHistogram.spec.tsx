import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { DateHistogram } from "./DateHistogram";

const fetchDateHistogramMock = vi.fn();
const setFilterMock = vi.fn();
const useFilterContextMock = vi.fn();

vi.mock("../../api", async () => {
  const actual = await vi.importActual<typeof import("../../api")>("../../api");
  return {
    ...actual,
    fetchDateHistogram: (...args: unknown[]) => fetchDateHistogramMock(...args),
  };
});

vi.mock("./FilterContext", () => ({
  useFilter: () => useFilterContextMock(),
}));

describe("DateHistogram", () => {
  beforeAll(() => {
    class FakeResizeObserver {
      constructor(private readonly callback: ResizeObserverCallback) {}

      observe = () => {
        this.callback(
          [{ contentRect: { width: 640 } } as ResizeObserverEntry],
          this as unknown as ResizeObserver,
        );
      };

      disconnect = () => undefined;
    }

    // @ts-expect-error test override
    globalThis.ResizeObserver = FakeResizeObserver;
  });

  beforeEach(() => {
    fetchDateHistogramMock.mockReset();
    setFilterMock.mockReset();
    useFilterContextMock.mockReturnValue({
      filter: {
        includeSubfolders: false,
        path: "",
        ratingFilter: null,
        mediaTypeFilter: "all",
        locationBounds: null,
        dateRange: null,
        peopleInImageFilter: [],
      },
      setFilter: setFilterMock,
    });
  });

  it("loads histogram data and renders date labels", async () => {
    fetchDateHistogramMock.mockResolvedValueOnce({
      buckets: [{ start: 1700000000000, end: 1700086400000, count: 2 }],
      bucketSizeMs: 86400000,
      minDate: 1700000000000,
      maxDate: 1700086400000,
      grouping: "day",
    });

    render(<DateHistogram label="Date range" />);

    expect(screen.getByText("Loading dates")).toBeInTheDocument();

    await waitFor(() => {
      expect(fetchDateHistogramMock).toHaveBeenCalledTimes(1);
      expect(screen.queryByText("Loading dates")).not.toBeInTheDocument();
    });
  });

  it("narrows the bars by every other active filter, but not the date range (feedback #189)", async () => {
    const others = {
      ratingFilter: { rating: 4, atLeast: true },
      mediaTypeFilter: "photo",
      locationBounds: { west: -1, east: 1, north: 1, south: -1 },
      peopleInImageFilter: ["Ana"],
      faceClusterFilter: ["person-7"],
      faceClusterMatchMode: "any",
      faceAttributeFilter: { attributes: ["smiling"] },
      cameraModelFilter: ["R6"],
      lensFilter: ["RF 50mm"],
    };
    useFilterContextMock.mockReturnValue({
      filter: {
        includeSubfolders: true,
        path: "2024/",
        dateRange: { start: 1700000000000, end: 1700086400000 },
        ...others,
      },
      setFilter: setFilterMock,
    });
    fetchDateHistogramMock.mockResolvedValue({
      buckets: [{ start: 1700000000000, end: 1700086400000, count: 2 }],
      bucketSizeMs: 86400000,
      minDate: 1700000000000,
      maxDate: 1700086400000,
      grouping: "day",
    });

    render(<DateHistogram />);

    await waitFor(() => expect(fetchDateHistogramMock).toHaveBeenCalled());
    expect(fetchDateHistogramMock.mock.calls[0][0]).toMatchObject({
      includeSubfolders: true,
      path: "2024/",
      dateRange: null,
      ...others,
    });
  });

  it("clears active date range via clear button", async () => {
    useFilterContextMock.mockReturnValue({
      filter: {
        includeSubfolders: false,
        path: "",
        ratingFilter: null,
        mediaTypeFilter: "all",
        locationBounds: null,
        dateRange: { start: 1700000000000, end: 1700086400000 },
        peopleInImageFilter: [],
      },
      setFilter: setFilterMock,
    });

    fetchDateHistogramMock.mockResolvedValueOnce({
      buckets: [{ start: 1700000000000, end: 1700086400000, count: 2 }],
      bucketSizeMs: 86400000,
      minDate: 1700000000000,
      maxDate: 1700086400000,
      grouping: "day",
    });

    render(<DateHistogram />);

    const clearButton = await screen.findByRole("button", { name: "Clear" });
    fireEvent.click(clearButton);

    // Feedback #138: clearing must produce `undefined` (no filter), not the
    // filter-contract's NONE sentinel (`null`, "match photos with no date").
    expect(setFilterMock).toHaveBeenCalledWith({ dateRange: undefined });
  });

  it("selects the clicked bucket's range on a single click", async () => {
    fetchDateHistogramMock.mockResolvedValueOnce({
      buckets: [
        { start: 1700000000000, end: 1700086400000, count: 2 },
        { start: 1700086400000, end: 1700172800000, count: 5 },
      ],
      bucketSizeMs: 86400000,
      minDate: 1700000000000,
      maxDate: 1700172800000,
      grouping: "day",
    });

    const { container } = render(<DateHistogram />);

    await waitFor(() => {
      expect(screen.queryByText("Loading dates")).not.toBeInTheDocument();
    });

    const overlay = container.querySelector(
      'svg rect[pointer-events="all"]',
    ) as SVGRectElement;
    fireEvent.pointerDown(overlay, { clientX: 0, pointerId: 1 });
    fireEvent.pointerUp(overlay, { clientX: 0, pointerId: 1 });

    // Whole days, from the bar's first day to its last.
    expect(setFilterMock).toHaveBeenCalledWith({
      dateRange: {
        start: new Date(1700000000000).setHours(0, 0, 0, 0),
        end: new Date(1700086400000 - 1).setHours(23, 59, 59, 999),
      },
    });
  });

  it("picks exact dates from the From and To fields, as whole days", async () => {
    fetchDateHistogramMock.mockResolvedValue({
      buckets: [{ start: 1700000000000, end: 1700086400000, count: 2 }],
      bucketSizeMs: 86400000,
      minDate: 1700000000000,
      maxDate: 1700086400000,
      grouping: "day",
    });
    useFilterContextMock.mockReturnValue({
      filter: {
        includeSubfolders: false,
        path: "",
        mediaTypeFilter: "all",
        dateRange: { start: new Date(2024, 5, 1).getTime(), end: new Date(2024, 5, 30, 23, 59, 59, 999).getTime() },
        peopleInImageFilter: [],
      },
      setFilter: setFilterMock,
    });

    render(<DateHistogram />);

    const from = screen.getByLabelText("From");
    const to = screen.getByLabelText("To");
    expect(from).toHaveValue("2024-06-01");
    expect(to).toHaveValue("2024-06-30");

    fireEvent.change(from, { target: { value: "2024-06-12" } });
    expect(setFilterMock).toHaveBeenLastCalledWith({
      dateRange: { start: new Date(2024, 5, 12).getTime(), end: new Date(2024, 5, 30, 23, 59, 59, 999).getTime() },
    });

    fireEvent.change(to, { target: { value: "2024-06-14" } });
    expect(setFilterMock).toHaveBeenLastCalledWith({
      dateRange: { start: new Date(2024, 5, 1).getTime(), end: new Date(2024, 5, 14, 23, 59, 59, 999).getTime() },
    });

    // A From after the To narrows to that one day.
    fireEvent.change(from, { target: { value: "2024-07-04" } });
    expect(setFilterMock).toHaveBeenLastCalledWith({
      dateRange: { start: new Date(2024, 6, 4).getTime(), end: new Date(2024, 6, 4, 23, 59, 59, 999).getTime() },
    });

    // A year still being typed isn't a date yet.
    setFilterMock.mockClear();
    fireEvent.change(from, { target: { value: "0002-06-12" } });
    expect(setFilterMock).not.toHaveBeenCalled();
    expect(from).toHaveValue("0002-06-12");
  });

  it("offers last year and this year as one tap", async () => {
    fetchDateHistogramMock.mockResolvedValue({
      buckets: [],
      bucketSizeMs: 0,
      minDate: null,
      maxDate: null,
      grouping: "day",
    });

    render(<DateHistogram />);

    const lastYear = new Date().getFullYear() - 1;
    fireEvent.click(screen.getByRole("button", { name: String(lastYear) }));
    expect(setFilterMock).toHaveBeenLastCalledWith({
      dateRange: { start: new Date(lastYear, 0, 1).getTime(), end: new Date(lastYear, 11, 31, 23, 59, 59, 999).getTime() },
    });
    fireEvent.click(screen.getByRole("button", { name: "This year" }));
    expect(setFilterMock).toHaveBeenLastCalledWith({
      dateRange: {
        start: new Date(lastYear + 1, 0, 1).getTime(),
        end: new Date(lastYear + 1, 11, 31, 23, 59, 59, 999).getTime(),
      },
    });
  });

  it("keeps the chosen dates as picked when the bars load, even past the first and last photo", async () => {
    const chosen = { start: new Date(2023, 0, 1).getTime(), end: new Date(2023, 11, 31, 23, 59, 59, 999).getTime() };
    useFilterContextMock.mockReturnValue({
      filter: { includeSubfolders: false, path: "", mediaTypeFilter: "all", dateRange: chosen, peopleInImageFilter: [] },
      setFilter: setFilterMock,
    });
    fetchDateHistogramMock.mockResolvedValue({
      buckets: [{ start: 1700000000000, end: 1700086400000, count: 2 }],
      bucketSizeMs: 86400000,
      minDate: 1700000000000,
      maxDate: 1700086400000,
      grouping: "day",
    });

    render(<DateHistogram />);

    await waitFor(() => expect(screen.queryByText("Loading dates")).not.toBeInTheDocument());
    expect(setFilterMock).not.toHaveBeenCalled();
  });

  it("zooms the bars in on the chosen dates and back out", async () => {
    const chosen = { start: new Date(2024, 5, 1).getTime(), end: new Date(2024, 5, 30, 23, 59, 59, 999).getTime() };
    useFilterContextMock.mockReturnValue({
      filter: { includeSubfolders: false, path: "", mediaTypeFilter: "all", dateRange: chosen, peopleInImageFilter: [] },
      setFilter: setFilterMock,
    });
    fetchDateHistogramMock.mockResolvedValue({
      buckets: [{ start: 1700000000000, end: 1700086400000, count: 2 }],
      bucketSizeMs: 86400000,
      minDate: 1700000000000,
      maxDate: 1700086400000,
      grouping: "day",
    });

    render(<DateHistogram />);
    await waitFor(() => expect(fetchDateHistogramMock).toHaveBeenCalledTimes(1));
    expect(fetchDateHistogramMock.mock.lastCall?.[0]).toMatchObject({ dateRange: null });

    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    await waitFor(() => expect(fetchDateHistogramMock).toHaveBeenCalledTimes(2));
    expect(fetchDateHistogramMock.mock.lastCall?.[0]).toMatchObject({ dateRange: chosen });

    fireEvent.click(screen.getByRole("button", { name: "Show all dates" }));
    await waitFor(() => expect(fetchDateHistogramMock).toHaveBeenCalledTimes(3));
    expect(fetchDateHistogramMock.mock.lastCall?.[0]).toMatchObject({ dateRange: null });
  });

  it("renders error message when histogram fetch fails", async () => {
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    fetchDateHistogramMock.mockRejectedValueOnce(new Error("histogram failed"));

    render(<DateHistogram />);

    expect(await screen.findByText("histogram failed")).toBeInTheDocument();
    consoleErrorSpy.mockRestore();
  });
});
