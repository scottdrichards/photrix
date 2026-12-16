import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";

const b64url = (bytes: Buffer) => bytes.toString("base64url");
const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest();

type AssertOptions = {
  challenge: string;
  origin: string;
  /** The rpId the authenticator scopes the assertion to; defaults to its own. */
  rpId?: string;
  /** Whether the authenticator says it checked a PIN or biometric. */
  userVerified?: boolean;
};

/**
 * A software passkey (ES256), enough to drive @simplewebauthn/server's real
 * checks: it signs assertions the way a browser and authenticator would,
 * with every field a test may want to get wrong exposed as an option.
 */
export const createSoftAuthenticator = (rpId: string) => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const x = Buffer.from(jwk.x ?? "", "base64url");
  const y = Buffer.from(jwk.y ?? "", "base64url");
  // COSE_Key {1: 2 (EC2), 3: -7 (ES256), -1: 1 (P-256), -2: x, -3: y}, CBOR-encoded.
  const coseKey = Buffer.concat([
    Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]),
    x,
    Buffer.from([0x22, 0x58, 0x20]),
    y,
  ]);
  const credentialId = b64url(randomBytes(16));
  let counter = 0;

  const assert = ({
    challenge,
    origin,
    rpId: scope = rpId,
    userVerified = true,
  }: AssertOptions) => {
    const clientDataJSON = Buffer.from(
      JSON.stringify({ type: "webauthn.get", challenge, origin, crossOrigin: false }),
    );
    const count = Buffer.alloc(4);
    count.writeUInt32BE(++counter);
    // Flags: user present, plus user verified when asked.
    const flags = Buffer.from([0x01 | (userVerified ? 0x04 : 0)]);
    const authenticatorData = Buffer.concat([sha256(scope), flags, count]);
    const signature = sign(
      "sha256",
      Buffer.concat([authenticatorData, sha256(clientDataJSON)]),
      privateKey,
    );
    return {
      id: credentialId,
      rawId: credentialId,
      type: "public-key" as const,
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64url(clientDataJSON),
        authenticatorData: b64url(authenticatorData),
        signature: b64url(signature),
      },
    };
  };

  return {
    credentialId,
    /** As passkeyService stores it: the COSE key, base64. */
    storedPublicKey: coseKey.toString("base64"),
    assert,
  };
};
