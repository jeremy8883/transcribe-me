import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { BlockList, isIP } from 'node:net';
import { Agent, fetch as undiciFetch } from 'undici';

/**
 * Keeps the server from being used to reach the network it runs on. Every URL it fetches comes
 * from a tool call (or from a feed/page that a tool call pointed at), so without this anyone holding
 * a credential, or a page that talks Claude into a tool call, could make it request things like
 * http://192.168.0.1/ or http://homeassistant:8123/ from inside your home.
 *
 * Three layers:
 *  1. The URL: only http(s); no local-looking hostnames (single-label, .local, .lan, ...) and no
 *     private IP literals.
 *  2. Every redirect hop is checked the same way (redirects are followed here, not by fetch).
 *  3. When connecting, the DNS answer is checked too, so a public-looking name that resolves to a
 *     private address (or changes its answer between checks) is refused.
 *
 * The STT endpoint is not guarded: it's configured by you, not by tool calls, and may be local.
 */

export class BlockedUrlError extends Error {
  readonly code = 'EBLOCKED';
  constructor(message: string) {
    super(message);
    this.name = 'BlockedUrlError';
  }
}

const blocked = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // carrier-grade NAT (also Tailscale)
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, cloud metadata
  ['172.16.0.0', 12], // private (also Docker / Home Assistant's 172.30.32.0/23)
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // documentation
  ['192.88.99.0', 24], // 6to4 relay
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, broadcast
] as const) {
  blocked.addSubnet(net, prefix, 'ipv4');
}
for (const [net, prefix] of [
  ['::', 128], // unspecified
  ['::1', 128], // loopback
  ['100::', 64], // discard
  ['2001::', 32], // Teredo
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['ff00::', 8], // multicast
] as const) {
  blocked.addSubnet(net, prefix, 'ipv6');
}

