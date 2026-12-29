import { fireEvent, render, screen } from "@testing-library/react";
import { useEffect } from "react";
import type { PhotoItem } from "../../api";
import { updatePhotoMetadata } from "../../api";

vi.mock("../../api", async () => {
  const actual = await vi.importActual<typeof import("../../api")>("../../api");
  return { ...actual, updatePhotoMetadata: vi.fn(() => Promise.resolve()) };
});
import { SelectionActionBar } from "./SelectionActionBar";
import { SelectionProvider, useSelectionContext } from "../selection/SelectionContext";
import { FilterProvider } from "../filter/FilterContext";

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

const SelectionModeWithCheckedItem = () => {
  const { setItems, toggleChecked } = useSelectionContext();

  useEffect(() => {
    const photo = createPhoto();
    setItems([photo]);
    toggleChecked(photo);
  }, [setItems, toggleChecked]);

  return null;
};

const renderSelectionModeWithCheckedItem = () =>
  render(
    <FilterProvider>
      <SelectionProvider>
        <SelectionModeWithCheckedItem />
        <SelectionActionBar />
      </SelectionProvider>
    </FilterProvider>,
  );

describe("SelectionActionBar", () => {
  it("renders nothing while nothing is checked", () => {
    render(
      <FilterProvider>
        <SelectionProvider>
          <SelectionActionBar />
        </SelectionProvider>
      </FilterProvider>,
    );

    expect(screen.queryByRole("toolbar")).not.toBeInTheDocument();
  });

  // Feedback #142: Share/Download used to live in a second, independent
  // floating bar (ViewToggle's own selection pill) with its own "N selected"
  // count and exit action, duplicating this bar's. They're both here now.
  it("shows share and download actions once something is checked", () => {
    renderSelectionModeWithCheckedItem();

    expect(screen.getByText("1 selected")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /share/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /download/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /exit selection/i })).toBeInTheDocument();
  });

  it("opens the download quality dialog from this bar", () => {
    renderSelectionModeWithCheckedItem();

    fireEvent.click(screen.getByRole("button", { name: /download/i }));

    expect(screen.getByRole("heading", { name: "Download 1 item" })).toBeInTheDocument();
  });

  it("puts the rating back and says so when the server rejects it", async () => {
    vi.mocked(updatePhotoMetadata).mockRejectedValueOnce(new Error("status 500"));
    renderSelectionModeWithCheckedItem();

    fireEvent.click(screen.getByRole("button", { name: "4 stars" }));
    // Shown at once, before the server answers.
    expect(screen.getByRole("button", { name: "4 stars" })).toHaveAttribute("aria-pressed", "true");

    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't save that change");
    expect(screen.getByRole("button", { name: "4 stars" })).toHaveAttribute("aria-pressed", "false");
  });
});
