import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { UnauthorizedError, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import { createApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { MAX_FAILED_LOGINS, SqliteOAuthProvider } from '../src/oauth/provider.ts';
import { API_KEY, listen, tempDir } from './helpers.ts';

const PUBLIC_URL = new URL('https://transcribe.example');
const PASSWORD = 'correct horse battery staple';
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';

function tinyServer() {
  const s = new McpServer({ name: 'test', version: '0' });
  s.registerTool('ping', { description: 'ping' }, async () => ({ content: [{ type: 'text', text: 'pong' }] }));
  return s;
}

let base: string;
let close: () => Promise<void>;
let dbPath: string;
let db: Database.Database;

function start(password = PASSWORD) {
  db = new Database(dbPath);
  const provider = new SqliteOAuthProvider({ db, password, resourceUrl: new URL('/mcp', PUBLIC_URL) });
  return createApp({ apiKey: API_KEY, rateLimitPerMinute: 1000, createMcpServer: tinyServer, oauth: { provider, publicUrl: PUBLIC_URL } });
}

beforeEach(async () => {
  dbPath = join(tempDir(), 'oauth.sqlite');
  ({ url: base, close } = await listen(start()));
});
afterEach(async () => {
  await close();
  db.close();
});

const form = (fields: Record<string, string>) => ({
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(fields).toString(),
  redirect: 'manual' as const,
});

async function register(): Promise<{ client_id: string; client_secret?: string }> {
  const res = await fetch(base + '/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Claude <b>', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' }),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { client_id: string };
}

function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

async function openAuthorizePage(clientId: string, challenge: string, extra: Record<string, string> = {}) {
  const q = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'xyz',
    resource: 'https://transcribe.example/mcp',
    ...extra,
  });
  const res = await fetch(`${base}/authorize?${q}`, { redirect: 'manual' });
  const html = await res.text();
  return { res, html, requestId: /name="request" value="([^"]+)"/.exec(html)?.[1] };
}

async function signIn(clientId: string) {
  const { verifier, challenge } = pkce();
  const { requestId } = await openAuthorizePage(clientId, challenge);
  const res = await fetch(base + '/oauth/approve', form({ request: requestId!, password: PASSWORD, decision: 'approve' }));
  expect(res.status).toBe(302);
  const back = new URL(res.headers.get('location')!);
  return { code: back.searchParams.get('code')!, state: back.searchParams.get('state'), verifier };
}

async function token(fields: Record<string, string>) {
  const res = await fetch(base + '/token', form(fields));
  return { status: res.status, body: (await res.json()) as Record<string, string> };
}

async function login() {
  const client = await register();
  const { code, verifier } = await signIn(client.client_id);
  const { status, body } = await token({ grant_type: 'authorization_code', client_id: client.client_id, code, code_verifier: verifier, redirect_uri: REDIRECT });
  expect(status).toBe(200);
  return { client, tokens: body };
}

const initBody = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } },
});
const callMcp = (accessToken: string) =>
  fetch(base + '/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${accessToken}` },
    body: initBody,
  });

describe('OAuth discovery', () => {
  it('points unauthenticated MCP requests at the protected resource metadata', async () => {
    const res = await fetch(base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: initBody });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain('resource_metadata="https://transcribe.example/.well-known/oauth-protected-resource/mcp"');
  });

  it('serves resource and authorization server metadata', async () => {
    const prm = (await (await fetch(base + '/.well-known/oauth-protected-resource/mcp')).json()) as Record<string, unknown>;
    expect(prm.resource).toBe('https://transcribe.example/mcp');
    expect(prm.authorization_servers).toEqual(['https://transcribe.example/']);
    const as = (await (await fetch(base + '/.well-known/oauth-authorization-server')).json()) as Record<string, unknown>;
    expect(as.authorization_endpoint).toBe('https://transcribe.example/authorize');
    expect(as.registration_endpoint).toBe('https://transcribe.example/register');
    expect(as.code_challenge_methods_supported).toEqual(['S256']);
  });
});

