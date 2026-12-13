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

  it("leaves nothing behind after a tap when the same instance shows another photo", () => {
    // A mobile tap fires touch pointer events, then emulated mouse events
    // (mouseover/mouseenter/mousemove), then focus and click, and the browser
    // never sends the matching leave. The viewer reuses one StarRating across
    // photos, so anything that latched here showed up on the next photo.
    const onChange = vi.fn();
    const { rerender } = render(<StarRating value={0} onChange={onChange} />);
    const target = star(3);
    fireEvent.pointerOver(target, { pointerType: "touch" });
    fireEvent.pointerEnter(target, { pointerType: "touch" });
    fireEvent.pointerDown(target, { pointerType: "touch" });
    fireEvent.pointerUp(target, { pointerType: "touch" });
    fireEvent.mouseOver(target);
    fireEvent.mouseEnter(target);
    fireEvent.mouseMove(target);
    fireEvent.mouseDown(target);
    target.focus();
    fireEvent.mouseUp(target);
    fireEvent.click(target);
    expect(onChange).toHaveBeenCalledWith(3);

    rerender(<StarRating value={3} onChange={onChange} />);
    expect(filledStars()).toEqual([1, 2, 3]);
    expect(previewStars()).toEqual([]);

    // Next photo, unrated: no fill and no preview, even though star 3 still
    // has focus and never got a pointer/mouse leave.
    rerender(<StarRating value={0} onChange={onChange} />);
    expect(filledStars()).toEqual([]);
    expect(previewStars()).toEqual([]);
    expect(star(3)).toHaveAttribute("aria-pressed", "false");
  });

  it("ignores emulated mouse events for the preview", () => {
    render(<StarRating value={0} onChange={() => {}} />);
    fireEvent.mouseEnter(star(4));
    fireEvent.mouseOver(star(4));
    expect(previewStars()).toEqual([]);
  });
});
