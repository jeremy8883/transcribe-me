import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/app.ts';
import { safeEqual } from '../src/auth.ts';
import { passwordLogin } from '../scripts/oauthLogin.ts';
import { OAUTH_PASSWORD, listen, testOAuth } from './helpers.ts';

function tinyServer() {
  const s = new McpServer({ name: 'test', version: '0' });
  s.registerTool('ping', { description: 'ping' }, async () => ({ content: [{ type: 'text', text: 'pong' }] }));
  return s;
}

let base: string;
let close: () => Promise<void>;
let token: string;

beforeAll(async () => {
  const app = createApp({ rateLimitPerMinute: 1000, createMcpServer: tinyServer, oauth: testOAuth() });
  ({ url: base, close } = await listen(app));
  token = (await passwordLogin(base, OAUTH_PASSWORD)).accessToken;
});
afterAll(() => close());

const initBody = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } },
});
const post = (path: string, headers: Record<string, string> = {}) =>
  fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: initBody,
  });

describe('auth middleware', () => {
  it('healthz needs no auth and reveals nothing', async () => {
    const res = await fetch(base + '/healthz');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(res.headers.get('x-powered-by')).toBeNull();
  });

  it('rejects requests with no credentials and says where to sign in', async () => {
    const res = await post('/mcp');
    expect(res.status).toBe(401);
    const header = res.headers.get('www-authenticate')!;
    expect(header).toMatch(/^Bearer /);
    expect(header).toContain('resource_metadata="https://transcribe.example/.well-known/oauth-protected-resource/mcp"');
    expect(header).not.toContain('invalid_token');
  });

  it('rejects wrong or tampered tokens with invalid_token', async () => {
    for (const bad of ['nope', `${token}x`, token.slice(0, -1)]) {
      const res = await post('/mcp', { authorization: `Bearer ${bad}` });
      expect(res.status).toBe(401);
      expect(res.headers.get('www-authenticate')).toContain('error="invalid_token"');
    }
  });

  it('rejects non-bearer auth schemes', async () => {
    expect((await post('/mcp', { authorization: `Basic ${token}` })).status).toBe(401);
  });

  it('no longer serves the old /mcp/<secret> path', async () => {
    expect((await post(`/mcp/${'a'.repeat(64)}`)).status).toBe(404);
  });

  it('accepts a valid access token end to end', async () => {
    const client = new Client({ name: 't', version: '0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    const res = await client.callTool({ name: 'ping', arguments: {} });
    await client.close();
    expect((res.content as { text: string }[])[0]!.text).toBe('pong');
  });

  it('returns 405 for GET on the MCP endpoint', async () => {
    const res = await fetch(`${base}/mcp`, { headers: { accept: 'text/event-stream', authorization: `Bearer ${token}` } });
    expect(res.status).toBe(405);
  });

  it('404s unknown paths', async () => {
    expect((await fetch(base + '/admin')).status).toBe(404);
  });
});

describe('safeEqual', () => {
  it('compares correctly regardless of length', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abcd')).toBe(false);
    expect(safeEqual('', 'a')).toBe(false);
  });
});

describe('rate limiting', () => {
  it('returns 429 with Retry-After once the bucket is empty', async () => {
    const app = createApp({ rateLimitPerMinute: 2, createMcpServer: tinyServer, oauth: testOAuth() });
    const srv = await listen(app);
    try {
      const { accessToken } = await passwordLogin(srv.url, OAUTH_PASSWORD);
      const go = () =>
        fetch(srv.url + '/mcp', {
          method: 'POST',
          headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          body: initBody,
        });
      expect((await go()).status).toBe(200);
      expect((await go()).status).toBe(200);
      const third = await go();
      expect(third.status).toBe(429);
      expect(Number(third.headers.get('retry-after'))).toBeGreaterThan(0);
    } finally {
      await srv.close();
    }
  });
});
