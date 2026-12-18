import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const login = vi.fn<(username: string, password: string) => Promise<boolean>>();
const shouldOfferPasskey = vi.fn<(username: string) => Promise<boolean>>();
const rememberPasskeyPromptSkipped = vi.fn<(username: string) => void>();

vi.mock("../../auth", () => ({
  login: (username: string, password: string) => login(username, password),
  isPasskeyAvailable: async () => true,
  loginWithPasskey: async () => false,
  registerPasskey: async () => true,
}));
vi.mock("./passkeyPrompt", () => ({
  shouldOfferPasskey: (username: string) => shouldOfferPasskey(username),
  rememberPasskeyPromptSkipped: (username: string) =>
    rememberPasskeyPromptSkipped(username),
}));

const { LoginScreen } = await import("./LoginScreen");

const signIn = () => {
  fireEvent.change(screen.getByPlaceholderText("Username"), {
    target: { value: "admin" },
  });
  fireEvent.change(screen.getByPlaceholderText("Password"), { target: { value: "pw" } });
  fireEvent.submit(screen.getByPlaceholderText("Password").closest("form")!);
};

describe("LoginScreen", () => {
  beforeEach(() => {
    login.mockReset().mockResolvedValue(true);
    shouldOfferPasskey.mockReset();
    rememberPasskeyPromptSkipped.mockReset();
  });

  it("goes straight in when a passkey would not help", async () => {
    shouldOfferPasskey.mockResolvedValue(false);
    const onAuthenticated = vi.fn();
    render(<LoginScreen onAuthenticated={onAuthenticated} />);

    signIn();

    await waitFor(() => expect(onAuthenticated).toHaveBeenCalled());
    expect(shouldOfferPasskey).toHaveBeenCalledWith("admin");
    expect(
      screen.queryByRole("button", { name: "Save passkey" }),
    ).not.toBeInTheDocument();
  });

  it("offers a passkey, and remembers Skip", async () => {
    shouldOfferPasskey.mockResolvedValue(true);
    const onAuthenticated = vi.fn();
    render(<LoginScreen onAuthenticated={onAuthenticated} />);

    signIn();
    fireEvent.click(await screen.findByRole("button", { name: "Skip" }));

    expect(rememberPasskeyPromptSkipped).toHaveBeenCalledWith("admin");
    expect(onAuthenticated).toHaveBeenCalled();
  });
});
