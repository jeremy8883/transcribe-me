import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import express from 'express';
import { statSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { cut, encodeForStt, probeDuration, run } from '../src/audio/ffmpeg.ts';
import { DownloadError, downloadToFile } from '../src/audio/download.ts';
import { OpenAiCompatibleStt, SttError, parseVerboseJson } from '../src/stt/client.ts';
import { listen, tempDir } from './helpers.ts';
import { startFakeStt } from './fakeStt.ts';

const dir = tempDir('audio-test-');
const src = join(dir, 'tone.wav');

beforeAll(async () => {
  await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=95', '-ac', '2', '-ar', '44100', src]);
});

describe('ffmpeg helpers', () => {
  it('encodes to small mono 16 kHz mp3 and opus', async () => {
    const mp3 = join(dir, 'tone.mp3');
    await encodeForStt(src, mp3, 'mp3');
    expect(await probeDuration(mp3)).toBeCloseTo(95, 0);
    expect(statSync(mp3).size).toBeLessThan(450_000); // ~32 kbps
    const ogg = join(dir, 'tone.ogg');
    await encodeForStt(src, ogg, 'opus');
    expect(await probeDuration(ogg)).toBeCloseTo(95, 0);
    const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', 'stream=channels,sample_rate', '-of', 'csv=p=0', mp3]);
    expect(stdout.trim()).toBe('16000,1');
  });

  it('cuts a chunk by stream copy', async () => {
    const mp3 = join(dir, 'tone2.mp3');
    await encodeForStt(src, mp3, 'mp3');
    const chunk = join(dir, 'chunk.mp3');
    await cut(mp3, chunk, 30, 20);
    expect(await probeDuration(chunk)).toBeCloseTo(20, 0);
  });

  it('reports a useful error for non-audio input', async () => {
    const bad = join(dir, 'bad.mp3');
    writeFileSync(bad, 'this is not audio');
    await expect(probeDuration(bad)).rejects.toThrow();
  });
});

describe('downloadToFile', () => {
  let base: string;
  let close: () => Promise<void>;
  beforeAll(async () => {
    const app = express();
    app.get('/ok.mp3', (_req, res) => res.type('audio/mpeg').send(Buffer.alloc(5000, 1)));
    app.get('/redirect', (_req, res) => res.redirect('/ok.mp3'));
    app.get('/big', (_req, res) => res.type('audio/mpeg').send(Buffer.alloc(20_000, 1)));
    app.get('/missing', (_req, res) => res.status(404).end());
    ({ url: base, close } = await listen(app));
  });
  afterAll(() => close());

  it('downloads following redirects', async () => {
    const dst = join(dir, 'dl.mp3');
    const r = await downloadToFile(`${base}/redirect`, dst, { userAgent: 't', maxBytes: 10_000 });
    expect(r.bytes).toBe(5000);
    expect(r.finalUrl).toBe(`${base}/ok.mp3`);
    expect(statSync(dst).size).toBe(5000);
  });

  it('enforces the size cap and removes partial files', async () => {
    const dst = join(dir, 'big.mp3');
    await expect(downloadToFile(`${base}/big`, dst, { userAgent: 't', maxBytes: 10_000 })).rejects.toBeInstanceOf(DownloadError);
    expect(existsSync(dst)).toBe(false);
  });

  it('explains HTTP errors', async () => {
    await expect(downloadToFile(`${base}/missing`, join(dir, 'x'), { userAgent: 't', maxBytes: 10 })).rejects.toThrow(/HTTP 404/);
  });
});

describe('OpenAiCompatibleStt', () => {
  it('sends verbose_json with segment timestamps and parses the result', async () => {
    const fake = await startFakeStt();
    try {
      const mp3 = join(dir, 'stt.mp3');
      await encodeForStt(src, mp3, 'mp3');
      const stt = new OpenAiCompatibleStt({ baseUrl: fake.baseUrl, apiKey: 'sk-test', model: 'whisper-large-v3', timeoutMs: 10_000 });
      const r = await stt.transcribe(mp3, { language: 'en' });
      expect(r.language).toBe('english');
      expect(r.segments).toHaveLength(10);
      expect(r.segments[1]).toEqual({ start: 10, end: 20, text: 'Words spoken at 10 seconds into this chunk.' });
      expect(fake.requests[0]).toMatchObject({
        model: 'whisper-large-v3',
        responseFormat: 'verbose_json',
        granularity: 'segment',
        language: 'en',
        fileName: 'stt.mp3',
        auth: 'Bearer sk-test',
      });
    } finally {
      await fake.close();
    }
  });

  it('retries 429s and then succeeds', async () => {
    const fake = await startFakeStt({ failFirst: 2 });
    try {
      const mp3 = join(dir, 'stt2.mp3');
      await encodeForStt(src, mp3, 'mp3');
      const stt = new OpenAiCompatibleStt({ baseUrl: fake.baseUrl, apiKey: 'k', model: 'whisper-1', timeoutMs: 10_000 });
      expect((await stt.transcribe(mp3, {})).segments.length).toBeGreaterThan(0);
    } finally {
      await fake.close();
    }
  });

  it('does not retry auth failures', async () => {
    const fake = await startFakeStt({ failFirst: 5, failStatus: 401 });
    try {
      const mp3 = join(dir, 'stt3.mp3');
      await encodeForStt(src, mp3, 'mp3');
      const stt = new OpenAiCompatibleStt({ baseUrl: fake.baseUrl, apiKey: 'k', model: 'whisper-1', timeoutMs: 10_000 });
      const err = await stt.transcribe(mp3, {}).catch((e) => e);
      expect(err).toBeInstanceOf(SttError);
      expect(err.message).toMatch(/STT_API_KEY/);
      expect(err.retryable).toBe(false);
    } finally {
      await fake.close();
    }
  });

  it('rejects models without segment timestamps', () => {
    expect(() => new OpenAiCompatibleStt({ baseUrl: 'http://x', apiKey: 'k', model: 'gpt-4o-mini-transcribe', timeoutMs: 1 })).toThrow(/timestamps/);
  });

  it('falls back to one segment when the provider omits segments', () => {
    expect(parseVerboseJson({ text: ' hi ', duration: 3 })).toEqual({ segments: [{ start: 0, end: 3, text: 'hi' }], language: undefined });
  });
});