describe('OAuth sign-in', () => {
  it('shows a password page that escapes the self-declared client name and names the redirect host', async () => {
    const client = await register();
    const { res, html } = await openAuthorizePage(client.client_id, pkce().challenge);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(html).toContain('Claude &lt;b&gt;');
    expect(html).toContain('claude.ai');
  });

  it('runs the whole flow: code → tokens → MCP call → refresh rotation → revoke', async () => {
    const client = await register();
    const { code, state, verifier } = await signIn(client.client_id);
    expect(state).toBe('xyz');

    const first = await token({ grant_type: 'authorization_code', client_id: client.client_id, code, code_verifier: verifier, redirect_uri: REDIRECT });
    expect(first.status).toBe(200);
    expect(first.body.access_token).toMatch(/^tm_at_/);
    expect((await callMcp(first.body.access_token!)).status).toBe(200);

    // Codes are single use.
    const replay = await token({ grant_type: 'authorization_code', client_id: client.client_id, code, code_verifier: verifier });
    expect(replay.body.error).toBe('invalid_grant');

    // Refresh rotates: the new tokens work, the old ones don't.
    const second = await token({ grant_type: 'refresh_token', client_id: client.client_id, refresh_token: first.body.refresh_token! });
    expect(second.status).toBe(200);
    expect((await callMcp(second.body.access_token!)).status).toBe(200);
    expect((await callMcp(first.body.access_token!)).status).toBe(401);
    const reuse = await token({ grant_type: 'refresh_token', client_id: client.client_id, refresh_token: first.body.refresh_token! });
    expect(reuse.body.error).toBe('invalid_grant');

    // Revoking the refresh token kills the whole grant.
    const revoked = await fetch(base + '/revoke', form({ client_id: client.client_id, token: second.body.refresh_token! }));
    expect(revoked.status).toBe(200);
    expect((await callMcp(second.body.access_token!)).status).toBe(401);
  });

  it('rejects a wrong PKCE verifier', async () => {
    const client = await register();
    const { code } = await signIn(client.client_id);
    const res = await token({ grant_type: 'authorization_code', client_id: client.client_id, code, code_verifier: pkce().verifier });
    expect(res.body.error).toBe('invalid_grant');
  });

  it('rejects tokens for a different resource', async () => {
    const client = await register();
    const { res } = await openAuthorizePage(client.client_id, pkce().challenge, { resource: 'https://evil.example/mcp' });
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get('location')!).searchParams.get('error')).toBe('invalid_target');
  });

  it('re-shows the page on a wrong password and issues no code', async () => {
    const client = await register();
    const { requestId } = await openAuthorizePage(client.client_id, pkce().challenge);
    const res = await fetch(base + '/oauth/approve', form({ request: requestId!, password: 'nope', decision: 'approve' }));
    expect(res.status).toBe(401);
    expect(await res.text()).toContain('Wrong password');
  });

  it('locks out after too many wrong passwords, even with the right one', async () => {
    const client = await register();
    const { requestId } = await openAuthorizePage(client.client_id, pkce().challenge);
    for (let i = 0; i < MAX_FAILED_LOGINS; i++) {
      await fetch(base + '/oauth/approve', form({ request: requestId!, password: 'nope', decision: 'approve' }));
    }
    const res = await fetch(base + '/oauth/approve', form({ request: requestId!, password: PASSWORD, decision: 'approve' }));
    expect(res.status).toBe(429);
  });

  it('redirects with access_denied when the user denies', async () => {
    const client = await register();
    const { requestId } = await openAuthorizePage(client.client_id, pkce().challenge);
    const res = await fetch(base + '/oauth/approve', form({ request: requestId!, password: '', decision: 'deny' }));
    const back = new URL(res.headers.get('location')!);
    expect(back.origin + back.pathname).toBe(REDIRECT);
    expect(back.searchParams.get('error')).toBe('access_denied');
    expect(back.searchParams.get('code')).toBeNull();
  });

  it('treats an unknown approval request as expired', async () => {
    const res = await fetch(base + '/oauth/approve', form({ request: 'made-up', password: PASSWORD, decision: 'approve' }));
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('expired');
  });

  it('rejects made-up access tokens but still accepts the API key', async () => {
    expect((await callMcp('tm_at_' + 'x'.repeat(43))).status).toBe(401);
    expect((await callMcp(API_KEY)).status).toBe(200);
  });

  it('keeps tokens across restarts, and signs everyone out when the password changes', async () => {
    const { tokens } = await login();
    await close();
    db.close();
    ({ url: base, close } = await listen(start()));
    expect((await callMcp(tokens.access_token!)).status).toBe(200);

    await close();
    db.close();
    ({ url: base, close } = await listen(start('a brand new password')));
    expect((await callMcp(tokens.access_token!)).status).toBe(401);
  });

  it('stores only token hashes', async () => {
    const { tokens } = await login();
    const dump = JSON.stringify(db.prepare('SELECT * FROM oauth_tokens').all()) + JSON.stringify(db.prepare('SELECT * FROM oauth_meta').all());
    expect(dump).not.toContain(tokens.access_token);
    expect(dump).not.toContain(tokens.refresh_token);
    expect(dump).not.toContain(PASSWORD);
  });
});

