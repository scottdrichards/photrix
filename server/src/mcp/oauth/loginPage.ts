// The sign-in and consent page an app's OAuth flow opens in the person's
// browser. It posts the form back to /oauth/authorize. Its one script, allowed
// by hash in the page's CSP, runs the passkey button; without it (or without
// WebAuthn) the button stays hidden and the password form works as before.

import { createHash } from "node:crypto";

const escapeHtml = (value: string): string =>
  value.replace(
    /[&<>"']/g,
    (ch) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] ?? ch,
  );

const STYLE = `
  body { font-family: system-ui, sans-serif; background: #f5f5f5; color: #222; margin: 0; }
  main { max-width: 26rem; margin: 3rem auto; background: #fff; padding: 1.5rem 1.75rem;
    border-radius: 8px; box-shadow: 0 1px 4px rgba(0,0,0,.12); }
  h1 { font-size: 1.3rem; margin: 0 0 1rem; }
  p { line-height: 1.45; }
  label { display: block; margin: .9rem 0 .25rem; font-weight: 600; }
  input { width: 100%; box-sizing: border-box; padding: .5rem; font-size: 1rem; }
  .error { color: #a4262c; font-weight: 600; }
  .note { color: #555; font-size: .9rem; }
  .buttons { display: flex; gap: .75rem; margin-top: 1.25rem; }
  button { padding: .55rem 1.1rem; font-size: 1rem; border-radius: 4px; border: 1px solid #888;
    background: #fff; cursor: pointer; }
  button.primary { background: #0f6cbd; border-color: #0f6cbd; color: #fff; }
  button[disabled] { opacity: .6; cursor: default; }
  .passkey { margin-top: 1.25rem; padding-top: 1rem; border-top: 1px solid #ddd; }
`;

// Asks this server for a challenge bound to the page's request, has the
// browser sign it with a passkey, and posts the result with the form. The
// button press is the person's "Allow". Static text: the CSP allows it by hash.
const PASSKEY_SCRIPT = `
(() => {
  const button = document.getElementById("passkey-button");
  const status = document.getElementById("passkey-status");
  const form = document.getElementById("signin");
  if (!button || !form || !window.PublicKeyCredential || !navigator.credentials) return;
  document.getElementById("passkey-section").hidden = false;
  const toBytes = (text) => {
    const b64 = text.replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  };
  const toText = (buffer) => {
    let bin = "";
    for (const byte of new Uint8Array(buffer)) bin += String.fromCharCode(byte);
    return btoa(bin).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
  };
  const fail = (message) => {
    status.textContent = message;
    button.disabled = false;
  };
  button.addEventListener("click", async () => {
    button.disabled = true;
    status.textContent = "";
    let data;
    try {
      const reply = await fetch("/oauth/passkey/options", {
        method: "POST",
        credentials: "omit",
        body: new URLSearchParams({ request: form.elements.request.value }),
      });
      data = await reply.json();
      if (!reply.ok) return fail(data.error_description || "Passkeys aren't available here.");
    } catch {
      return fail("Couldn't reach Photrix. Try again.");
    }
    const options = data.options;
    let credential;
    try {
      credential = await navigator.credentials.get({
        publicKey: {
          challenge: toBytes(options.challenge),
          rpId: options.rpId,
          timeout: options.timeout,
          userVerification: options.userVerification,
          allowCredentials: (options.allowCredentials || []).map((c) => ({
            type: c.type,
            id: toBytes(c.id),
            transports: c.transports,
          })),
        },
      });
    } catch {
      credential = null;
    }
    if (!credential) return fail("The passkey sign-in was cancelled. Try again, or use your password.");
    const r = credential.response;
    form.elements.passkey.value = JSON.stringify({
      id: credential.id,
      rawId: toText(credential.rawId),
      type: credential.type,
      authenticatorAttachment: credential.authenticatorAttachment || undefined,
      clientExtensionResults: credential.getClientExtensionResults(),
      response: {
        clientDataJSON: toText(r.clientDataJSON),
        authenticatorData: toText(r.authenticatorData),
        signature: toText(r.signature),
        userHandle: r.userHandle ? toText(r.userHandle) : undefined,
      },
    });
    form.elements.passkey_session.value = data.sessionId;
    form.elements.passkey_action.disabled = false;
    // submit() skips the password fields' "required": a passkey needs neither.
    form.submit();
  });
})();
`;

/** The CSP source that allows PASSKEY_SCRIPT and nothing else. */
export const PASSKEY_SCRIPT_HASH = `sha256-${createHash("sha256").update(PASSKEY_SCRIPT).digest("base64")}`;

export type LoginPageOptions = {
  /** The sealed pending request, posted back with the form. */
  request: string;
  clientName: string;
  /** Where the person goes afterwards, shown so a look-alike app stands out. */
  redirectHost: string;
  error?: string;
  username?: string;
};

export const renderLoginPage = ({
  request,
  clientName,
  redirectHost,
  error,
  username,
}: LoginPageOptions): string => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Connect to Photrix</title>
<style>${STYLE}</style>
</head>
<body>
<main>
  <h1>Connect ${escapeHtml(clientName)} to Photrix</h1>
  <p><strong>${escapeHtml(clientName)}</strong> wants to use your Photrix library as you.
  It will be able to see your photos and change people, faces, ratings, tags and descriptions.
  It can't delete photos or change your account.</p>
  <p>After you allow it, you'll go back to <strong>${escapeHtml(redirectHost)}</strong>.
  If that isn't where you started, cancel.</p>
  ${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ""}
  <form id="signin" method="post" action="/oauth/authorize">
    <input type="hidden" name="request" value="${escapeHtml(request)}">
    <input type="hidden" name="passkey" value="">
    <input type="hidden" name="passkey_session" value="">
    <input type="hidden" id="passkey_action" name="action" value="passkey" disabled>
    <label for="username">Username</label>
    <input id="username" name="username" autocomplete="username" required
      maxlength="256" value="${escapeHtml(username ?? "")}">
    <label for="password">Password</label>
    <input id="password" name="password" type="password" autocomplete="current-password"
      required maxlength="1024">
    <div class="buttons">
      <button class="primary" type="submit" name="action" value="allow">Allow</button>
      <button type="submit" name="action" value="deny" formnovalidate>Cancel</button>
    </div>
    <div id="passkey-section" class="passkey" hidden>
      <p class="note">Or skip the password:</p>
      <button id="passkey-button" type="button">Allow with a passkey</button>
      <p id="passkey-status" class="error" role="alert" aria-live="polite"></p>
    </div>
  </form>
  <p class="note">This makes an MCP key named after the app. You can revoke it any time
  in Photrix, under your account's MCP keys.</p>
</main>
<script>${PASSKEY_SCRIPT}</script>
</body>
</html>
`;

export const renderErrorPage = (message: string): string => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Photrix sign-in</title>
<style>${STYLE}</style>
</head>
<body>
<main>
  <h1>Can't connect to Photrix</h1>
  <p class="error">${escapeHtml(message)}</p>
</main>
</body>
</html>
`;
