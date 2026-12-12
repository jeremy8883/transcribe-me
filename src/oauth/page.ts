import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export function renderApprovalPage(opts: {
  requestId: string;
  client: OAuthClientInformationFull;
  redirectUri: string;
  error?: string;
}): string {
  // Client names are self-declared at registration, so show where the code will actually be sent too.
  const name = escapeHtml(opts.client.client_name?.trim() || 'An unnamed app');
  const host = escapeHtml(new URL(opts.redirectUri).host);
  const error = opts.error ? `<p class="error" role="alert">${escapeHtml(opts.error)}</p>` : '';
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Connect to Transcribe Me</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: Canvas; }
  main { width: min(24rem, 100% - 2rem); padding: 1.5rem; border: 1px solid #8884; border-radius: 12px; }
  h1 { font-size: 1.25rem; margin: 0 0 .75rem; }
  p { line-height: 1.45; margin: 0 0 1rem; }
  .muted { opacity: .75; font-size: .9rem; }
  .error { color: #d33; font-weight: 600; }
  label { display: block; font-weight: 600; margin-bottom: .35rem; }
  input[type=password] { box-sizing: border-box; width: 100%; padding: .6rem; font-size: 1rem; border-radius: 8px; border: 1px solid #8886; }
  .actions { display: flex; gap: .5rem; margin-top: 1rem; }
  button { flex: 1; padding: .65rem; font-size: 1rem; border-radius: 8px; border: 1px solid #8886; cursor: pointer; }
  button[value=approve] { background: #2563eb; color: white; border-color: #2563eb; }
</style>
</head>
<body>
<main>
  <h1>Connect to Transcribe Me</h1>
  <p><strong>${name}</strong> wants to use your podcast transcription server.</p>
  <p class="muted">You'll be sent back to <strong>${host}</strong>. If you didn't just add this connector, choose Deny.</p>
  ${error}
  <form method="post" action="/oauth/approve">
    <input type="hidden" name="request" value="${escapeHtml(opts.requestId)}">
    <label for="password">Password</label>
    <input id="password" name="password" type="password" autocomplete="current-password" autofocus>
    <div class="actions">
      <button type="submit" name="decision" value="deny" formnovalidate>Deny</button>
      <button type="submit" name="decision" value="approve">Allow</button>
    </div>
  </form>
</main>
</body>
</html>`;
}

export function renderExpiredPage(): string {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Link expired</title><style>:root{color-scheme:light dark;font-family:system-ui,sans-serif}body{display:grid;place-items:center;min-height:100vh;margin:0}</style></head>
<body><main><p>This sign-in link has expired. Go back to the app and connect again.</p></main></body></html>`;
}
