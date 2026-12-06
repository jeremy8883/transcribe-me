import { openAsBlob } from 'node:fs';
import { basename } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Segment } from '../transcripts/types.ts';
import { log } from '../log.ts';
import { describeFetchError } from '../resolve/http.ts';

export class SttError extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable: boolean) {
    super(message);
    this.retryable = retryable;
    this.name = 'SttError';
  }
}

export interface SttResult {
  segments: Segment[];
  language?: string;
}

export interface SttClient {
  transcribe(file: string, opts: { language?: string | null; signal?: AbortSignal }): Promise<SttResult>;
}

export interface SttConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  maxAttempts?: number;
  fetch?: typeof fetch;
}

interface VerboseJson {
  text?: string;
  language?: string;
  duration?: number;
  segments?: { start: number; end: number; text: string }[];
}

/**
 * Client for OpenAI-compatible `/audio/transcriptions` endpoints (Groq, Fireworks, OpenAI whisper-1,
 * self-hosted faster-whisper servers, ...). Requests segment-level timestamps via verbose_json.
 */
export class OpenAiCompatibleStt implements SttClient {
  private readonly cfg: SttConfig;
  constructor(cfg: SttConfig) {
    this.cfg = cfg;
    if (/gpt-4o.*transcribe/i.test(cfg.model)) {
      // These models don't support verbose_json/segment timestamps.
      throw new Error(`STT_MODEL "${cfg.model}" doesn't return segment timestamps; use whisper-1 or a Whisper large-v3 model.`);
    }
  }

  async transcribe(file: string, opts: { language?: string | null; signal?: AbortSignal }): Promise<SttResult> {
    const url = this.cfg.baseUrl.replace(/\/+$/, '') + '/audio/transcriptions';
    const maxAttempts = this.cfg.maxAttempts ?? 5;
    const f = this.cfg.fetch ?? fetch;

    for (let attempt = 1; ; attempt++) {
      const form = new FormData();
      form.append('file', await openAsBlob(file), basename(file));
      form.append('model', this.cfg.model);
      form.append('response_format', 'verbose_json');
      form.append('timestamp_granularities[]', 'segment');
      form.append('temperature', '0');
      if (opts.language) form.append('language', opts.language);

      let res: Response | undefined;
      let failure: SttError;
      try {
        const signal = opts.signal
          ? AbortSignal.any([opts.signal, AbortSignal.timeout(this.cfg.timeoutMs)])
          : AbortSignal.timeout(this.cfg.timeoutMs);
        res = await f(url, { method: 'POST', headers: { authorization: `Bearer ${this.cfg.apiKey}` }, body: form, signal });
        if (res.ok) return parseVerboseJson((await res.json()) as VerboseJson);
        failure = await errorFor(res);
      } catch (err) {
        if (opts.signal?.aborted) throw err;
        failure = err instanceof SttError ? err : new SttError(`STT request failed: ${describeFetchError(err)}`, true);
      }

      if (!failure.retryable || attempt >= maxAttempts) throw failure;
      const retryAfter = Number(res?.headers.get('retry-after'));
      const delay = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : Math.min(30_000, 1000 * 2 ** (attempt - 1));
      log.warn({ attempt, status: res?.status, delayMs: delay }, 'stt request failed, retrying');
      await sleep(Math.min(delay, 60_000), undefined, { signal: opts.signal });
    }
  }
}

async function errorFor(res: Response): Promise<SttError> {
  let detail = '';
  try {
    const body = (await res.json()) as { error?: { message?: string } | string };
    detail = typeof body.error === 'string' ? body.error : (body.error?.message ?? '');
  } catch {
    /* non-JSON error body */
  }
  detail = detail.slice(0, 300);
  const s = res.status;
  if (s === 401 || s === 403) return new SttError(`STT provider rejected the API key (HTTP ${s}). Check STT_API_KEY.`, false);
  if (s === 413) return new SttError('Audio chunk was too large for the STT provider (HTTP 413). Lower CHUNK_SECONDS.', false);
  if (s === 429) return new SttError(`STT provider rate limit hit (HTTP 429)${detail ? `: ${detail}` : ''}.`, true);
  if (s >= 500) return new SttError(`STT provider error (HTTP ${s})${detail ? `: ${detail}` : ''}.`, true);
  return new SttError(`STT provider rejected the request (HTTP ${s})${detail ? `: ${detail}` : ''}.`, false);
}

export function parseVerboseJson(data: VerboseJson): SttResult {
  const segments = (data.segments ?? [])
    .map((s) => ({ start: Number(s.start), end: Number(s.end), text: String(s.text ?? '').trim() }))
    .filter((s) => s.text && Number.isFinite(s.start));
  if (segments.length === 0 && data.text?.trim()) {
    segments.push({ start: 0, end: data.duration ?? 0, text: data.text.trim() });
  }
  return { segments, language: data.language };
}
