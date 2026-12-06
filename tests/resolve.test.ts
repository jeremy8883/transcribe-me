import { describe, expect, it } from 'vitest';
import { audioCacheKey, episodeFromShow, resolveLink } from '../src/resolve/index.ts';
import { ResolveError, type ResolvedEpisode } from '../src/resolve/types.ts';
import { normalizeTitle, similarity } from '../src/resolve/match.ts';
import { parseFeed, parseDuration } from '../src/resolve/rss.ts';
import { parsePocketCastsPath } from '../src/resolve/pocketcasts.ts';
import { fakeHttp, fixture, type Route } from './fakeFetch.ts';

const SHOW_ID = '1528594034';
const FEED = 'https://feeds.simplecast.com/6HKOhNgS';
const lookupJson = JSON.parse(fixture('itunes-lookup-hard-fork.json'));
const podcastOnly = JSON.stringify({ resultCount: 1, results: [lookupJson.results[0]] });
const xml = { headers: { 'content-type': 'application/rss+xml' } };
const html = { headers: { 'content-type': 'text/html; charset=utf-8' } };
const json = { headers: { 'content-type': 'application/json' } };

/** Recorded iTunes + RSS responses for Hard Fork. */
function hardForkRoutes(feedBody = fixture('feed-hard-fork.xml')): Record<string, Route> {
  return {
    [`https://itunes.apple.com/lookup?id=${SHOW_ID}`]: { body: podcastOnly, ...json },
    [`https://itunes.apple.com/lookup?id=${SHOW_ID}&entity=podcastEpisode&limit=200`]: { body: fixture('itunes-lookup-hard-fork.json'), ...json },
    'https://itunes.apple.com/search?media=podcast&entity=podcast&limit=15&term=Hard%20Fork': { body: fixture('itunes-search-hard-fork.json'), ...json },
    [FEED]: { body: feedBody, ...xml },
  };
}

async function expectResolveError(p: Promise<unknown>, code: string): Promise<ResolveError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(ResolveError);
    expect((e as ResolveError).code).toBe(code);
    return e as ResolveError;
  }
  throw new Error('expected a ResolveError');
}

describe('matching', () => {
  it('normalises titles and slugs to the same thing', () => {
    expect(normalizeTitle('What’s a Hard Fork?')).toBe(normalizeTitle('whats-a-hard-fork'));
    expect(normalizeTitle('Can A.I. Help You Get a Second Date?')).toBe('can a i help you get a second date');
  });
  it('prefers exact show names over supersets', () => {
    expect(similarity('Hard Fork', 'Hard Fork')).toBe(1);
    expect(similarity('Hard Fork', 'Hard Fork Decentralized')).toBeLessThan(0.8);
  });
});

describe('rss', () => {
  it('parses the recorded feed', () => {
    const feed = parseFeed(fixture('feed-hard-fork.xml'), FEED);
    expect(feed.title).toBe('Hard Fork');
    expect(feed.episodes).toHaveLength(4);
    expect(feed.episodes[1]).toMatchObject({
      guid: '52074890-849c-4f5a-ae5d-f3f4ba9ebe2a',
      title: 'How A.I. Is Transforming Mathematics',
      publishedAt: '2026-11-27T11:00:00.000Z',
    });
    expect(feed.episodes[2]!.title).toBe("Are We in an A.I. Bubble? We're About to Find Out.");
    expect(feed.episodes[1]!.audioUrl).toMatch(/^https:\/\/.+\.mp3/);
    expect(feed.episodes[1]!.durationSeconds).toBeGreaterThan(0);
  });

  it('parses podcast:transcript tags', () => {
    const feed = parseFeed(
      `<?xml version="1.0"?><rss xmlns:podcast="https://podcastindex.org/namespace/1.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel><title>T</title>
      <item><title>E1</title><guid isPermaLink="false">abc</guid><itunes:duration>1:02:03</itunes:duration>
        <enclosure url="https://cdn/e1.mp3" type="audio/mpeg" length="1"/>
        <podcast:transcript url="https://cdn/e1.vtt" type="text/vtt" language="en"/>
        <podcast:transcript url="https://cdn/e1.html" type="text/html"/></item></channel></rss>`,
      'https://f',
    );
    expect(feed.episodes[0]).toEqual({
      guid: 'abc',
      title: 'E1',
      audioUrl: 'https://cdn/e1.mp3',
      durationSeconds: 3723,
      publishedAt: undefined,
      transcripts: [
        { url: 'https://cdn/e1.vtt', type: 'text/vtt', language: 'en', rel: undefined },
        { url: 'https://cdn/e1.html', type: 'text/html', language: undefined, rel: undefined },
      ],
    });
  });

  it('parses durations', () => {
    expect(parseDuration('3600')).toBe(3600);
    expect(parseDuration('45:30')).toBe(2730);
    expect(parseDuration('bad')).toBeUndefined();
  });
});

