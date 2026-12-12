import { createHash, randomBytes } from 'node:crypto';

/**
 * Sign in to a transcribe-me server without a browser, the way an MCP client would: register a
 * client, open the sign-in page, submit OAUTH_PASSWORD, and exchange the code for tokens.
 * Used by the smoke test and the test suite.
 */
export async function passwordLogin(
  serverUrl: string,
  password: string,
  opts: { clientName?: string; redirectUri?: string } = {},
): Promise<{ accessToken: string; refreshToken: string; clientId: string }> {
  const base = new URL(serverUrl).origin;
  const redirectUri = opts.redirectUri ?? 'http://127.0.0.1:9/callback';
  const json = async (res: Response, what: string) => {
    const body = (await res.json().catch(() => ({}))) as Record<string, string>;
    if (!res.ok) throw new Error(`${what} failed: HTTP ${res.status} ${body.error ?? ''} ${body.error_description ?? ''}`.trim());
    return body;
  };

  // The resource identifier is the server's PUBLIC_URL + /mcp, which may differ from the address
  // we're calling (e.g. a LAN address behind a tunnel); read it from the metadata like a real client.
  const { resource } = await json(await fetch(`${base}/.well-known/oauth-protected-resource/mcp`), 'Reading OAuth metadata');

  const client = await json(
    await fetch(`${base}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: opts.clientName ?? 'transcribe-me script', redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' }),
    }),
    'Client registration',
  );

  const verifier = randomBytes(32).toString('base64url');
  const authorize = new URL(`${base}/authorize`);
  authorize.search = new URLSearchParams({
    response_type: 'code',
    client_id: client.client_id!,
    redirect_uri: redirectUri,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    resource: resource!,
  }).toString();
  const page = await fetch(authorize, { redirect: 'manual' });
  const requestId = /name="request" value="([^"]+)"/.exec(await page.text())?.[1];
  if (!requestId) {
    const error = new URL(page.headers.get('location') ?? 'x:/').searchParams.get('error_description');
    throw new Error(`Sign-in page didn't load (HTTP ${page.status}${error ? `: ${error}` : ''}).`);
  }

  const approved = await fetch(`${base}/oauth/approve`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ request: requestId, password, decision: 'approve' }).toString(),
    redirect: 'manual',
  });
  const location = approved.headers.get('location');
  const code = location ? new URL(location).searchParams.get('code') : null;
  if (!code) throw new Error(approved.status === 401 ? 'Wrong OAUTH_PASSWORD.' : `Sign-in failed (HTTP ${approved.status}).`);

  const tokens = await json(
    await fetch(`${base}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', client_id: client.client_id!, code, code_verifier: verifier, redirect_uri: redirectUri }).toString(),
    }),
    'Token exchange',
  );
  return { accessToken: tokens.access_token!, refreshToken: tokens.refresh_token!, clientId: client.client_id! };
}
