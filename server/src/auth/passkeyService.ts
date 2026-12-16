import { randomBytes } from "node:crypto";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import type {
  AuthenticationResponseJSON,
  AuthenticatorTransportFuture,
  RegistrationResponseJSON,
  WebAuthnCredential,
} from "@simplewebauthn/server";
import type { AsyncSqlite } from "../common/asyncSqlite.ts";
import { config } from "../config/config.ts";

type ChallengeEntry = {
  challenge: string;
  username?: string;
  /**
   * What the sign-in is for, when it isn't the app's own: the MCP server's
   * OAuth page binds each challenge to one authorization request. A challenge
   * redeems only with the same binding, so an assertion made for one request
   * can't complete another, or the app's own sign-in, and the reverse.
   */
  binding?: string;
  expiresAt: number;
};

type CredentialRow = {
  credentialId: string;
  username: string;
  publicKey: string;
  counter: number;
  transports: string | null;
};

const getRpConfig = () => {
  const origin = config().auth.rpOrigin ?? `http://localhost:${config().server.port}`;
  const rpID = new URL(origin).hostname;
  return { origin, rpID };
};

const isLocalHostname = (hostname: string): boolean => {
  const lower = hostname.toLowerCase();
  if (lower === "localhost" || lower === "127.0.0.1" || lower === "::1") return true;
  if (lower.endsWith(".local")) return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(lower)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(lower)) return true;
  const b16 = /^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(lower);
  if (b16) {
    const second = Number(b16[1]);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
};

// WebAuthn relying parties are meaningless without a stable public origin — a
// passkey registered against "localhost" or a LAN IP would only ever work
// from that one machine/network, and no real RP identity exists to bind it
// to. So the passkeys section only makes sense once PHOTRIX_RP_ORIGIN has
// been pointed at the app's actual public domain; short of that we treat
// passkeys as unavailable rather than show controls that can't do anything
// useful. This mirrors the account-owner's own read on the feature (it's the
// public-domain case that matters, not local-network access).
export const isPublicOriginConfigured = (): boolean => {
  const origin = config().auth.rpOrigin;
  return origin !== undefined && !isLocalHostname(new URL(origin).hostname);
};

// In-memory challenge store (challenges are short-lived, ~2 min TTL).
const pendingChallenges = new Map<string, ChallengeEntry>();

const CHALLENGE_TTL_MS = 2 * 60 * 1000;

const cleanExpiredChallenges = () => {
  const now = Date.now();
  for (const [id, entry] of pendingChallenges) {
    if (entry.expiresAt < now) pendingChallenges.delete(id);
  }
};

// authentication-options is unauthenticated, so the map is capped: past the cap
// the oldest entries (a Map iterates in insertion order) are evicted.
const MAX_PENDING_CHALLENGES = 1000;

const storeChallenge = (
  challenge: string,
  username?: string,
  binding?: string,
): string => {
  cleanExpiredChallenges();
  while (pendingChallenges.size >= MAX_PENDING_CHALLENGES) {
    const oldest = pendingChallenges.keys().next();
    if (oldest.done) break;
    pendingChallenges.delete(oldest.value);
  }
  const sessionId = randomBytes(16).toString("hex");
  pendingChallenges.set(sessionId, {
    challenge,
    username,
    ...(binding !== undefined ? { binding } : {}),
    expiresAt: Date.now() + CHALLENGE_TTL_MS,
  });
  return sessionId;
};

const consumeChallenge = (sessionId: string): ChallengeEntry | null => {
  const entry = pendingChallenges.get(sessionId);
  if (!entry || entry.expiresAt < Date.now()) {
    pendingChallenges.delete(sessionId);
    return null;
  }
  pendingChallenges.delete(sessionId);
  return entry;
};

let db: AsyncSqlite | null = null;

export const initPasskeyService = (database: AsyncSqlite): void => {
  db = database;
};

// Returns existing credential IDs for a user (to exclude from registration options).
const getCredentialsForUser = async (username: string) => {
  if (!db) return [];
  return db.all<CredentialRow>(
    "SELECT credentialId, transports FROM webauthn_credentials WHERE username = ?",
    [username],
  );
};

const getCredentialById = async (credentialId: string): Promise<CredentialRow | null> => {
  if (!db) return null;
  const rows = await db.all<CredentialRow>(
    "SELECT credentialId, username, publicKey, counter, transports FROM webauthn_credentials WHERE credentialId = ?",
    [credentialId],
  );
  return rows[0] ?? null;
};

export const isPasskeySupported = (): boolean => !!db;

// --- Registration ---

export const generatePasskeyRegistrationOptions = async (username: string) => {
  const { rpID } = getRpConfig();
  const existing = await getCredentialsForUser(username);
  const options = await generateRegistrationOptions({
    rpName: "Photrix",
    rpID,
    userName: username,
    attestationType: "none",
    excludeCredentials: existing.map((c) => ({
      id: c.credentialId,
      transports: c.transports
        ? (JSON.parse(c.transports) as AuthenticatorTransportFuture[])
        : undefined,
    })),
    authenticatorSelection: {
      residentKey: "preferred",
      userVerification: "preferred",
    },
  });
  const sessionId = storeChallenge(options.challenge, username);
  return { options, sessionId };
};