describe('audioCacheKey', () => {
  it('strips tracking prefixes and query strings', () => {
    const url = lookupJson.results[1].episodeUrl as string;
    expect(audioCacheKey(url)).toBe(
      'nyt.simplecastaudio.com/3e43d072-f8a5-430f-bc8e-4c70aafdf3c7/episodes/1a76ed5c-4d57-46df-8ae2-190a52804946/audio/128/default.mp3',
    );
    expect(audioCacheKey('https://CDN.example.com/a/b.mp3?x=1')).toBe('cdn.example.com/a/b.mp3');
  });
});

describe('Apple Podcasts', () => {
  it('resolves an episode via the Lookup API and matches it in the feed by GUID', async () => {
    const http = fakeHttp(hardForkRoutes());
    const r = (await resolveLink(
      http,
      'https://podcasts.apple.com/us/podcast/how-a-i-is-transforming-mathematics/id1528594034?i=1000804370450',
    )) as ResolvedEpisode;
    expect(r).toMatchObject({
      kind: 'episode',
      source: 'apple',
      showTitle: 'Hard Fork',
      episodeTitle: 'How A.I. Is Transforming Mathematics',
      feedUrl: FEED,
      guid: '52074890-849c-4f5a-ae5d-f3f4ba9ebe2a',
      publishedAt: '2026-11-27T11:00:00.000Z',
      transcripts: [],
    });
    expect(r.audioUrl).toContain('912177c1-4ce9-4a8d-81e7-af816ca8a851');
    expect(r.notes).toEqual([]);
  });

  it("falls back to Apple's audio URL when the episode has dropped out of the feed", async () => {
    const feed = fixture('feed-hard-fork.xml').replace(/<item>(?:(?!<\/item>)[\s\S])*Transforming Mathematics[\s\S]*?<\/item>/, '');
    const http = fakeHttp(hardForkRoutes(feed));
    const r = (await resolveLink(http, 'https://podcasts.apple.com/us/podcast/x/id1528594034?i=1000804370450')) as ResolvedEpisode;
    expect(r.guid).toBe('52074890-849c-4f5a-ae5d-f3f4ba9ebe2a');
    expect(r.durationSeconds).toBe(2270);
    expect(r.audioUrl).toContain('912177c1');
    expect(r.notes.join(' ')).toMatch(/isn't in the public RSS feed/);
  });

  it('scrapes the episode page when the episode is older than the Lookup API window', async () => {
    const url = 'https://podcasts.apple.com/us/podcast/x/id1528594034?i=999';
    const http = fakeHttp({ ...hardForkRoutes(), [url]: { body: fixture('apple-episode.html'), ...html } });
    const r = (await resolveLink(http, url)) as ResolvedEpisode;
    expect(r.episodeTitle).toBe('How A.I. Is Transforming Mathematics');
    expect(r.guid).toBe('52074890-849c-4f5a-ae5d-f3f4ba9ebe2a');
  });

  it('returns the show for a show link', async () => {
    const http = fakeHttp(hardForkRoutes());
    const r = await resolveLink(http, 'https://podcasts.apple.com/us/podcast/hard-fork/id1528594034');
    expect(r).toEqual({ kind: 'show', source: 'apple', pageUrl: expect.any(String), showTitle: 'Hard Fork', feedUrl: FEED, notes: [] });
  });

  it('explains subscription-only shows', async () => {
    const http = fakeHttp({
      'https://itunes.apple.com/lookup?id=42': { body: JSON.stringify({ resultCount: 1, results: [{ wrapperType: 'track', kind: 'podcast', collectionId: 42, collectionName: 'Paywalled' }] }), ...json },
    });
    const e = await expectResolveError(resolveLink(http, 'https://podcasts.apple.com/us/podcast/x/id42?i=1'), 'no_feed');
    expect(e.message).toContain('Paywalled');
  });
});

describe('Spotify', () => {
  it('resolves an episode by show name + title via iTunes search', async () => {
    const url = 'https://open.spotify.com/episode/3T2MHkFenI1OI1o9lOL5ts';
    const http = fakeHttp({ ...hardForkRoutes(), [url]: { body: fixture('spotify-episode-in-feed.html'), ...html } });
    const r = (await resolveLink(http, url)) as ResolvedEpisode;
    expect(r).toMatchObject({
      source: 'spotify',
      showTitle: 'Hard Fork',
      episodeTitle: 'What’s a Hard Fork?',
      guid: '4e573fc5-f8ff-404c-af6e-a003d8835d31',
      feedUrl: FEED,
    });
    expect(r.audioUrl).toMatch(/\.mp3/);
  });

  it('explains when the show is found but the episode is not in the public feed', async () => {
    const url = 'https://open.spotify.com/episode/3m419KWGstNMPr9CV6SSWs';
    const http = fakeHttp({ ...hardForkRoutes(), [url]: { body: fixture('spotify-episode-not-in-feed.html'), ...html } });
    const e = await expectResolveError(resolveLink(http, url), 'not_found');
    expect(e.message).toMatch(/Code Red.*2025-12-05.*Spotify-exclusive/);
    expect(e.hint).toContain(FEED);
  });

  it('flags likely Spotify exclusives', async () => {
    const url = 'https://open.spotify.com/episode/3m419KWGstNMPr9CV6SSWs';
    const http = fakeHttp({
      [url]: { body: fixture('spotify-episode-not-in-feed.html'), ...html },
      'https://itunes.apple.com/search?media=podcast&entity=podcast&limit=15&term=Hard%20Fork': { body: '{"resultCount":0,"results":[]}', ...json },
    });
    const e = await expectResolveError(resolveLink(http, url), 'spotify_exclusive');
    expect(e.message).toContain('Hard Fork');
  });

  it('resolves a show link', async () => {
    const url = 'https://open.spotify.com/show/44fllCS2FTFr2x2kjP9xeT';
    const http = fakeHttp({ ...hardForkRoutes(), [url]: { body: fixture('spotify-show.html'), ...html } });
    expect(await resolveLink(http, url)).toMatchObject({ kind: 'show', showTitle: 'Hard Fork', feedUrl: FEED });
  });
});

describe('Pocket Casts', () => {
  const EP = 'https://pocketcasts.com/podcast/hard-fork/467b49a0-c657-0138-e72e-0acc26574db2/whats-a-hard-fork/0b1c2d3e-0000-4000-8000-000000000001';

  it('parses slugs from web links', () => {
    expect(parsePocketCastsPath(new URL(EP))).toEqual({ showSlug: 'hard fork', episodeSlug: 'whats a hard fork' });
    expect(parsePocketCastsPath(new URL('https://pocketcasts.com/podcast/hard-fork/467b49a0-c657-0138-e72e-0acc26574db2'))).toEqual({
      showSlug: 'hard fork',
      episodeSlug: undefined,
    });
  });

  it('follows a pca.st share link and resolves from slugs even when the page is blocked (403)', async () => {
    const http = fakeHttp({
      ...hardForkRoutes(),
      'https://itunes.apple.com/search?media=podcast&entity=podcast&limit=15&term=hard%20fork': { body: fixture('itunes-search-hard-fork.json'), ...json },
      'https://pca.st/episode/0b1c2d3e': { status: 301, headers: { location: EP } },
      [EP]: () => ({ status: 403, body: '<title>Error 403 | Pocket Casts</title>', ...html }),
    });
    const r = (await resolveLink(http, 'https://pca.st/episode/0b1c2d3e')) as ResolvedEpisode;
    expect(r).toMatchObject({ source: 'pocketcasts', episodeTitle: 'What’s a Hard Fork?', guid: '4e573fc5-f8ff-404c-af6e-a003d8835d31', pageUrl: EP });
  });

  it('uses an RSS link from the page when it is readable', async () => {
    const page = `<html><head><meta property="og:title" content="What’s a Hard Fork?"><link rel="alternate" type="application/rss+xml" href="${FEED}"></head></html>`;
    const http = fakeHttp({ ...hardForkRoutes(), [EP]: { body: page, ...html } });
    const r = (await resolveLink(http, EP)) as ResolvedEpisode;
    expect(r.guid).toBe('4e573fc5-f8ff-404c-af6e-a003d8835d31');
    expect(http.calls.some((c) => c.includes('itunes.apple.com/search'))).toBe(false);
  });

  it('explains when a share link has no recognisable show', async () => {
    const http = fakeHttp({
      'https://pca.st/xyz': { status: 302, headers: { location: 'https://play.pocketcasts.com/web/podcasts/abc' } },
      'https://play.pocketcasts.com/web/podcasts/abc': { status: 403 },
    });
    await expectResolveError(resolveLink(http, 'https://pca.st/xyz'), 'not_found');
  });
});

describe('RSS and direct audio', () => {
  it('treats a feed URL as a show and picks an episode by GUID', async () => {
    const http = fakeHttp(hardForkRoutes());
    const show = await resolveLink(http, FEED);
    expect(show).toMatchObject({ kind: 'show', source: 'rss', showTitle: 'Hard Fork', feedUrl: FEED });
    if (show.kind !== 'show') throw new Error();
    const ep = await episodeFromShow(http, show, '52074890-849c-4f5a-ae5d-f3f4ba9ebe2a');
    expect(ep.episodeTitle).toBe('How A.I. Is Transforming Mathematics');
    await expectResolveError(episodeFromShow(http, show, 'nope'), 'not_found');
  });

  it('detects a feed served as text/xml with no extension', async () => {
    const http = fakeHttp({ 'https://example.com/feed': { body: fixture('feed-hard-fork.xml'), headers: { 'content-type': 'text/xml' } } });
    expect(await resolveLink(http, 'https://example.com/feed')).toMatchObject({ kind: 'show', feedUrl: 'https://example.com/feed' });
  });

  it('finds a feed linked from an HTML page', async () => {
    const http = fakeHttp({
      'https://example.com/show': { body: `<html><head><title>My Show</title><link rel="alternate" type="application/rss+xml" href="/rss"></head></html>`, ...html },
    });
    expect(await resolveLink(http, 'https://example.com/show')).toMatchObject({ kind: 'show', feedUrl: 'https://example.com/rss', showTitle: 'My Show' });
  });

  it('treats audio content types as direct audio', async () => {
    const http = fakeHttp({ 'https://cdn.example.com/files/My%20Episode.mp3': { body: 'ID3', headers: { 'content-type': 'audio/mpeg' } } });
    const r = await resolveLink(http, 'https://cdn.example.com/files/My%20Episode.mp3');
    expect(r).toMatchObject({ kind: 'episode', source: 'direct', episodeTitle: 'My Episode', audioUrl: 'https://cdn.example.com/files/My%20Episode.mp3' });
  });

  it('rejects YouTube, non-http and unknown content', async () => {
    await expectResolveError(resolveLink(fakeHttp({}), 'https://youtu.be/abc'), 'unsupported_url');
    await expectResolveError(resolveLink(fakeHttp({}), 'ftp://x/y.mp3'), 'unsupported_url');
    await expectResolveError(resolveLink(fakeHttp({}), 'not a url'), 'unsupported_url');
    const http = fakeHttp({ 'https://example.com/x': { body: '<html>hi</html>', ...html } });
    await expectResolveError(resolveLink(http, 'https://example.com/x'), 'unsupported_url');
  });
});
