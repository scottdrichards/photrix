import { fireEvent, render, screen } from "@testing-library/react";
import { StarRating } from "./StarRating";

const star = (n: number) =>
  screen.getByRole("button", { name: `${n} star${n === 1 ? "" : "s"}` });
const filledStars = () =>
  [1, 2, 3, 4, 5].filter((n) => star(n).hasAttribute("data-filled"));
const previewStars = () =>
  [1, 2, 3, 4, 5].filter((n) => star(n).hasAttribute("data-preview"));

describe("StarRating", () => {
  it("fills the saved rating and leaves the fill alone on hover", () => {
    render(<StarRating value={5} onChange={() => {}} />);
    expect(filledStars()).toEqual([1, 2, 3, 4, 5]);

    fireEvent.pointerEnter(star(3));
    expect(filledStars()).toEqual([1, 2, 3, 4, 5]);
    expect(previewStars()).toEqual([1, 2, 3]);
    expect(star(3)).toHaveAttribute("data-preview", "set");
  });

  it("previews with outlines only on an unrated photo", () => {
    render(<StarRating value={null} onChange={() => {}} />);
    fireEvent.pointerEnter(star(4));
    expect(filledStars()).toEqual([]);
    expect(previewStars()).toEqual([1, 2, 3, 4]);
    expect(star(1)).toHaveAttribute("aria-pressed", "false");
  });

  it("marks hovering the saved rating as a clear", () => {
    const onChange = vi.fn();
    render(<StarRating value={3} onChange={onChange} />);
    fireEvent.pointerEnter(star(3));
    expect(star(3)).toHaveAttribute("data-preview", "clear");
    expect(star(3)).toHaveAttribute("title", "Clear rating (3 stars)");
    fireEvent.click(star(3));
    expect(onChange).toHaveBeenCalledWith(0);
  });

  it("drops the preview when the pointer leaves or after a click", () => {
    const onChange = vi.fn();
    render(<StarRating value={0} onChange={onChange} />);
    fireEvent.pointerEnter(star(2));
    expect(previewStars()).toEqual([1, 2]);
    fireEvent.click(star(2));
    expect(onChange).toHaveBeenCalledWith(2);
    expect(previewStars()).toEqual([]);

    fireEvent.pointerEnter(star(4));
    fireEvent.pointerLeave(screen.getByRole("group"));
    expect(previewStars()).toEqual([]);
  });

  it("does not preview on touch", () => {
    render(<StarRating value={0} onChange={() => {}} />);
    fireEvent.pointerEnter(star(4), { pointerType: "touch" });
    expect(previewStars()).toEqual([]);
  });
});
