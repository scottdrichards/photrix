import { createECDH } from "node:crypto";
import { config } from "../config/config.ts";

/** The VAPID key pair, or null while notifications are off. Only the private half is configured. */
export const vapidKeys = (): { publicKey: string; privateKey: string } | null => {
  const { vapidPrivateKey: privateKey } = config().push;
  if (!privateKey) return null;
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(privateKey, "base64url");
  return { publicKey: ecdh.getPublicKey("base64url"), privateKey };
};
