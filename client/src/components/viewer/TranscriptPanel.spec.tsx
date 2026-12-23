import { fireEvent, render, screen } from "@testing-library/react";
import { TranscriptPanel, wordTime } from "./TranscriptPanel";

const segments = [
  { start: 30, end: 34, text: "dddd eeee" },
  { start: 10, end: 20, text: "aaaa bbbb cccc" },
];

/** jsdom doesn't toggle <details> from its summary, so set it open directly. */
const renderOpen = (onSeek = vi.fn()) => {
  const { container } = render(<TranscriptPanel segments={segments} onSeek={onSeek} />);
  const details = container.querySelector("details")!;
  details.open = true;
  fireEvent(details, new Event("toggle"));
  return onSeek;
};

describe("TranscriptPanel", () => {
  it("is collapsed, with no lines rendered, by default", () => {
    const { container } = render(<TranscriptPanel segments={segments} onSeek={vi.fn()} />);
    expect(container.querySelector("details")).not.toHaveAttribute("open");
    expect(screen.queryByText("aaaa")).toBeNull();
  });

  it("lists every line in playback order once opened", () => {
    renderOpen();
    expect(screen.getAllByRole("listitem").map((line) => line.textContent?.trim())).toEqual([
      "0:10aaaa bbbb cccc",
      "0:30dddd eeee",
    ]);
  });

  it("estimates a word's time from its place in the line", () => {
    expect(wordTime(segments[1], 0)).toBe(10);
    expect(wordTime(segments[1], 7)).toBe(15);
  });

  it("plays from the clicked word or time", () => {
    const onSeek = renderOpen();
    fireEvent.click(screen.getByText("bbbb"));
    expect(onSeek).toHaveBeenLastCalledWith(10 + (10 * 5) / 14);
    fireEvent.click(screen.getByRole("button", { name: "Play from 0:30" }));
    expect(onSeek).toHaveBeenLastCalledWith(30);
  });
});
