import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { describeFetchError } from '../resolve/http.ts';

export class DownloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DownloadError';
  }
}

export interface DownloadOptions {
  fetch?: typeof fetch;
  userAgent: string;
  maxBytes: number;
  signal?: AbortSignal;
  /** Abort if no data arrives for this long. */
  idleTimeoutMs?: number;
}

export interface DownloadResult {
  bytes: number;
  contentType: string;
  finalUrl: string;
}

/** Stream a URL to disk (following redirects), enforcing a size cap. Removes the partial file on failure. */
export async function downloadToFile(url: string, dst: string, opts: DownloadOptions): Promise<DownloadResult> {
  const f = opts.fetch ?? fetch;
  const idle = new AbortController();
  const signal = opts.signal ? AbortSignal.any([opts.signal, idle.signal]) : idle.signal;
  let timer = setTimeout(() => idle.abort(new DownloadError('Download stalled (no data received for too long).')), opts.idleTimeoutMs ?? 60_000);
  const bump = () => {
    clearTimeout(timer);
    timer = setTimeout(() => idle.abort(new DownloadError('Download stalled (no data received for too long).')), opts.idleTimeoutMs ?? 60_000);
  };

  try {
    const res = await f(url, { headers: { 'user-agent': opts.userAgent, accept: 'audio/*, */*' }, redirect: 'follow', signal });
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      throw new DownloadError(`Audio download failed: HTTP ${res.status} from ${new URL(res.url || url).host}.`);
    }
    const len = Number(res.headers.get('content-length') ?? 0);
    if (len > opts.maxBytes) {
      await res.body.cancel();
      throw new DownloadError(`Audio file is too large (${Math.round(len / 1e6)} MB; limit ${Math.round(opts.maxBytes / 1e6)} MB).`);
    }
    let bytes = 0;
    const limiter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        bytes += chunk.length;
        bump();
        if (bytes > opts.maxBytes) cb(new DownloadError(`Audio file exceeded the ${Math.round(opts.maxBytes / 1e6)} MB download limit.`));
        else cb(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(res.body as import('node:stream/web').ReadableStream), limiter, createWriteStream(dst), { signal });
    return { bytes, contentType: res.headers.get('content-type') ?? '', finalUrl: res.url || url };
  } catch (err) {
    await rm(dst, { force: true });
    if (err instanceof DownloadError) throw err;
    if (idle.signal.aborted && idle.signal.reason instanceof DownloadError) throw idle.signal.reason;
    if (opts.signal?.aborted) throw err;
    throw new DownloadError(`Audio download failed: ${describeFetchError(err)}`);
  } finally {
    clearTimeout(timer);
  }
}
