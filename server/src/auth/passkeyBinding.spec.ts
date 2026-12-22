import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import Database from "better-sqlite3";
import type { AsyncSqlite } from "../common/asyncSqlite.ts";
import { overrideConfig, resetConfig } from "../config/config.fixture.ts";
import { createSoftAuthenticator } from "./softAuthenticator.fixture.ts";

// Real WebAuthn checks (no library mock): the OAuth page's bound challenges,
// signed by a software passkey.

const ORIGIN = "https://photos.example.com";
const RP_ID = "photos.example.com";
const BINDING = "request-binding-aaaaaaaaaaaaaaaa";
const OTHER_BINDING = "request-binding-bbbbbbbbbbbbbbbb";

const setup = async () => {
  overrideConfig({ PHOTRIX_RP_ORIGIN: ORIGIN });
  const raw = new Database(":memory:");
  raw.exec(
    "CREATE TABLE webauthn_credentials (credentialId TEXT PRIMARY KEY, username TEXT, publicKey TEXT, counter INTEGER, transports TEXT, name TEXT, createdAt INTEGER)",
  );
  const db = {
    all: async (sql: string, params: unknown[] = []) => raw.prepare(sql).all(...params),
    run: async (sql: string, params: unknown[] = []) => raw.prepare(sql).run(...params),
  } as unknown as AsyncSqlite;
  const authenticator = createSoftAuthenticator(RP_ID);
  raw
    .prepare("INSERT INTO webauthn_credentials VALUES (?, 'Admin', ?, 0, NULL, NULL, 1)")
    .run(authenticator.credentialId, authenticator.storedPublicKey);
  const svc = await import("./passkeyService.ts");
  svc.initPasskeyService(db);
  return { svc, authenticator, raw };
};

beforeEach(() => jest.resetModules());
afterEach(() => {
  jest.useRealTimers();
  resetConfig();
});

