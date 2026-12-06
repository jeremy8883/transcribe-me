import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Http } from '../src/resolve/http.ts';

export const fixture = (name: string) => readFileSync(join(import.meta.dirname, 'fixtures', name), 'utf8');

export interface Route {
  status?: number;
  body?: string;
  headers?: Record<string, string>;
}

/**
 * A fetch replacement that serves fixtures by exact URL. Unknown URLs throw so tests fail loudly
 * if the code makes a request we didn't expect. `calls` records every URL requested.
 */
export function fakeHttp(routes: Record<string, Route | (() => Route)>): Http & { calls: string[] } {
  const calls: string[] = [];
  const f = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push(url);
    const r = routes[url];
    if (!r) throw new Error(`fakeHttp: unexpected request to ${url}`);
    const route = typeof r === 'function' ? r() : r;
    return new Response(route.body ?? null, { status: route.status ?? 200, headers: route.headers });
  }) as typeof fetch;
  return { fetch: f, userAgent: 'test', calls };
}
