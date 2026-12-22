import { isPasskeyAvailable } from "../../auth";
import { fetchAccount, fetchPasskeys } from "../../api/account";
import { readStorage, writeStorage } from "../../storage";

// After a password sign-in the login screen used to offer "Save a passkey?"
// every single time, even to an account that already had one, and even right
// after the same person had said Skip on the same device. It now asks only
// when a passkey would help: the browser and server both support them, the
// account has none yet, and nobody has said Skip for that account here.
// The Account panel still adds a passkey any time.

const skippedKey = (username: string) =>
  `photrix.passkeyPromptSkipped.${username.trim().toLowerCase()}`;

/** Remembers, on this device, that the person said no to a passkey for this account. */
export const rememberPasskeyPromptSkipped = (username: string): void =>
  writeStorage(skippedKey(username), "1");

/**
 * Whether to offer to save a passkey after a password sign-in. Any failure to
 * find out means no: a missed offer costs nothing, the Account panel has it.
 */
export const shouldOfferPasskey = async (username: string): Promise<boolean> => {
  if (readStorage(skippedKey(username)) === "1") return false;
  if (!(await isPasskeyAvailable())) return false;
  try {
    const [account, passkeys] = await Promise.all([fetchAccount(), fetchPasskeys()]);
    return account.passkeysAvailable && passkeys.length === 0;
  } catch {
    return false;
  }
};
