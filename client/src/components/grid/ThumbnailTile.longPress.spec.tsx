import { act, createEvent, fireEvent, render, screen } from "@testing-library/react";
import type { PhotoItem } from "../../api";
import { SelectionProvider, useSelectionContext } from "../selection/SelectionContext";
import { ThumbnailTile } from "./ThumbnailTile";

const createPhoto = (name: string): PhotoItem => ({
  path: `a/${name}`,
  name,
  mediaType: "photo",
  originalUrl: `http://localhost/a/${name}`,
  thumbnailUrl: `http://localhost/a/${name}`,
  previewUrl: `http://localhost/a/${name}`,
  fullUrl: `http://localhost/a/${name}`,
});

const State = () => {
  const { selectionMode, checkedPaths, selectedPath } = useSelectionContext();
  return (
    <output>
      {`selecting: ${selectionMode}, checked: ${[...checkedPaths].join(" ")}, open: ${selectedPath}`}
    </output>
  );
};

const renderTiles = () => {
  render(
    <SelectionProvider>
      <ThumbnailTile photo={createPhoto("1.jpg")} />
      <ThumbnailTile photo={createPhoto("2.jpg")} />
      <State />
    </SelectionProvider>,
  );
  return {
    first: screen.getByRole("button", { name: "1.jpg" }),
    second: screen.getByRole("button", { name: "2.jpg" }),
    state: screen.getByRole("status"),
  };
};

const finger = { pointerType: "touch", isPrimary: true, button: 0, clientX: 50, clientY: 50 };
const mouse = { ...finger, pointerType: "mouse" };

const wait = (ms: number) =>
  act(() => {
    vi.advanceTimersByTime(ms);
  });

/** Fires the browser's "about to show my menu" event; true if the page refused it. */
const contextMenuRefused = (tile: HTMLElement) => {
  const event = createEvent.contextMenu(tile);
  fireEvent(tile, event);
  return event.defaultPrevented;
};

const tap = (tile: HTMLElement) => {
  fireEvent.pointerDown(tile, finger);
  fireEvent.pointerUp(tile, finger);
  fireEvent.click(tile);
};

describe("holding a thumbnail", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("starts selecting with that photo, and taps then add and remove others", () => {
    const { first, second, state } = renderTiles();

    fireEvent.pointerDown(first, finger);
    wait(600);
    expect(state).toHaveTextContent("selecting: true, checked: a/1.jpg, open: null");

    // Lifting the finger neither opens the photo nor unchecks it.
    fireEvent.pointerUp(first, finger);
    fireEvent.click(first);
    expect(state).toHaveTextContent("selecting: true, checked: a/1.jpg, open: null");

    tap(second);
    expect(state).toHaveTextContent("checked: a/1.jpg a/2.jpg, open: null");

    // Unchecking the last photo leaves selection mode, so a tap opens again.
    tap(first);
    tap(second);
    expect(state).toHaveTextContent("selecting: false, checked: , open: null");
    tap(second);
    expect(state).toHaveTextContent("open: a/2.jpg");
  });

  it("ignores the lift even when something else has moved under the finger", () => {
    const { first, second, state } = renderTiles();

    fireEvent.pointerDown(first, finger);
    wait(600);
    fireEvent.pointerUp(second, finger);
    fireEvent.click(second);
    expect(state).toHaveTextContent("checked: a/1.jpg, open: null");

    // Only that one click: the next tap counts.
    tap(second);
    expect(state).toHaveTextContent("checked: a/1.jpg a/2.jpg");
  });

  it("counts the next tap when the phone sends no click for the lift", () => {
    const { first, second, state } = renderTiles();

    fireEvent.pointerDown(first, finger);
    wait(600);
    fireEvent.pointerUp(first, finger);
    tap(second);
    expect(state).toHaveTextContent("checked: a/1.jpg a/2.jpg");
  });

  it("takes the phone's image menu as the long press instead of showing it", () => {
    const { first, state } = renderTiles();

    // The phone can decide it's a long press before the page's own timer does.
    fireEvent.pointerDown(first, finger);
    wait(400);
    expect(contextMenuRefused(first)).toBe(true);
    expect(state).toHaveTextContent("checked: a/1.jpg");

    // The timer that was running doesn't then uncheck it.
    wait(600);
    expect(state).toHaveTextContent("checked: a/1.jpg");
  });

  it("refuses a menu that arrives after the hold already selected", () => {
    const { first, state } = renderTiles();

    fireEvent.pointerDown(first, finger);
    wait(600);
    expect(contextMenuRefused(first)).toBe(true);
    // Refused wherever it lands: the selection bar may now be under the finger.
    expect(contextMenuRefused(state)).toBe(true);
    expect(state).toHaveTextContent("checked: a/1.jpg");
  });

  it("puts up with a finger that wobbles, but not one that scrolls", () => {
    const { first, second, state } = renderTiles();

    fireEvent.pointerDown(first, finger);
    fireEvent.pointerMove(first, { ...finger, clientY: 60 });
    wait(600);
    fireEvent.pointerUp(first, finger);
    expect(state).toHaveTextContent("checked: a/1.jpg");

    fireEvent.pointerDown(second, finger);
    fireEvent.pointerMove(second, { ...finger, clientY: 80 });
    wait(600);
    fireEvent.pointerUp(second, finger);
    expect(state).toHaveTextContent("checked: a/1.jpg, open: null");
  });

  it("does not select when a second finger lands to pinch", () => {
    const { first, state } = renderTiles();

    fireEvent.pointerDown(first, finger);
    fireEvent.pointerDown(first, { ...finger, isPrimary: false });
    wait(600);
    expect(state).toHaveTextContent("selecting: false");
  });

  it("keeps a touch hold from dragging the image, but lets a mouse drag it", () => {
    const { first } = renderTiles();
    const dragRefused = () => {
      const event = createEvent.dragStart(first);
      fireEvent(first, event);
      return event.defaultPrevented;
    };

    fireEvent.pointerDown(first, finger);
    expect(dragRefused()).toBe(true);
    fireEvent.pointerDown(first, mouse);
    expect(dragRefused()).toBe(false);
  });

  it("leaves a mouse's right click to the browser and selects nothing", () => {
    const { first, state } = renderTiles();

    fireEvent.pointerDown(first, { ...mouse, button: 2 });
    expect(contextMenuRefused(first)).toBe(false);
    wait(600);
    expect(state).toHaveTextContent("selecting: false");
  });

  it("still selects when a mouse button is held", () => {
    const { first, state } = renderTiles();

    fireEvent.pointerDown(first, mouse);
    wait(600);
    fireEvent.pointerUp(first, mouse);
    fireEvent.click(first);
    expect(state).toHaveTextContent("checked: a/1.jpg, open: null");
  });
});