/** Expand an IPv6 address to its 8 16-bit groups. Assumes `isIP(addr) === 6`. */
function ipv6Groups(addr: string): number[] {
  let s = addr.split('%')[0]!;
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (v4) {
    const [a, b, c, d] = v4[1]!.split('.').map(Number) as [number, number, number, number];
    s = s.slice(0, -v4[1]!.length) + `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = s.includes('::') ? s.split('::') : [s, undefined];
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const fill = tail === undefined ? [] : Array(8 - h.length - t.length).fill('0');
  return [...h, ...fill, ...t].map((g) => parseInt(g, 16));
}

/** The IPv4 address embedded in an IPv4-mapped (::ffff:a.b.c.d) or NAT64 (64:ff9b::a.b.c.d) address. */
function embeddedIpv4(addr: string): string | null {
  const g = ipv6Groups(addr);
  const mapped = g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff;
  const nat64 = g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0);
  if (!mapped && !nat64) return null;
  return [g[6]! >> 8, g[6]! & 0xff, g[7]! >> 8, g[7]! & 0xff].join('.');
}

/** True for loopback, private, link-local, CGNAT, multicast and other non-public addresses. */
export function isBlockedAddress(addr: string): boolean {
  const family = isIP(addr);
  if (family === 4) return blocked.check(addr, 'ipv4');
  if (family === 6) {
    const v4 = embeddedIpv4(addr);
    if (v4) return blocked.check(v4, 'ipv4');
    return blocked.check(addr.split('%')[0]!, 'ipv6');
  }
  return true; // not an IP at all: refuse rather than guess
}

/** Suffixes that only mean something on a local network. */
const LOCAL_SUFFIXES = ['localhost', 'local', 'lan', 'home', 'internal', 'intranet', 'localdomain', 'home.arpa', 'arpa', 'corp'];

/** Why a hostname (not a resolved address) is refused, or null if it looks public. */
export function blockedHostnameReason(hostname: string): string | null {
  let host = hostname.toLowerCase().replace(/\.$/, '');
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (isIP(host)) return isBlockedAddress(host) ? `${host} is a private or local network address` : null;
  if (!host.includes('.')) return `"${host}" is a local hostname`;
  const suffix = LOCAL_SUFFIXES.find((s) => host === s || host.endsWith(`.${s}`));
  return suffix ? `.${suffix} addresses are local to your network` : null;
}

export function assertPublicUrl(url: URL): void {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new BlockedUrlError(`Only http and https links are supported (got ${url.protocol}).`);
  }
  const reason = blockedHostnameReason(url.hostname);
  if (reason) throw new BlockedUrlError(`Refusing to fetch ${url.host}: ${reason}. Only public links are allowed.`);
}

/** If `err` (or the error fetch wrapped around it) is a blocked-URL refusal, its message. */
export function blockedReason(err: unknown): string | undefined {
  const e = err as { cause?: unknown } | undefined;
  if (err instanceof BlockedUrlError) return err.message;
  if (e?.cause instanceof BlockedUrlError) return e.cause.message;
  return undefined;
}

type Resolver = (hostname: string, cb: (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void) => void;
const systemResolver: Resolver = (hostname, cb) => dnsLookup(hostname, { all: true }, cb);

/**
 * A `lookup` for net/tls.connect that refuses hostnames resolving to any non-public address.
 * Checking at connect time (rather than before fetching) closes the DNS-rebinding gap.
 */
export function publicOnlyLookup(resolve: Resolver = systemResolver) {
  return (
    hostname: string,
    options: { all?: boolean },
    callback: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void,
  ): void => {
    const reason = blockedHostnameReason(hostname);
    if (reason) return callback(new BlockedUrlError(`Refusing to connect to ${hostname}: ${reason}.`), []);
    resolve(hostname, (err, addresses) => {
      if (err) return callback(err, []);
      const bad = addresses.find((a) => isBlockedAddress(a.address));
      if (bad) {
        return callback(new BlockedUrlError(`Refusing to connect to ${hostname}: it resolves to a private or local network address (${bad.address}).`), []);
      }
      if (options.all) return callback(null, addresses);
      const first = addresses[0];
      if (!first) return callback(Object.assign(new Error(`No addresses for ${hostname}`), { code: 'ENOTFOUND' }), []);
      callback(null, first.address, first.family);
    });
  };
}

/** A fetch whose connections can only reach public addresses (layer 3). */
export function publicOnlyNetworkFetch(resolve?: Resolver): typeof fetch {
  const agent = new Agent({
    connect: {
      lookup: publicOnlyLookup(resolve) as never,
      // See runtime.ts: Node's 250 ms happy-eyeballs default is too short for distant hosts.
      autoSelectFamily: true,
      autoSelectFamilyAttemptTimeout: 2500,
    },
  });
  return ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
    undiciFetch(input as never, { ...(init as object), dispatcher: agent } as never)) as unknown as typeof fetch;
}

const MAX_REDIRECTS = 10;

/**
 * Wrap a fetch so that the URL and every redirect hop must be public (layers 1 and 2). Pair it with
 * publicOnlyNetworkFetch() as `base` for layer 3.
 */
export function guardedFetch(base: typeof fetch): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init: RequestInit = {}) => {
    let url = new URL(typeof input === 'string' || input instanceof URL ? input.toString() : input.url);
    if (init.redirect === 'manual' || init.redirect === 'error') {
      assertPublicUrl(url);
      return base(url, init);
    }
    let method = (init.method ?? 'GET').toUpperCase();
    let body = init.body;
    for (let hop = 0; ; hop++) {
      assertPublicUrl(url);
      const res = await base(url, { ...init, method, body, redirect: 'manual' });
      const location = res.headers.get('location');
      if (res.status < 300 || res.status >= 400 || res.status === 304 || !location) {
        // fetch reports the final URL in res.url; keep that true now that we follow redirects ourselves.
        Object.defineProperty(res, 'url', { value: url.href });
        return res;
      }
      await res.body?.cancel();
      if (hop >= MAX_REDIRECTS) throw new TypeError('fetch failed', { cause: new Error('too many redirects') });
      url = new URL(location, url);
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
        method = 'GET';
        body = undefined;
      }
    }
  }) as typeof fetch;
}
