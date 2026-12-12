import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import express from 'express';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { loadConfig, type Config } from '../src/config.ts';
import { buildRuntime, type Runtime } from '../src/runtime.ts';
import { run } from '../src/audio/ffmpeg.ts';
import { AUTH_ENV, OAUTH_PASSWORD, listen, tempDir } from './helpers.ts';
import { passwordLogin } from '../scripts/oauthLogin.ts';
import { startFakeStt } from './fakeStt.ts';

const media = tempDir('media-');
let origin: string; // local "internet": feeds, audio, transcripts
let closeOrigin: () => Promise<void>;
let fake: Awaited<ReturnType<typeof startFakeStt>>;

const VTT = `WEBVTT

00:00:00.000 --> 00:00:06.000
<v Host>Welcome back to Garden Talk.

00:00:06.000 --> 00:00:14.000
<v Guest>The secret to tomatoes is deep watering, twice a week.
`;

function feedXml(o: string) {
  return `<?xml version="1.0"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:podcast="https://podcastindex.org/namespace/1.0">
<channel><title>Garden Talk</title>
  <item><title>Tomatoes</title><guid>gt-1</guid><pubDate>Mon, 02 Nov 2026 10:00:00 GMT</pubDate>
    <itunes:duration>00:14</itunes:duration>
    <enclosure url="${o}/audio/tomatoes.mp3" type="audio/mpeg" length="1"/>
    <podcast:transcript url="${o}/t/gt-1.vtt" type="text/vtt" language="en"/></item>
  <item><title>Marathon</title><guid>gt-2</guid><itunes:duration>5:00:00</itunes:duration>
    <enclosure url="${o}/audio/long.mp3" type="audio/mpeg" length="1"/></item>
  <item><title>Broken transcript</title><guid>gt-4</guid>
    <enclosure url="${o}/audio/broken.mp3" type="audio/mpeg" length="1"/>
    <podcast:transcript url="${o}/t/missing.vtt" type="text/vtt"/></item>
  <item><title>No transcript</title><guid>gt-3</guid>
    <enclosure url="${o}/audio/ep.mp3?tracking=1" type="audio/mpeg" length="1"/></item>
</channel></rss>`;
}

beforeAll(async () => {
  // 330 s of audio → with CHUNK_SECONDS=120 that's 3 chunks (0, 120, 240) with 5 s overlap.
  await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=300:duration=330', '-ac', '1', '-b:a', '48k', join(media, 'ep.mp3')]);
  const app = express();
  app.get('/feed.xml', (_req, res) => res.type('application/rss+xml').send(feedXml(origin)));
  app.get('/t/gt-1.vtt', (_req, res) => res.type('text/vtt').send(VTT));
  app.get('/audio/:name', (req, res) => res.sendFile(join(media, 'ep.mp3'), { headers: { 'content-type': 'audio/mpeg' } }));
  ({ url: origin, close: closeOrigin } = await listen(app));
  fake = await startFakeStt();
});

afterAll(async () => {
  await closeOrigin();
  await fake.close();
});

function config(overrides: Record<string, string> = {}): Config {
  return loadConfig({
    ...AUTH_ENV,
    DATA_DIR: tempDir('data-'),
    STT_BASE_URL: fake.baseUrl,
    STT_API_KEY: 'sk-fake',
    STT_MODEL: 'whisper-large-v3',
    CHUNK_SECONDS: '120',
    CHUNK_OVERLAP_SECONDS: '5',
    LOG_LEVEL: 'silent',
    // The fake "internet" runs on 127.0.0.1; the guard itself is tested below and in guard.test.ts.
    ALLOW_PRIVATE_URLS: 'true',
    ...overrides,
  });
}

