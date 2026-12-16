// The sign-in and consent page an app's OAuth flow opens in the person's
// browser. Plain HTML with no script: it posts the form back to /oauth/authorize.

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
`;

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
  <form method="post" action="/oauth/authorize">
    <input type="hidden" name="request" value="${escapeHtml(request)}">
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
  </form>
  <p class="note">This makes an MCP key named after the app. You can revoke it any time
  in Photrix, under your account's MCP keys.</p>
</main>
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
