import { blockedReason } from '../net/guard.ts';
import { describeFetchError, type Http, parsePageMeta } from './http.ts';
import { isAppleUrl, resolveApple } from './apple.ts';
import { isSpotifyUrl, resolveSpotify } from './spotify.ts';
import { isPocketCastsUrl, resolvePocketCasts } from './pocketcasts.ts';
import { fetchFeed, looksLikeFeed, parseFeed } from './rss.ts';
import { ResolveError, type Resolved, type ResolvedEpisode, type ResolvedShow } from './types.ts';

export { ResolveError } from './types.ts';
export type { Resolved, ResolvedEpisode, ResolvedShow } from './types.ts';

const AUDIO_EXT = /\.(mp3|m4a|aac|ogg|oga|opus|wav|flac|mp4|webm)$/i;

/**
 * Cache key for an audio URL: drop the scheme and query, and strip tracking-redirect prefixes
 * (podtrac, pdst.fm, chartable, swap.fm, ...) by keeping the path from the last hostname-like segment.
 * e.g. https://dts.podtrac.com/redirect.mp3/pdst.fm/e/nyt.simplecastaudio.com/abc/ep.mp3?aid=x
 *   -> nyt.simplecastaudio.com/abc/ep.mp3
 */
export function audioCacheKey(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  const segs = u.pathname.split('/').filter(Boolean);
  const isHost = (s: string) => /^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/i.test(s) && !AUDIO_EXT.test(s);
  let start = -1;
  for (let i = 0; i < segs.length - 1; i++) if (isHost(segs[i]!)) start = i;
  const parts = start >= 0 ? segs.slice(start) : [u.hostname, ...segs];
  return parts.join('/').toLowerCase();
}

function isYouTube(u: URL): boolean {
  return /(^|\.)youtube\.com$|(^|\.)youtu\.be$/.test(u.hostname);
}

/** For URLs that aren't a known platform: sniff whether it's audio, an RSS feed, or a page linking to a feed. */
async function resolveGeneric(http: Http, u: URL): Promise<Resolved> {
  let res: Response;
  try {
    res = await http.fetch(u.toString(), {
      headers: { 'user-agent': http.userAgent, accept: 'application/rss+xml, application/xml, audio/*, text/html;q=0.8, */*;q=0.5' },
      redirect: 'follow',
      signal: AbortSignal.timeout(http.timeoutMs ?? 20_000),
    });
  } catch (err) {
    const blocked = blockedReason(err);
    if (blocked) throw new ResolveError('blocked_url', blocked, 'Use a public podcast link.');
    throw new ResolveError('fetch_failed', `Could not fetch ${u.host}: ${describeFetchError(err)}`, 'Check the link is reachable.');
  }
  if (res.status >= 400) {
    await res.body?.cancel();
    throw new ResolveError('fetch_failed', `${u.host} returned HTTP ${res.status}.`, 'Check the link.');
  }
  const type = (res.headers.get('content-type') ?? '').toLowerCase();
  const finalUrl = res.url || u.toString();

  if (type.startsWith('audio/') || type.startsWith('video/') || (type.includes('octet-stream') && AUDIO_EXT.test(new URL(finalUrl).pathname))) {
    await res.body?.cancel();
    const name = decodeURIComponent(new URL(u).pathname.split('/').pop() ?? '').replace(AUDIO_EXT, '') || u.host;
    return {
      kind: 'episode',
      source: 'direct',
      pageUrl: u.toString(),
      episodeTitle: name,
      audioUrl: u.toString(),
      transcripts: [],
      notes: ['Direct audio link: no show metadata or publisher transcript available.'],
    };
  }

  const body = await res.text();
  if (looksLikeFeed(body)) {
    const feed = parseFeed(body, u.toString());
    return { kind: 'show', source: 'rss', pageUrl: u.toString(), showTitle: feed.title, feedUrl: u.toString(), notes: [] };
  }
  if (type.includes('html')) {
    const meta = parsePageMeta(body, finalUrl);
    if (meta.rssLinks[0]) {
      return {
        kind: 'show',
        source: 'rss',
        pageUrl: u.toString(),
        showTitle: meta.meta.get('og:site_name') ?? meta.title,
        feedUrl: meta.rssLinks[0],
        notes: ['Found an RSS feed linked from this web page.'],
      };
    }
  }
  throw new ResolveError(
    'unsupported_url',
    `Don't know how to get audio from ${u.host} (content type "${type || 'unknown'}").`,
    'Share an Apple Podcasts, Spotify or Pocket Casts episode link, an RSS feed URL, or a direct audio file URL.',
  );
}

export async function resolveLink(http: Http, raw: string): Promise<Resolved> {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new ResolveError('unsupported_url', `"${raw}" isn't a valid URL.`, 'Pass a full https:// link.');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new ResolveError('unsupported_url', 'Only http(s) links are supported.', 'Pass a full https:// link.');
  }
  if (isYouTube(u)) {
    throw new ResolveError('unsupported_url', "YouTube links aren't supported by this server.", 'Share a podcast link (Apple, Spotify, Pocket Casts, RSS or direct audio) instead.');
  }
  if (isAppleUrl(u)) return resolveApple(http, u);
  if (isSpotifyUrl(u)) return resolveSpotify(http, u);
  if (isPocketCastsUrl(u)) return resolvePocketCasts(http, u);
  return resolveGeneric(http, u);
}

/** Pick one episode out of a show's feed by GUID (list_episodes → transcribe). */
export async function episodeFromShow(http: Http, show: ResolvedShow, guid: string): Promise<ResolvedEpisode> {
  const feed = await fetchFeed(http, show.feedUrl);
  const ep = feed.episodes.find((e) => e.guid === guid);
  if (!ep) {
    throw new ResolveError(
      'not_found',
      `No episode with GUID "${guid}" in the feed for "${feed.title ?? show.feedUrl}".`,
      `Call list_episodes with ${show.feedUrl} to get current GUIDs.`,
    );
  }
  return {
    kind: 'episode',
    source: show.source,
    pageUrl: show.pageUrl,
    showTitle: feed.title ?? show.showTitle,
    episodeTitle: ep.title,
    feedUrl: show.feedUrl,
    guid: ep.guid,
    audioUrl: ep.audioUrl,
    durationSeconds: ep.durationSeconds,
    publishedAt: ep.publishedAt,
    transcripts: ep.transcripts,
    notes: show.notes,
  };
}

export { fetchFeed, parseFeed } from './rss.ts';
