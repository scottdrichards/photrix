import { fireEvent, render, screen, within } from "@testing-library/react";
import type { UnreadableFile } from "@photrix/api-contract";
import { fetchUnreadableFiles, retryUnreadableFiles } from "../../api";
import { UnreadableFilesPanel } from "./UnreadableFilesPanel";

vi.mock("../../api", async () => {
  const actual = await vi.importActual<typeof import("../../api")>("../../api");
  return { ...actual, fetchUnreadableFiles: vi.fn(), retryUnreadableFiles: vi.fn() };
});

const file = (overrides: Partial<UnreadableFile>): UnreadableFile => ({
  path: "/trip/a.jpg",
  sizeInBytes: 2048,
  reason: "incomplete",
  failedAt: Date.UTC(2026, 0, 2),
  ...overrides,
});

describe("UnreadableFilesPanel", () => {
  it("groups files by folder and says in plain words why each can't be read", async () => {
    vi.mocked(fetchUnreadableFiles).mockResolvedValue([
      file({}),
      file({ path: "/trip/b.heic", reason: "wrong-type", contains: "video" }),
      file({ path: "/root.png", reason: "damaged" }),
    ]);
    render(<UnreadableFilesPanel />);

    expect(await screen.findByText("/trip (2)")).toBeInTheDocument();
    expect(screen.getByText(/3 files in the library/)).toBeInTheDocument();
    const row = screen.getByText("b.heic").closest("li")!;
    expect(
      within(row).getByText("The file holds a video, which doesn't match its name."),
    ).toBeInTheDocument();
  });

  it("retries one file, or all of them", async () => {
    vi.mocked(fetchUnreadableFiles).mockResolvedValue([file({})]);
    vi.mocked(retryUnreadableFiles).mockResolvedValue({ queued: 1 });
    render(<UnreadableFilesPanel />);

    fireEvent.click(await screen.findByRole("button", { name: "Try a.jpg again" }));
    expect(await screen.findByText(/Trying 1 file again/)).toBeInTheDocument();
    expect(retryUnreadableFiles).toHaveBeenLastCalledWith("/trip/a.jpg");

    fireEvent.click(screen.getByRole("button", { name: "Try all again" }));
    expect(await screen.findByText(/Trying 1 file again/)).toBeInTheDocument();
    expect(retryUnreadableFiles).toHaveBeenLastCalledWith(undefined);
  });

  it("says so when there are none, and when the list can't be loaded", async () => {
    vi.mocked(fetchUnreadableFiles).mockResolvedValueOnce([]);
    const { unmount } = render(<UnreadableFilesPanel />);
    expect(await screen.findByText(/Every file .* can be read/)).toBeInTheDocument();
    unmount();

    vi.mocked(fetchUnreadableFiles).mockRejectedValueOnce(new Error("offline"));
    render(<UnreadableFilesPanel />);
    expect(await screen.findByRole("alert")).toHaveTextContent("offline");
  });
});
