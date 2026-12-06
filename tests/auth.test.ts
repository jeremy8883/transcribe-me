import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/app.ts';
import { safeEqual } from '../src/auth.ts';
import { API_KEY, PATH_TOKEN, listen } from './helpers.ts';

function tinyServer() {
  const s = new McpServer({ name: 'test', version: '0' });
  s.registerTool('ping', { description: 'ping' }, async () => ({ content: [{ type: 'text', text: 'pong' }] }));
  return s;
}

let base: string;
let close: () => Promise<void>;

beforeAll(async () => {
  const app = createApp({ apiKey: API_KEY, pathToken: PATH_TOKEN, rateLimitPerMinute: 1000, createMcpServer: tinyServer });
  ({ url: base, close } = await listen(app));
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

async function callPing(url: string, headers?: Record<string, string>) {
  const client = new Client({ name: 't', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
  const res = await client.callTool({ name: 'ping', arguments: {} });
  await client.close();
  return (res.content as { text: string }[])[0]!.text;
}

describe('auth middleware', () => {
  it('healthz needs no auth and reveals nothing', async () => {
    const res = await fetch(base + '/healthz');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(res.headers.get('x-powered-by')).toBeNull();
  });

  it('rejects requests with no credentials', async () => {
    const res = await post('/mcp');
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toMatch(/^Bearer/);
  });

  it('rejects a wrong bearer token', async () => {
    expect((await post('/mcp', { authorization: 'Bearer nope' })).status).toBe(401);
    expect((await post('/mcp', { authorization: `Bearer ${API_KEY}x` })).status).toBe(401);
  });

  it('rejects non-bearer auth schemes', async () => {
    expect((await post('/mcp', { authorization: `Basic ${API_KEY}` })).status).toBe(401);
  });

  it('rejects a wrong path token', async () => {
    expect((await post('/mcp/wrong')).status).toBe(401);
    expect((await post(`/mcp/${PATH_TOKEN.slice(0, -1)}`)).status).toBe(401);
  });

  it('does not accept the API key as a path token or vice versa', async () => {
    expect((await post(`/mcp/${API_KEY}`)).status).toBe(401);
    expect((await post('/mcp', { authorization: `Bearer ${PATH_TOKEN}` })).status).toBe(401);
  });

  it('rejects a wrong bearer even with a correct path token', async () => {
    expect((await post(`/mcp/${PATH_TOKEN}`, { authorization: 'Bearer wrong' })).status).toBe(401);
  });

  it('accepts a valid bearer token end to end', async () => {
    expect(await callPing(base + '/mcp', { authorization: `Bearer ${API_KEY}` })).toBe('pong');
  });

  it('accepts a valid path token end to end', async () => {
    expect(await callPing(`${base}/mcp/${PATH_TOKEN}`)).toBe('pong');
  });

  it('returns 405 for GET on an authenticated MCP endpoint', async () => {
    const res = await fetch(`${base}/mcp/${PATH_TOKEN}`, { headers: { accept: 'text/event-stream' } });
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
    const app = createApp({ apiKey: API_KEY, pathToken: PATH_TOKEN, rateLimitPerMinute: 2, createMcpServer: tinyServer });
    const srv = await listen(app);
    try {
      const go = () =>
        fetch(srv.url + '/mcp', {
          method: 'POST',
          headers: { authorization: `Bearer ${API_KEY}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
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
