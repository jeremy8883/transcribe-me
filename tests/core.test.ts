import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { loadConfig } from '../src/config.ts';
import { TokenBucketLimiter } from '../src/ratelimit.ts';
import { Store, toFtsQuery } from '../src/db.ts';
import { redactPath } from '../src/log.ts';
import { AUTH_ENV, OAUTH_PASSWORD, tempDir } from './helpers.ts';

describe('config', () => {
  it('applies defaults', () => {
    const c = loadConfig(AUTH_ENV);
    expect(c.STT_BASE_URL).toBe('https://api.groq.com/openai/v1');
    expect(c.STT_MODEL).toBe('whisper-large-v3');
    expect(c.MAX_EPISODE_MINUTES).toBe(240);
    expect(c.KEEP_AUDIO).toBe(false);
  });

  it('picks the recommended STT model when STT_MODEL is empty, and respects a pinned one', () => {
    expect(loadConfig(AUTH_ENV).STT_MODEL).toBe('whisper-large-v3');
    expect(loadConfig({ ...AUTH_ENV, STT_MODEL: '' }).STT_MODEL).toBe('whisper-large-v3');
    expect(loadConfig({ ...AUTH_ENV, STT_BASE_URL: 'https://api.openai.com/v1' }).STT_MODEL).toBe('whisper-1');
    expect(loadConfig({ ...AUTH_ENV, STT_MODEL: 'whisper-large-v3-turbo' }).STT_MODEL).toBe('whisper-large-v3-turbo');
  });

  it('asks for STT_MODEL with a provider it has no recommendation for', () => {
    const custom = { ...AUTH_ENV, STT_BASE_URL: 'http://whisper.lan:8000/v1' };
    expect(() => loadConfig({ ...custom, STT_API_KEY: 'k' })).toThrow(/STT_MODEL is required: there's no recommended model for whisper\.lan:8000/);
    expect(loadConfig({ ...custom, STT_API_KEY: 'k', STT_MODEL: 'large-v3' }).STT_MODEL).toBe('large-v3');
    expect(() => loadConfig(custom)).not.toThrow(); // STT disabled anyway
  });

  it('rejects a short password without echoing it', () => {
    expect(() => loadConfig({ ...AUTH_ENV, OAUTH_PASSWORD: 'short-pw' })).toThrow(/at least 12/);
    try {
      loadConfig({ ...AUTH_ENV, OAUTH_PASSWORD: 'short-pw' });
    } catch (e) {
      expect(String(e)).not.toContain('short-pw');
    }
  });

  it('says where to set missing settings, including empty ones from Home Assistant', () => {
    expect(() => loadConfig({})).toThrow(/PUBLIC_URL is required\. Set it in \.env, or as public_url in the Home Assistant add-on's Configuration tab/);
    expect(() => loadConfig({ PUBLIC_URL: '', OAUTH_PASSWORD: '' })).toThrow(/OAUTH_PASSWORD is required/);
  });

  it('requires an https origin', () => {
    expect(() => loadConfig({ OAUTH_PASSWORD, PUBLIC_URL: 'http://t.example' })).toThrow(/https/);
    expect(() => loadConfig({ OAUTH_PASSWORD, PUBLIC_URL: 'https://t.example/mcp' })).toThrow(/just the origin/);
    expect(loadConfig({ OAUTH_PASSWORD, PUBLIC_URL: 'http://localhost:8080' }).PUBLIC_URL.origin).toBe('http://localhost:8080');
  });
});

describe('redactPath', () => {
  it('hides anything after /mcp/ (old path-token URLs)', () => {
    expect(redactPath('/mcp/0123456789abcdef0123456789abcdef')).toBe('/mcp/:token');
    expect(redactPath('/mcp')).toBe('/mcp');
    expect(redactPath('/healthz')).toBe('/healthz');
  });
});

describe('TokenBucketLimiter', () => {
  it('refills over time', () => {
    let now = 0;
    const l = new TokenBucketLimiter(60, () => now);
    for (let i = 0; i < 60; i++) expect(l.take('a')).toBe(0);
    expect(l.take('a')).toBeGreaterThan(0);
    expect(l.take('b')).toBe(0); // independent keys
    now += 1000;
    expect(l.take('a')).toBe(0);
  });
});

describe('Store', () => {
  const store = () => new Store(join(tempDir(), 'db.sqlite'));

  it('stores, searches and deletes transcripts', () => {
    const s = store();
    const ep = s.insertEpisode({ source: 'rss', title: 'Ep 1', showTitle: 'Show', feedUrl: 'https://f', guid: 'g1' });
    const t = s.createTranscript(ep.id, null);
    expect(t.status).toBe('queued');
    s.completeTranscript(t.id, {
      method: 'stt',
      language: 'en',
      hasTimestamps: true,
      segments: [
        { start: 0, end: 5, text: 'Welcome to the show about sourdough baking.' },
        { start: 5, end: 9, text: 'Today we discuss hydration levels.' },
      ],
    });
    expect(s.findEpisode({ feedUrl: 'https://f', guid: 'g1' })?.id).toBe(ep.id);
    const hits = s.search('hydration', 10);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ transcript_id: t.id, start: 5, title: 'Ep 1' });
    expect(hits[0]!.snippet).toContain('«hydration»');
    // porter stemming
    expect(s.search('baked', 10)).toHaveLength(1);
    // FTS syntax characters don't blow up
    expect(s.search('"unbalanced AND (', 10)).toEqual([]);

    expect(s.deleteTranscript(t.id)).toBe(true);
    expect(s.getTranscript(t.id)).toBeUndefined();
    expect(s.getEpisode(ep.id)).toBeUndefined();
    expect(s.search('hydration', 10)).toEqual([]);
  });

  it('enforces the daily STT budget', () => {
    const s = store();
    const day = new Date('2026-01-01T10:00:00Z');
    expect(s.tryReserveSttMinutes(400, 600, day)).toBe(true);
    expect(s.tryReserveSttMinutes(201, 600, day)).toBe(false);
    expect(s.tryReserveSttMinutes(200, 600, day)).toBe(true);
    expect(s.sttMinutesToday(day)).toBe(600);
    expect(s.tryReserveSttMinutes(100, 600, new Date('2026-01-02T00:00:01Z'))).toBe(true);
  });

  it('builds safe FTS queries', () => {
    expect(toFtsQuery('hello world')).toBe('"hello" "world"');
    expect(toFtsQuery('***')).toBeNull();
  });
});
