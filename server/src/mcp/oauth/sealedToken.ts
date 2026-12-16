import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

// Everything the OAuth server hands out (client ids, the pending sign-in in the
// login form, codes, access and refresh tokens) is a small JSON payload
// encrypted and authenticated with AES-256-GCM under a key derived from
// MCP_OAUTH_SECRET. Nothing is stored server-side, so a restart keeps every
// connected app signed in, and nobody can read or forge a token without the
// secret. Each kind gets its own key, so one kind can never pass for another.

export type TokenKind = "client" | "request" | "code" | "access" | "refresh";

const PREFIX = "pxo1";
const IV_BYTES = 12;
const TAG_BYTES = 16;

const keys = new Map<string, Buffer>();
const keyFor = (secret: string, kind: TokenKind): Buffer => {
  const id = `${kind}\u0000${secret}`;
  let key = keys.get(id);
  if (!key) {
    key = Buffer.from(
      hkdfSync("sha256", secret, "photrix-mcp-oauth", `photrix-mcp-oauth:${kind}`, 32),
    );
    keys.set(id, key);
  }
  return key;
};

/** Encrypts `payload` as an opaque `pxo1.<kind>.<base64url>` string. */
export const seal = (secret: string, kind: TokenKind, payload: object): string => {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", keyFor(secret, kind), iv);
  cipher.setAAD(Buffer.from(kind));
  const body = Buffer.concat([
    cipher.update(JSON.stringify(payload), "utf8"),
    cipher.final(),
  ]);
  const packed = Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
  return `${PREFIX}.${kind}.${packed}`;
};

/** Whether a bearer is one of ours rather than a raw Photrix MCP key. */
export const isSealed = (value: string): boolean => value.startsWith(`${PREFIX}.`);

/**
 * Decrypts a sealed string of the given kind. Returns null for anything that
 * isn't exactly that: another kind, a tampered or truncated value, or one made
 * with another secret. Expiry is the caller's to check.
 */
export const open = <T extends object>(
  secret: string,
  kind: TokenKind,
  sealed: string,
): T | null => {
  const [prefix, sealedKind, packed, ...rest] = sealed.split(".");
  if (prefix !== PREFIX || sealedKind !== kind || !packed || rest.length > 0) return null;
  const raw = Buffer.from(packed, "base64url");
  if (raw.length <= IV_BYTES + TAG_BYTES) return null;
  try {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      keyFor(secret, kind),
      raw.subarray(0, IV_BYTES),
    );
    decipher.setAAD(Buffer.from(kind));
    decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
    const text = Buffer.concat([
      decipher.update(raw.subarray(IV_BYTES + TAG_BYTES)),
      decipher.final(),
    ]).toString("utf8");
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null ? (parsed as T) : null;
  } catch {
    return null;
  }
};
