import express from 'express';
import { writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { probeDuration } from '../src/audio/ffmpeg.ts';
import { listen, tempDir } from './helpers.ts';

export interface FakeSttRequest {
  model: string;
  responseFormat: string;
  granularity: string;
  language?: string;
  fileName: string;
  bytes: number;
  duration: number;
  auth: string | undefined;
}

/**
 * A fake OpenAI-compatible /audio/transcriptions server. It probes each uploaded chunk with ffprobe
 * and returns one segment every 10 s of its duration, so the pipeline's chunking, offsetting and
 * stitching can be checked end to end.
 */
export async function startFakeStt(opts: { failFirst?: number; failStatus?: number; delayMs?: number } = {}) {
  const requests: FakeSttRequest[] = [];
  let failuresLeft = opts.failFirst ?? 0;
  const dir = tempDir('fake-stt-');
  const app = express();
  app.post('/v1/audio/transcriptions', express.raw({ type: 'multipart/form-data', limit: '30mb' }), async (req, res) => {
    if (failuresLeft > 0) {
      failuresLeft--;
      res.setHeader('retry-after', '0');
      res.status(opts.failStatus ?? 429).json({ error: { message: 'slow down' } });
      return;
    }
    const form = await new Response(req.body as Buffer, { headers: { 'content-type': req.headers['content-type']! } }).formData();
    const file = form.get('file') as File;
    const path = join(dir, `${requests.length}-${file.name}`);
    await writeFile(path, Buffer.from(await file.arrayBuffer()));
    const duration = await probeDuration(path);
    await rm(path);
    requests.push({
      model: String(form.get('model')),
      responseFormat: String(form.get('response_format')),
      granularity: String(form.get('timestamp_granularities[]')),
      language: form.get('language') ? String(form.get('language')) : undefined,
      fileName: file.name,
      bytes: file.size,
      duration,
      auth: req.headers.authorization,
    });
    if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
    const segments = [];
    for (let t = 0; t < duration; t += 10) {
      segments.push({ id: segments.length, start: t, end: Math.min(t + 10, duration), text: ` Words spoken at ${Math.round(t)} seconds into this chunk.` });
    }
    res.json({ task: 'transcribe', language: 'english', duration, text: segments.map((s) => s.text).join(''), segments });
  });
  const srv = await listen(app);
  return { baseUrl: `${srv.url}/v1`, requests, close: srv.close };
}
