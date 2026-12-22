import { beforeEach, describe, expect, it, vi } from "vitest";

const isPasskeyAvailable = vi.fn<() => Promise<boolean>>();
const fetchAccount = vi.fn();
const fetchPasskeys = vi.fn();

vi.mock("../../auth", () => ({ isPasskeyAvailable: () => isPasskeyAvailable() }));
vi.mock("../../api/account", () => ({
  fetchAccount: () => fetchAccount(),
  fetchPasskeys: () => fetchPasskeys(),
}));

const { rememberPasskeyPromptSkipped, shouldOfferPasskey } =
  await import("./passkeyPrompt");

describe("shouldOfferPasskey", () => {
  beforeEach(() => {
    localStorage.clear();
    isPasskeyAvailable.mockResolvedValue(true);
    fetchAccount.mockResolvedValue({ username: "admin", passkeysAvailable: true });
    fetchPasskeys.mockResolvedValue([]);
  });

  it("offers a passkey to an account that has none", async () => {
    expect(await shouldOfferPasskey("admin")).toBe(true);
  });

  it("does not offer one to an account that already has a passkey", async () => {
    fetchPasskeys.mockResolvedValue([
      { credentialId: "c1", name: null, transports: null, createdAt: 0 },
    ]);
    expect(await shouldOfferPasskey("admin")).toBe(false);
  });

  it("does not ask again on this device after Skip, for that account only", async () => {
    rememberPasskeyPromptSkipped("Admin");
    expect(await shouldOfferPasskey("admin")).toBe(false);
    expect(await shouldOfferPasskey("someone-else")).toBe(true);
  });

  it("does not offer one when the browser or the server can't do passkeys", async () => {
    isPasskeyAvailable.mockResolvedValueOnce(false);
    expect(await shouldOfferPasskey("admin")).toBe(false);
    fetchAccount.mockResolvedValueOnce({ username: "admin", passkeysAvailable: false });
    expect(await shouldOfferPasskey("admin")).toBe(false);
  });

  it("does not offer one when it can't find out", async () => {
    fetchPasskeys.mockRejectedValueOnce(new Error("offline"));
    expect(await shouldOfferPasskey("admin")).toBe(false);
  });
});
