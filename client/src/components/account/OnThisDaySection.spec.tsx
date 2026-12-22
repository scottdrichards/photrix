import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { resetInstallStateForTests } from "../../install";
import { syncPush } from "../../push";
import { OnThisDaySection } from "./OnThisDaySection";

const api = vi.hoisted(() => ({
  fetchPushKey: vi.fn(),
  savePushSubscription: vi.fn(),
  deletePushSubscription: vi.fn(),
}));
vi.mock("../../api/push", () => api);
vi.mock("../../logFailure", () => ({ logFailure: () => () => undefined }));
const auth = vi.hoisted(() => ({ hasAccountSession: vi.fn(), isShareView: vi.fn() }));
vi.mock("../../auth", () => auth);

let subscription: { endpoint: string; options: object; unsubscribe: () => Promise<boolean> } | null;
const subscribe = vi.fn();
const requestPermission = vi.fn();

const stubDisplay = (installed: boolean) =>
  vi.stubGlobal("matchMedia", () => ({ matches: installed }));

beforeEach(() => {
  resetInstallStateForTests();
  subscription = null;
  const make = () =>
    (subscription = {
      endpoint: "https://push.example/1",
      options: {},
      unsubscribe: async () => {
        subscription = null;
        return true;
      },
    });
  subscribe.mockReset().mockImplementation(async () => make());
  requestPermission.mockReset().mockResolvedValue("granted");
  api.fetchPushKey.mockReset().mockResolvedValue("KEY");
  api.savePushSubscription.mockReset().mockResolvedValue({ ok: true });
  api.deletePushSubscription.mockReset().mockResolvedValue({ ok: true });
  auth.hasAccountSession.mockReturnValue(true);
  auth.isShareView.mockReturnValue(false);
  const registration = { pushManager: { subscribe, getSubscription: async () => subscription } };
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: { ready: Promise.resolve(registration), getRegistration: async () => registration },
  });
  vi.stubGlobal("PushManager", class {});
  vi.stubGlobal("Notification", { requestPermission });
  stubDisplay(true);
});

afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "serviceWorker");
});

describe("OnThisDaySection", () => {
  it("turns on and off, asking permission only on the click", async () => {
    render(<OnThisDaySection isOpen />);
    const on = await screen.findByRole("button", { name: "Turn on" });
    expect(requestPermission).not.toHaveBeenCalled();

    fireEvent.click(on);
    const off = await screen.findByRole("button", { name: "Turn off" });
    expect(subscribe).toHaveBeenCalledWith({ userVisibleOnly: true, applicationServerKey: "KEY" });
    expect(api.savePushSubscription).toHaveBeenCalledWith(subscription);

    await waitFor(() => expect(off).toBeEnabled());
    fireEvent.click(off);
    await screen.findByRole("button", { name: "Turn on" });
    expect(subscription).toBeNull();
    expect(api.deletePushSubscription).toHaveBeenCalledWith("https://push.example/1");
  });

  it("stays off when permission is refused", async () => {
    requestPermission.mockResolvedValue("denied");
    render(<OnThisDaySection isOpen />);
    fireEvent.click(await screen.findByRole("button", { name: "Turn on" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("blocked");
    expect(subscribe).not.toHaveBeenCalled();
  });

  it("drops the browser's subscription when the server doesn't save it", async () => {
    api.savePushSubscription.mockRejectedValue(new Error("500"));
    render(<OnThisDaySection isOpen />);
    fireEvent.click(await screen.findByRole("button", { name: "Turn on" }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(subscription).toBeNull();
  });

  it("is hidden in a browser tab", () => {
    stubDisplay(false);
    render(<OnThisDaySection isOpen />);
    expect(api.fetchPushKey).not.toHaveBeenCalled();
    expect(screen.queryByText("On this day")).not.toBeInTheDocument();
  });

  it("is hidden when the server sends no notifications", async () => {
    api.fetchPushKey.mockResolvedValue(null);
    render(<OnThisDaySection isOpen />);
    await waitFor(() => expect(api.fetchPushKey).toHaveBeenCalled());
    expect(screen.queryByText("On this day")).not.toBeInTheDocument();
  });
});

describe("syncPush", () => {
  it("registers a device that is on again, and leaves one that is off alone", async () => {
    await syncPush();
    expect(api.savePushSubscription).not.toHaveBeenCalled();

    const on = { endpoint: "https://push.example/2", options: {}, unsubscribe: vi.fn() };
    subscription = on;
    await syncPush();
    expect(api.savePushSubscription).toHaveBeenCalledWith(on);
    expect(subscribe).not.toHaveBeenCalled();
  });

  it("does nothing in a share view", async () => {
    subscription = { endpoint: "https://push.example/2", options: {}, unsubscribe: vi.fn() };
    auth.isShareView.mockReturnValue(true);
    await syncPush();
    expect(api.savePushSubscription).not.toHaveBeenCalled();
  });
});