describe("passkey sign-in bound to an OAuth request", () => {
  it("signs in with a verified passkey for the request it was bound to", async () => {
    const { svc, authenticator } = await setup();
    const { options, sessionId } = await svc.generatePasskeyAuthenticationOptions({
      binding: BINDING,
    });
    expect(options.userVerification).toBe("required");
    expect(options.rpId).toBe(RP_ID);

    const response = authenticator.assert({
      challenge: options.challenge,
      origin: ORIGIN,
    });
    expect(
      await svc.verifyPasskeyAuthentication(sessionId, response, { binding: BINDING }),
    ).toBe("admin");
  });

  it("refuses a replayed challenge", async () => {
    const { svc, authenticator } = await setup();
    const { options, sessionId } = await svc.generatePasskeyAuthenticationOptions({
      binding: BINDING,
    });
    const response = authenticator.assert({
      challenge: options.challenge,
      origin: ORIGIN,
    });
    expect(
      await svc.verifyPasskeyAuthentication(sessionId, response, { binding: BINDING }),
    ).toBe("admin");
    expect(
      await svc.verifyPasskeyAuthentication(sessionId, response, { binding: BINDING }),
    ).toBeNull();
  });

  it("burns a challenge on a failed attempt", async () => {
    const { svc, authenticator } = await setup();
    const { options, sessionId } = await svc.generatePasskeyAuthenticationOptions({
      binding: BINDING,
    });
    const wrong = authenticator.assert({
      challenge: options.challenge,
      origin: "https://evil.example",
    });
    expect(
      await svc.verifyPasskeyAuthentication(sessionId, wrong, { binding: BINDING }),
    ).toBeNull();
    const right = authenticator.assert({ challenge: options.challenge, origin: ORIGIN });
    expect(
      await svc.verifyPasskeyAuthentication(sessionId, right, { binding: BINDING }),
    ).toBeNull();
  });

  it("refuses an expired challenge", async () => {
    jest.useFakeTimers({ now: Date.parse("2026-12-16T12:00:00Z") });
    const { svc, authenticator } = await setup();
    const { options, sessionId } = await svc.generatePasskeyAuthenticationOptions({
      binding: BINDING,
    });
    jest.setSystemTime(Date.parse("2026-12-16T12:02:01Z"));
    const response = authenticator.assert({
      challenge: options.challenge,
      origin: ORIGIN,
    });
    expect(
      await svc.verifyPasskeyAuthentication(sessionId, response, { binding: BINDING }),
    ).toBeNull();
  });

  it("refuses a challenge bound to another request", async () => {
    const { svc, authenticator } = await setup();
    const { options, sessionId } = await svc.generatePasskeyAuthenticationOptions({
      binding: OTHER_BINDING,
    });
    const response = authenticator.assert({
      challenge: options.challenge,
      origin: ORIGIN,
    });
    expect(
      await svc.verifyPasskeyAuthentication(sessionId, response, { binding: BINDING }),
    ).toBeNull();
  });

  it("keeps the app's own challenges and the OAuth page's apart", async () => {
    const { svc, authenticator } = await setup();
    // An app sign-in challenge can't complete an OAuth request...
    const plain = await svc.generatePasskeyAuthenticationOptions();
    const forPlain = authenticator.assert({
      challenge: plain.options.challenge,
      origin: ORIGIN,
    });
    expect(
      await svc.verifyPasskeyAuthentication(plain.sessionId, forPlain, {
        binding: BINDING,
      }),
    ).toBeNull();
    // ...and an OAuth challenge can't sign in to the app.
    const bound = await svc.generatePasskeyAuthenticationOptions({ binding: BINDING });
    const forBound = authenticator.assert({
      challenge: bound.options.challenge,
      origin: ORIGIN,
    });
    expect(await svc.verifyPasskeyAuthentication(bound.sessionId, forBound)).toBeNull();
  });

  it("refuses an assertion signed over a different challenge", async () => {
    const { svc, authenticator } = await setup();
    const first = await svc.generatePasskeyAuthenticationOptions({ binding: BINDING });
    const second = await svc.generatePasskeyAuthenticationOptions({ binding: BINDING });
    const response = authenticator.assert({
      challenge: first.options.challenge,
      origin: ORIGIN,
    });
    expect(
      await svc.verifyPasskeyAuthentication(second.sessionId, response, {
        binding: BINDING,
      }),
    ).toBeNull();
  });

  it("refuses the wrong origin", async () => {
    const { svc, authenticator } = await setup();
    const { options, sessionId } = await svc.generatePasskeyAuthenticationOptions({
      binding: BINDING,
    });
    const response = authenticator.assert({
      challenge: options.challenge,
      origin: "https://photos.example.com.evil.example",
    });
    expect(
      await svc.verifyPasskeyAuthentication(sessionId, response, { binding: BINDING }),
    ).toBeNull();
  });

  it("refuses an assertion scoped to another rpId", async () => {
    const { svc, authenticator } = await setup();
    const { options, sessionId } = await svc.generatePasskeyAuthenticationOptions({
      binding: BINDING,
    });
    const response = authenticator.assert({
      challenge: options.challenge,
      origin: ORIGIN,
      rpId: "evil.example",
    });
    expect(
      await svc.verifyPasskeyAuthentication(sessionId, response, { binding: BINDING }),
    ).toBeNull();
  });

  it("requires user verification for a bound challenge", async () => {
    const { svc, authenticator } = await setup();
    const { options, sessionId } = await svc.generatePasskeyAuthenticationOptions({
      binding: BINDING,
    });
    const response = authenticator.assert({
      challenge: options.challenge,
      origin: ORIGIN,
      userVerified: false,
    });
    expect(
      await svc.verifyPasskeyAuthentication(sessionId, response, { binding: BINDING }),
    ).toBeNull();
  });

  it("leaves the app's own sign-in as it was: user verification preferred", async () => {
    const { svc, authenticator } = await setup();
    const { options, sessionId } = await svc.generatePasskeyAuthenticationOptions();
    expect(options.userVerification).toBe("preferred");
    const response = authenticator.assert({
      challenge: options.challenge,
      origin: ORIGIN,
      userVerified: false,
    });
    expect(await svc.verifyPasskeyAuthentication(sessionId, response)).toBe("admin");
  });

  it("refuses a registration challenge used to sign in", async () => {
    const { svc, authenticator } = await setup();
    const { options, sessionId } = await svc.generatePasskeyRegistrationOptions("admin");
    const response = authenticator.assert({
      challenge: options.challenge,
      origin: ORIGIN,
    });
    expect(await svc.verifyPasskeyAuthentication(sessionId, response)).toBeNull();
  });

  it("refuses a malformed response instead of throwing", async () => {
    const { svc, authenticator } = await setup();
    const { sessionId } = await svc.generatePasskeyAuthenticationOptions({
      binding: BINDING,
    });
    const response = { id: authenticator.credentialId, response: {} };
    expect(
      await svc.verifyPasskeyAuthentication(sessionId, response as never, {
        binding: BINDING,
      }),
    ).toBeNull();
  });
});
