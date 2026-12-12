import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BlockedUrlError,
  assertPublicUrl,
  blockedHostnameReason,
  blockedReason,
  guardedFetch,
  isBlockedAddress,
  publicOnlyNetworkFetch,
} from '../src/net/guard.ts';

describe('isBlockedAddress', () => {
  it.each([
    '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.30.32.1', '192.168.0.175', '169.254.169.254', '100.100.100.100',
    '0.0.0.0', '224.0.0.1', '255.255.255.255',
    '::1', '::', 'fe80::1', 'fd12:3456::1', 'ff02::1',
    '::ffff:192.168.0.1', '::ffff:c0a8:1', '::ffff:127.0.0.1', '64:ff9b::10.0.0.1',
  ])('blocks %s', (ip) => expect(isBlockedAddress(ip)).toBe(true));

  it.each(['1.1.1.1', '151.101.1.1', '172.32.0.1', '2606:4700::1111', '::ffff:8.8.8.8', '64:ff9b::8.8.8.8'])('allows %s', (ip) =>
    expect(isBlockedAddress(ip)).toBe(false),
  );
});

describe('hostnames', () => {
  it.each(['localhost', 'homeassistant', 'router', 'printer.local', 'nas.lan', 'pi.home.arpa', 'x.internal', 'foo.localhost', 'nas.home', 'PRINTER.LOCAL.'])(
    'blocks %s',
    (h) => expect(blockedHostnameReason(h)).not.toBeNull(),
  );
  it.each(['feeds.simplecast.com', 'podcasts.apple.com', 'example.co.uk', 'local.example.com', 'lan-party.fm'])('allows %s', (h) =>
    expect(blockedHostnameReason(h)).toBeNull(),
  );

  it('normalises sneaky IP spellings via the URL parser', () => {
    for (const u of ['http://2130706433/', 'http://0x7f.1/', 'http://[::ffff:192.168.0.1]/', 'http://127.1/']) {
      expect(() => assertPublicUrl(new URL(u)), u).toThrow(BlockedUrlError);
    }
  });

  it('only allows http(s)', () => {
    expect(() => assertPublicUrl(new URL('file:///etc/passwd'))).toThrow(/Only http and https/);
    expect(() => assertPublicUrl(new URL('ftp://example.com/x'))).toThrow(BlockedUrlError);
  });
});

describe('guardedFetch', () => {
  const routes: Record<string, () => Response> = {
    'https://pod.example/ok': () => new Response('ok'),
    'https://pod.example/to-private': () => new Response(null, { status: 302, headers: { location: 'http://192.168.0.1/admin' } }),
    'https://pod.example/to-public': () => new Response(null, { status: 301, headers: { location: '/ok' } }),
    'https://pod.example/loop': () => new Response(null, { status: 302, headers: { location: '/loop' } }),
  };
  const calls: string[] = [];
  const base = (async (input: string | URL | Request) => {
    const url = input.toString();
    calls.push(url);
    const r = routes[url];
    if (!r) throw new Error(`unexpected ${url}`);
    return r();
  }) as typeof fetch;
  const f = guardedFetch(base);

  it('follows public redirects and reports the final URL', async () => {
    const res = await f('https://pod.example/to-public');
    expect(await res.text()).toBe('ok');
    expect(res.url).toBe('https://pod.example/ok');
  });

  it('refuses a redirect into the private network without requesting it', async () => {
    calls.length = 0;
    const err = await f('https://pod.example/to-private').catch((e: unknown) => e);
    expect(blockedReason(err)).toMatch(/192\.168\.0\.1/);
    expect(calls).toEqual(['https://pod.example/to-private']);
  });

  it('refuses private URLs up front, even with redirect: manual', async () => {
    await expect(f('http://10.0.0.1/', { redirect: 'manual' })).rejects.toBeInstanceOf(BlockedUrlError);
  });

  it('gives up on redirect loops', async () => {
    await expect(f('https://pod.example/loop')).rejects.toThrow(/fetch failed/);
  });
});

describe('publicOnlyNetworkFetch (connect-time DNS check)', () => {
  let server: Server;
  let port: number;
  beforeAll(async () => {
    server = createServer((_req, res) => res.end('secret'));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it('refuses a public-looking hostname that resolves to a private address', async () => {
    const f = publicOnlyNetworkFetch((_host, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }]));
    const err = await f(`http://rebind.example:${port}/`).catch((e: unknown) => e);
    expect(blockedReason(err)).toMatch(/resolves to a private or local network address \(127\.0\.0\.1\)/);
  });

  it('refuses if any of the addresses is private', async () => {
    const f = publicOnlyNetworkFetch((_host, cb) =>
      cb(null, [
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.5', family: 4 },
      ]),
    );
    expect(blockedReason(await f(`http://mixed.example:${port}/`).catch((e: unknown) => e))).toMatch(/10\.0\.0\.5/);
  });

  it('asks the resolver at connect time', async () => {
    let asked = '';
    const f = publicOnlyNetworkFetch((host, cb) => {
      asked = host;
      cb(Object.assign(new Error('nope'), { code: 'ENOTFOUND' }), []);
    });
    const err = (await f(`http://consulted.example:${port}/`).catch((e: unknown) => e)) as Error & { cause?: { code?: string } };
    expect(asked).toBe('consulted.example');
    expect(err.cause?.code).toBe('ENOTFOUND');
  });
});