async function startServer(cfg: Config) {
  const rt = buildRuntime(cfg);
  const srv = await listen(rt.app);
  const client = new Client({ name: 'it', version: '0' });
  const { accessToken } = await passwordLogin(srv.url, OAUTH_PASSWORD);
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${srv.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${accessToken}` } } }),
  );
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args });
    return { text: (r.content as { text: string }[])[0]!.text, isError: !!r.isError };
  };
  return {
    rt,
    call,
    client,
    async close() {
      await client.close();
      await srv.close();
      await rt.jobs.idle();
      rt.close();
    },
  };
}

const field = (text: string, key: string) => new RegExp(`^${key}: (.*)$`, 'm').exec(text)?.[1];

describe('end to end over MCP', () => {
  let s: Awaited<ReturnType<typeof startServer>>;
  let cfg: Config;
  beforeAll(async () => {
    cfg = config();
    s = await startServer(cfg);
  });
  afterAll(() => s.close());

  it('lists the tools', async () => {
    const tools = (await s.client.listTools()).tools.map((t) => t.name).sort();
    expect(tools).toEqual(['delete_transcript', 'get_transcript', 'list_episodes', 'list_transcripts', 'resolve_link', 'search_transcripts', 'transcribe']);
  });

  it('lists episodes from a feed', async () => {
    const r = await s.call('list_episodes', { feed_url_or_show_name: `${origin}/feed.xml` });
    expect(r.isError).toBe(false);
    expect(r.text).toContain('show: Garden Talk');
    expect(r.text).toContain('episode_guid: gt-1');
    expect(r.text).toContain('publisher_transcript: yes');
  });

  it('uses the publisher transcript when the feed has one (no STT)', async () => {
    const before = fake.requests.length;
    const r = await s.call('transcribe', { url: `${origin}/feed.xml`, episode_guid: 'gt-1' });
    expect(field(r.text, 'status')).toBe('complete');
    expect(field(r.text, 'method')).toBe('publisher');
    expect(r.text).toContain('[00:00:06] Guest: The secret to tomatoes is deep watering, twice a week.');
    expect(fake.requests.length).toBe(before);
  });

  it('asks for an episode_guid when given a show', async () => {
    const r = await s.call('transcribe', { url: `${origin}/feed.xml` });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/list_episodes/);
  });

  it('refuses episodes over MAX_EPISODE_MINUTES', async () => {
    const r = await s.call('transcribe', { url: `${origin}/feed.xml`, episode_guid: 'gt-2' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('code: limit_exceeded');
    expect(r.text).toMatch(/300 minutes.*240-minute/);
  });

  let sttId: string;
  it('transcribes with chunked STT, stitching timestamps across chunks', async () => {
    const before = fake.requests.length;
    const r = await s.call('transcribe', { url: `${origin}/feed.xml`, episode_guid: 'gt-3', wait_seconds: 40 });
    expect(field(r.text, 'status')).toBe('complete');
    expect(field(r.text, 'method')).toBe('stt');
    sttId = field(r.text, 'transcript_id')!;

    const reqs = fake.requests.slice(before);
    expect(reqs).toHaveLength(3);
    expect(reqs.every((q) => q.responseFormat === 'verbose_json' && q.granularity === 'segment' && q.auth === 'Bearer sk-fake')).toBe(true);
    const durations = reqs.map((q) => Math.round(q.duration)).sort((a, b) => a - b);
    expect(durations).toEqual([90, 125, 125]);

    const segs = s.rt.store.getSegments(sttId);
    for (let i = 1; i < segs.length; i++) expect(segs[i]!.start).toBeGreaterThanOrEqual(segs[i - 1]!.start);
    // Chunk 2 (offset 120) said "10 seconds into this chunk" at absolute 130 s.
    expect(segs.find((x) => x.start === 130)?.text).toBe('Words spoken at 10 seconds into this chunk.');
    expect(segs[segs.length - 1]!.start).toBeGreaterThanOrEqual(320);
    // Overlap handled: no segment from chunk 1's tail past the cut (122.5 s) besides the next chunk's.
    expect(segs.filter((x) => x.start >= 120 && x.start < 125)).toHaveLength(1);

    const row = s.rt.store.getTranscript(sttId)!;
    expect(row.stt_minutes).toBeCloseTo(5.5, 1);
    expect(row.language).toBe('english');
    // Audio cleaned up.
    expect(existsSync(join(cfg.DATA_DIR, 'audio', sttId))).toBe(false);
  });

  it('serves the cached transcript without new STT calls, also via the bare audio URL', async () => {
    const before = fake.requests.length;
    const r = await s.call('transcribe', { url: `${origin}/feed.xml`, episode_guid: 'gt-3' });
    expect(field(r.text, 'cached')).toBe('yes');
    expect(field(r.text, 'transcript_id')).toBe(sttId);
    const r2 = await s.call('transcribe', { url: `${origin}/audio/ep.mp3` });
    expect(field(r2.text, 'transcript_id')).toBe(sttId);
    expect(fake.requests.length).toBe(before);
  });

  it('returns a time window and paginates', async () => {
    const w = await s.call('get_transcript', { id: sttId, start_seconds: 125, end_seconds: 140 });
    expect(field(w.text, 'window')).toBe('00:02:05–00:02:20');
    expect(w.text).toContain('[00:02:10] Words spoken at 10 seconds into this chunk.');
    expect(w.text).not.toContain('[00:01:40]');

    let offset: number | undefined = 0;
    let all = '';
    let pages = 0;
    while (offset !== undefined) {
      const p = await s.call('get_transcript', { id: sttId, format: 'plain', offset, max_chars: 1000 });
      all += p.text.split('\n\n').slice(1).join('\n\n');
      const n = field(p.text, 'next_offset');
      offset = n ? Number(n) : undefined;
      pages++;
    }
    expect(pages).toBeGreaterThan(1);
    expect(all).toContain('Words spoken at 0 seconds');

    const srt = await s.call('get_transcript', { id: sttId, format: 'srt', start_seconds: 0, end_seconds: 5 });
    expect(srt.text).toContain('00:00:00,000 --> 00:00:10,000');
  });

  it('searches transcript text', async () => {
    const r = await s.call('search_transcripts', { query: 'tomatoes watering' });
    expect(field(r.text, 'matches')).toBe('1');
    expect(r.text).toContain('Garden Talk — Tomatoes');
    expect(r.text).toContain('at 00:00:06');
    expect(r.text).toContain('«watering»');
  });

  it('lists and deletes transcripts', async () => {
    const list = await s.call('list_transcripts');
    expect(field(list.text, 'count')).toBe('2');
    const del = await s.call('delete_transcript', { id: sttId });
    expect(del.isError).toBe(false);
    const again = await s.call('get_transcript', { id: sttId });
    expect(again.isError).toBe(true);
    expect(again.text).toContain('list_transcripts');
  });
});

describe('job behaviour', () => {
  it('returns processing when it cannot finish in wait_seconds, then completes on polling', async () => {
    const slow = await startFakeStt({ delayMs: 1500 });
    const s = await startServer(config({ STT_BASE_URL: slow.baseUrl }));
    try {
      const r = await s.call('transcribe', { url: `${origin}/audio/ep.mp3`, wait_seconds: 0 });
      expect(field(r.text, 'status')).toMatch(/queued|processing/);
      expect(field(r.text, 'next')).toMatch(/get_transcript/);
      const id = field(r.text, 'transcript_id')!;
      let status = '';
      for (let i = 0; i < 100 && status !== 'complete'; i++) {
        await new Promise((res) => setTimeout(res, 200));
        const p = await s.call('get_transcript', { id });
        status = field(p.text, 'status')!;
        if (status === 'processing') expect(p.text).toMatch(/progress: /);
      }
      expect(status).toBe('complete');
    } finally {
      await s.close();
      await slow.close();
    }
  });

  it('fails with a clear error when the daily STT budget is used up', async () => {
    const s = await startServer(config({ MAX_STT_MINUTES_PER_DAY: '3' }));
    try {
      const r = await s.call('transcribe', { url: `${origin}/audio/ep.mp3`, wait_seconds: 20 });
      expect(field(r.text, 'status')).toBe('failed');
      expect(field(r.text, 'error')).toMatch(/Daily speech-to-text budget reached.*resets at/);
    } finally {
      await s.close();
    }
  });

  it('stores the STT provider error when transcription fails', async () => {
    const broken = await startFakeStt({ failFirst: 100, failStatus: 401 });
    const s = await startServer(config({ STT_BASE_URL: broken.baseUrl }));
    try {
      const r = await s.call('transcribe', { url: `${origin}/audio/ep.mp3`, wait_seconds: 20 });
      expect(field(r.text, 'status')).toBe('failed');
      expect(field(r.text, 'error')).toMatch(/rejected the API key/);
      // Failed jobs can be retried by calling transcribe again (same id).
      const id = field(r.text, 'transcript_id');
      const again = await s.call('transcribe', { url: `${origin}/audio/ep.mp3`, wait_seconds: 20 });
      expect(field(again.text, 'transcript_id')).toBe(id);
    } finally {
      await s.close();
      await broken.close();
    }
  });

  it('refuses STT work when no STT key is configured but still serves publisher transcripts', async () => {
    const s = await startServer(config({ STT_API_KEY: '' }));
    try {
      const r = await s.call('transcribe', { url: `${origin}/audio/ep.mp3` });
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(/STT_API_KEY/);
      const pub = await s.call('transcribe', { url: `${origin}/feed.xml`, episode_guid: 'gt-1' });
      expect(field(pub.text, 'method')).toBe('publisher');
      // A publisher transcript that can't be fetched is reported as such, not as "no transcript".
      const broken = await s.call('transcribe', { url: `${origin}/feed.xml`, episode_guid: 'gt-4', wait_seconds: 10 });
      expect(field(broken.text, 'status')).toBe('failed');
      expect(field(broken.text, 'error')).toMatch(/publisher's transcript couldn't be used \(text\/vtt: HTTP 404\)/);
    } finally {
      await s.close();
    }
  });

  it('refuses to fetch private network addresses by default', async () => {
    const s = await startServer(config({ ALLOW_PRIVATE_URLS: '' }));
    try {
      for (const url of [`${origin}/audio/ep.mp3`, 'http://homeassistant:8123/', 'https://printer.local/feed.xml']) {
        const r = await s.call('resolve_link', { url });
        expect(r.isError, url).toBe(true);
        expect(r.text).toMatch(/code: blocked_url/);
        expect(r.text).toMatch(/Refusing to fetch/);
      }
    } finally {
      await s.close();
    }
  });

  it('re-queues unfinished jobs after a restart', async () => {
    const cfg = config();
    const rt1: Runtime = buildRuntime(cfg, { stt: null });
    const ep = rt1.store.insertEpisode({ source: 'direct', title: 'Interrupted', audioUrl: `${origin}/audio/ep.mp3`, audioKey: 'x' });
    const t = rt1.store.createTranscript(ep.id, null);
    rt1.store.markProcessing(t.id);
    rt1.close();

    const rt2 = buildRuntime(cfg);
    try {
      expect(rt2.service.recover()).toBe(1);
      await rt2.jobs.waitFor(t.id, 25_000);
      expect(rt2.store.getTranscript(t.id)!.status).toBe('complete');
    } finally {
      await rt2.jobs.idle();
      rt2.close();
    }
  });

  it('keeps the downloaded audio when KEEP_AUDIO is set', async () => {
    const cfg = config({ KEEP_AUDIO: 'true' });
    const s = await startServer(cfg);
    try {
      const r = await s.call('transcribe', { url: `${origin}/audio/ep.mp3`, wait_seconds: 40 });
      const id = field(r.text, 'transcript_id')!;
      expect(readdirSync(join(cfg.DATA_DIR, 'audio', id))).toEqual(['source.mp3']);
      await s.call('delete_transcript', { id });
      expect(existsSync(join(cfg.DATA_DIR, 'audio', id))).toBe(false);
    } finally {
      await s.close();
    }
  });
});
