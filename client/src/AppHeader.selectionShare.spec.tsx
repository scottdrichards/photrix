import { render, screen } from "@testing-library/react";
import { AppHeader } from "./AppHeader";

vi.mock("./components/search/SearchBar", () => ({
  SearchBar: () => <div data-testid="search-bar" />,
}));
vi.mock("./components/filter/Filter", () => ({
  Filter: () => <div data-testid="filter" />,
}));
vi.mock("./ShareButton", () => ({
  ShareButton: () => <button type="button">Share</button>,
}));
vi.mock("./DownloadAllButton", () => ({
  DownloadAllButton: ({ total }: { total: number | null }) => (
    <button type="button">Download all {total}</button>
  ),
}));

const props = {
  ownsAccountSession: false,
  viewDescription: null,
  resultCount: 3,
  resultCountIsLowerBound: false,
  theme: "light" as const,
  followsSystem: true,
  onThemeToggle: vi.fn(),
  onOpenSuggestion: vi.fn(),
  onOpenAccount: vi.fn(),
  onOpenStatus: vi.fn(),
};

describe("AppHeader for a link to chosen photos", () => {
  it("shows the link's title and Download all, with no search, filters or re-share", () => {
    render(
      <AppHeader {...props} sharedView selectionShare shareLabel="3 photos · Jun 12 – 14, 2024" />,
    );

    expect(screen.getByTestId("share-title")).toHaveTextContent("3 photos · Jun 12 – 14, 2024");
    expect(screen.getByRole("button", { name: "Download all 3" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Share" })).not.toBeInTheDocument();
    expect(screen.queryByTestId("search-bar")).not.toBeInTheDocument();
    expect(screen.queryByTestId("filter")).not.toBeInTheDocument();
  });

  it("falls back to the count while the title loads", () => {
    render(<AppHeader {...props} sharedView selectionShare />);
    expect(screen.getByTestId("share-title")).toHaveTextContent("3 shared photos");
  });

  it("leaves a view link as it was: search, filters and Share", () => {
    render(<AppHeader {...props} sharedView />);

    expect(screen.getByText("Shared view")).toBeInTheDocument();
    expect(screen.getByTestId("search-bar")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Share" })).toBeInTheDocument();
  });
});
