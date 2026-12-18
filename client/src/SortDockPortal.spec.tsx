import { render, screen } from "@testing-library/react";
import { afterEach, vi } from "vitest";
import { SortDockPortal, SortDockProvider, useSortSheetSlot } from "./SortDockPortal";

const SheetSlot = () => <div data-testid="sheet-slot" ref={useSortSheetSlot()} />;

const stubScreen = (narrow: boolean) =>
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: narrow && query === "(max-width: 720px)",
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));

describe("SortDockPortal", () => {
  it("renders children into the provided host", () => {
    const host = document.createElement("div");
    host.setAttribute("data-testid", "sort-dock-host");
    document.body.appendChild(host);

    render(
      <SortDockProvider host={host}>
        <SortDockPortal>
          <button type="button">Portal child</button>
        </SortDockPortal>
      </SortDockProvider>,
    );

    expect(screen.getByTestId("sort-dock-host")).toContainElement(
      screen.getByRole("button", { name: "Portal child" }),
    );

    host.remove();
  });

  it("renders nothing when no host is available", () => {
    const { container } = render(
      <SortDockProvider host={null}>
        <SortDockPortal>
          <button type="button">Portal child</button>
        </SortDockPortal>
      </SortDockProvider>,
    );

    expect(screen.queryByRole("button", { name: "Portal child" })).toBeNull();
    expect(container).toBeEmptyDOMElement();
  });

  describe("with a slot in the Filters sheet", () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    const renderBoth = () => {
      const dock = document.createElement("div");
      dock.setAttribute("data-testid", "sort-dock-host");
      document.body.appendChild(dock);
      render(
        <SortDockProvider host={dock}>
          <SheetSlot />
          <SortDockPortal>
            <button type="button">Portal child</button>
          </SortDockPortal>
        </SortDockProvider>,
      );
      return dock;
    };

    it("moves into the sheet on a phone-width screen", () => {
      stubScreen(true);
      const dock = renderBoth();

      expect(screen.getByTestId("sheet-slot")).toContainElement(
        screen.getByRole("button", { name: "Portal child" }),
      );
      expect(dock).toBeEmptyDOMElement();
      dock.remove();
    });

    it("stays in the floating dock on a wide screen", () => {
      stubScreen(false);
      const dock = renderBoth();

      expect(dock).toContainElement(screen.getByRole("button", { name: "Portal child" }));
      expect(screen.getByTestId("sheet-slot")).toBeEmptyDOMElement();
      dock.remove();
    });
  });
});
