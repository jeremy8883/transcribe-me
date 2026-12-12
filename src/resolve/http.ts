import { parse } from 'node-html-parser';
import { blockedReason } from '../net/guard.ts';
import { ResolveError } from './types.ts';

/** Injectable HTTP dependency so resolvers can be tested against recorded fixtures. */
export interface Http {
  fetch: typeof fetch;
  userAgent: string;
  timeoutMs?: number;
}

export interface TextResponse {
  status: number;
  url: string;
  contentType: string;
  text: string;
}

/** fetch() hides the real reason ("fetch failed"); dig out the cause (ECONNRESET, cert errors, ...). */
export function describeFetchError(err: unknown): string {
  const blocked = blockedReason(err);
  if (blocked) return blocked;
  const e = err as Error & { cause?: { code?: string; message?: string } };
  const cause = e.cause?.code ?? e.cause?.message;
  return cause && !e.message.includes(cause) ? `${e.message} (${cause})` : e.message;
}

export async function getText(http: Http, url: string, opts: { accept?: string; maxBytes?: number } = {}): Promise<TextResponse> {
  let res: Response | undefined;
  // One retry for network-level failures (resets, DNS blips); HTTP error statuses are not retried.
  for (let attempt = 1; !res; attempt++) {
    try {
      res = await http.fetch(url, {
        headers: { 'user-agent': http.userAgent, accept: opts.accept ?? '*/*' },
        redirect: 'follow',
        signal: AbortSignal.timeout(http.timeoutMs ?? 20_000),
      });
    } catch (err) {
      if (blockedReason(err)) throw new ResolveError('blocked_url', blockedReason(err)!, 'Use a public podcast link.');
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 500));
        continue;
      }
      throw new ResolveError(
        'fetch_failed',
        `Could not fetch ${new URL(url).host}: ${describeFetchError(err)}`,
        'Check the link is reachable and try again.',
      );
    }
  }
  const maxBytes = opts.maxBytes ?? 20 * 1024 * 1024;
  const len = Number(res.headers.get('content-length') ?? 0);
  if (len > maxBytes) {
    await res.body?.cancel();
    throw new ResolveError('fetch_failed', `Response from ${new URL(url).host} is too large (${len} bytes).`, 'Use a smaller resource.');
  }
  return {
    status: res.status,
    url: res.url || url,
    contentType: (res.headers.get('content-type') ?? '').toLowerCase(),
    text: await res.text(),
  };
}

export async function getJson<T>(http: Http, url: string): Promise<T> {
  const r = await getText(http, url, { accept: 'application/json' });
  if (r.status !== 200) {
    throw new ResolveError('fetch_failed', `${new URL(url).host} returned HTTP ${r.status}.`, 'Try again in a moment.');
  }
  return JSON.parse(r.text) as T;
}

/** Follow redirects without downloading bodies, returning every URL visited (first is the input). */
export async function followRedirects(http: Http, url: string, max = 6): Promise<string[]> {
  const chain = [url];
  let current = url;
  for (let i = 0; i < max; i++) {
    let res: Response;
    try {
      res = await http.fetch(current, {
        method: 'GET',
        redirect: 'manual',
        headers: { 'user-agent': http.userAgent },
        signal: AbortSignal.timeout(http.timeoutMs ?? 20_000),
      });
    } catch {
      break;
    }
    await res.body?.cancel();
    const loc = res.headers.get('location');
    if (res.status < 300 || res.status >= 400 || !loc) break;
    current = new URL(loc, current).toString();
    chain.push(current);
  }
  return chain;
}

export interface PageMeta {
  title?: string;
  meta: Map<string, string>;
  rssLinks: string[];
}

/** Extract <title>, <meta property|name> and RSS <link rel=alternate> from an HTML page. */
export function parsePageMeta(html: string, baseUrl: string): PageMeta {
  const root = parse(html);
  const meta = new Map<string, string>();
  for (const m of root.querySelectorAll('meta')) {
    const key = m.getAttribute('property') ?? m.getAttribute('name');
    const content = m.getAttribute('content');
    if (key && content !== undefined && !meta.has(key)) meta.set(key, decode(content));
  }
  const rssLinks = root
    .querySelectorAll('link[rel="alternate"]')
    .filter((l) => /rss|atom/.test(l.getAttribute('type') ?? ''))
    .map((l) => l.getAttribute('href'))
    .filter((h): h is string => !!h)
    .map((h) => new URL(h, baseUrl).toString());
  const title = root.querySelector('title')?.text.trim();
  return { title: title ? decode(title) : undefined, meta, rssLinks };
}

function decode(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
}