describe('OAuth config', () => {
  const env = { API_KEY };
  it('is off by default and PATH_TOKEN is optional', () => {
    const c = loadConfig(env);
    expect(c.OAUTH_PASSWORD).toBeUndefined();
    expect(c.PATH_TOKEN).toBeUndefined();
    expect(loadConfig({ ...env, PATH_TOKEN: '' }).PATH_TOKEN).toBeUndefined();
  });
  it('needs PUBLIC_URL and OAUTH_PASSWORD together', () => {
    expect(() => loadConfig({ ...env, OAUTH_PASSWORD: PASSWORD })).toThrow(/PUBLIC_URL is required/);
    expect(() => loadConfig({ ...env, PUBLIC_URL: 'https://t.example' })).toThrow(/OAUTH_PASSWORD is required/);
    expect(loadConfig({ ...env, PUBLIC_URL: 'https://t.example', OAUTH_PASSWORD: PASSWORD }).PUBLIC_URL?.origin).toBe('https://t.example');
  });
  it('requires an https origin and a reasonable password', () => {
    expect(() => loadConfig({ ...env, PUBLIC_URL: 'http://t.example', OAUTH_PASSWORD: PASSWORD })).toThrow(/https/);
    expect(() => loadConfig({ ...env, PUBLIC_URL: 'https://t.example/mcp', OAUTH_PASSWORD: PASSWORD })).toThrow(/just the origin/);
    expect(() => loadConfig({ ...env, PUBLIC_URL: 'https://t.example', OAUTH_PASSWORD: 'short' })).toThrow(/at least 12/);
  });
});

describe('OAuth with the MCP SDK client', () => {
  it('discovers, registers, signs in and calls a tool the way a real MCP client does', async () => {
    // The issuer has to be the address the client actually reaches, so use a fixed local port.
    const port = 18000 + Math.floor(Math.random() * 1000);
    const publicUrl = new URL(`http://127.0.0.1:${port}`);
    const db2 = new Database(join(tempDir(), 'sdk.sqlite'));
    const provider = new SqliteOAuthProvider({ db: db2, password: PASSWORD, resourceUrl: new URL('/mcp', publicUrl) });
    const app = createApp({ apiKey: API_KEY, rateLimitPerMinute: 1000, createMcpServer: tinyServer, oauth: { provider, publicUrl } });
    const server = await new Promise<import('node:http').Server>((r) => {
      const s = app.listen(port, '127.0.0.1', () => r(s));
    });

    let clientInfo: Awaited<ReturnType<OAuthClientProvider['clientInformation']>>;
    let tokens: Awaited<ReturnType<OAuthClientProvider['tokens']>>;
    let verifier = '';
    let code = '';
    const auth: OAuthClientProvider = {
      redirectUrl: REDIRECT,
      clientMetadata: { client_name: 'sdk test', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' },
      clientInformation: () => clientInfo,
      saveClientInformation: (i) => void (clientInfo = i),
      tokens: () => tokens,
      saveTokens: (t) => void (tokens = t),
      saveCodeVerifier: (v) => void (verifier = v),
      codeVerifier: () => verifier,
      // Play the user: open the page, type the password, follow the redirect back.
      async redirectToAuthorization(url) {
        const html = await (await fetch(url)).text();
        const request = /name="request" value="([^"]+)"/.exec(html)![1]!;
        const res = await fetch(new URL('/oauth/approve', publicUrl), form({ request, password: PASSWORD, decision: 'approve' }));
        code = new URL(res.headers.get('location')!).searchParams.get('code')!;
      },
    };

    try {
      const mcpUrl = new URL('/mcp', publicUrl);
      const first = new StreamableHTTPClientTransport(mcpUrl, { authProvider: auth });
      await expect(new Client({ name: 't', version: '0' }).connect(first)).rejects.toBeInstanceOf(UnauthorizedError);
      expect(code).not.toBe('');
      await first.finishAuth(code);

      const client = new Client({ name: 't', version: '0' });
      await client.connect(new StreamableHTTPClientTransport(mcpUrl, { authProvider: auth }));
      const res = await client.callTool({ name: 'ping', arguments: {} });
      expect((res.content as { text: string }[])[0]!.text).toBe('pong');
      await client.close();
    } finally {
      await new Promise((r) => server.close(r));
      db2.close();
    }
  });
});