export const verifyPasskeyRegistration = async (
  sessionId: string,
  response: RegistrationResponseJSON,
  username: string,
): Promise<boolean> => {
  const entry = consumeChallenge(sessionId);
  // A challenge another account started can't be completed from this session.
  if (entry?.username !== username) return false;

  const { origin, rpID } = getRpConfig();

  const verification = await verifyRegistrationResponse({
    response,
    expectedChallenge: entry.challenge,
    expectedOrigin: origin,
    expectedRPID: rpID,
    requireUserVerification: false,
  });

  if (!verification.verified || !verification.registrationInfo) return false;

  const { credential } = verification.registrationInfo;

  const transports =
    (response.response.transports) ?? [];

  // A credential id belongs to one account; never let a registration replace
  // another account's credential.
  const existing = await getCredentialById(credential.id);
  if (existing && existing.username !== entry.username) return false;

  await db!.run(
    `INSERT OR REPLACE INTO webauthn_credentials
       (credentialId, username, publicKey, counter, transports, createdAt)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      credential.id,
      entry.username,
      Buffer.from(credential.publicKey).toString("base64"),
      credential.counter,
      JSON.stringify(transports),
      Date.now(),
    ],
  );

  return true;
};

// --- Management ---

type PasskeyInfo = {
  credentialId: string;
  name: string | null;
  transports: string | null;
  createdAt: number;
};

export const listPasskeys = async (username: string): Promise<PasskeyInfo[]> => {
  if (!db) return [];
  return db.all<PasskeyInfo>(
    "SELECT credentialId, name, transports, createdAt FROM webauthn_credentials WHERE username = ? ORDER BY createdAt DESC",
    [username],
  );
};

export const deletePasskey = async (
  username: string,
  credentialId: string,
): Promise<boolean> => {
  if (!db) return false;
  const existing = await db.all<{ credentialId: string }>(
    "SELECT credentialId FROM webauthn_credentials WHERE credentialId = ? AND username = ?",
    [credentialId, username],
  );
  if (!existing[0]) return false;
  await db.run(
    "DELETE FROM webauthn_credentials WHERE credentialId = ? AND username = ?",
    [credentialId, username],
  );
  return true;
};

// --- Authentication ---

/**
 * A bound challenge (see ChallengeEntry.binding) also requires user
 * verification: it signs an app in from the internet, so the authenticator
 * must have checked a PIN or biometric, not just a touch.
 */
export const generatePasskeyAuthenticationOptions = async (
  { binding }: { binding?: string } = {},
) => {
  const { rpID } = getRpConfig();
  const options = await generateAuthenticationOptions({
    rpID,
    userVerification: binding !== undefined ? "required" : "preferred",
    // No allowCredentials — the browser shows all passkeys for this RP (discoverable credential).
  });
  const sessionId = storeChallenge(options.challenge, undefined, binding);
  return { options, sessionId };
};

export const verifyPasskeyAuthentication = async (
  sessionId: string,
  response: AuthenticationResponseJSON,
  { binding }: { binding?: string } = {},
): Promise<string | null> => {
  // Consumed before anything is checked, so a challenge is single-use even
  // when the attempt fails.
  const entry = consumeChallenge(sessionId);
  if (!entry || entry.username !== undefined) return null;
  if (entry.binding !== binding) return null;

  const { origin, rpID } = getRpConfig();

  if (typeof response.id !== "string") return null;
  const credRow = await getCredentialById(response.id);
  if (!credRow) return null;

  const credential: WebAuthnCredential = {
    id: credRow.credentialId,
    publicKey: new Uint8Array(Buffer.from(credRow.publicKey, "base64")),
    counter: credRow.counter,
    transports: credRow.transports
      ? (JSON.parse(credRow.transports) as AuthenticatorTransportFuture[])
      : undefined,
  };

  // The library throws for a response that doesn't check out (wrong origin,
  // challenge or rpId, no user verification when required, a bad signature or
  // a malformed body). Every one of those is a failed sign-in, not a fault.
  let verification: Awaited<ReturnType<typeof verifyAuthenticationResponse>>;
  try {
    verification = await verifyAuthenticationResponse({
      response,
      expectedChallenge: entry.challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      credential,
      requireUserVerification: entry.binding !== undefined,
    });
  } catch {
    return null;
  }

  if (!verification.verified) return null;

  // Update counter to prevent replay attacks.
  await db!.run("UPDATE webauthn_credentials SET counter = ? WHERE credentialId = ?", [
    verification.authenticationInfo.newCounter,
    credRow.credentialId,
  ]);

  return credRow.username.toLowerCase();
};
