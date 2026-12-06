import { getText, parsePageMeta, type Http } from './http.ts';
import { findShows, resolveByTitles } from './common.ts';
import { ResolveError, type Resolved } from './types.ts';

export function isSpotifyUrl(u: URL): boolean {
  return u.hostname === 'open.spotify.com' || u.hostname === 'spotify.link' || u.hostname === 'spotify.app.link';
}

/** Spotify page titles look like "<title> | Listen to the Podcast on Spotify"; og:description like "Show · Episode". */
export function parseSpotifyMeta(html: string, url: string) {
  const { meta, title } = parsePageMeta(html, url);
  const ogTitle = meta.get('og:title') ?? title?.replace(/\s*\|.*$/, '');
  const ogDesc = meta.get('og:description') ?? '';
  const parts = ogDesc.split(' · ').map((s) => s.trim());
  let showTitle: string | undefined;
  let publisher: string | undefined;
  if (parts[1] === 'Episode') showTitle = parts[0];
  else if (parts[0] === 'Podcast') publisher = parts[1];
  showTitle ??= /episode from (.+?) on Spotify/.exec(meta.get('description') ?? '')?.[1];
  const duration = Number(meta.get('music:duration'));
  return {
    title: ogTitle,
    showTitle,
    publisher,
    publishedAt: meta.get('music:release_date'),
    durationSeconds: Number.isFinite(duration) && duration > 0 ? duration : undefined,
  };
}

export async function resolveSpotify(http: Http, input: URL): Promise<Resolved> {
  const page = await getText(http, input.toString(), { accept: 'text/html' });
  const u = new URL(page.url);
  const kind = /\/(episode|show)\/[A-Za-z0-9]+/.exec(u.pathname)?.[1];
  if (!kind) {
    throw new ResolveError('unsupported_url', 'Only Spotify episode and show links are supported.', 'Share a podcast episode link from Spotify.');
  }
  if (page.status !== 200) {
    throw new ResolveError('fetch_failed', `Spotify returned HTTP ${page.status} for that link.`, 'Check the link, or share the episode from Apple Podcasts instead.');
  }
  const m = parseSpotifyMeta(page.text, page.url);
  if (!m.title) {
    throw new ResolveError('fetch_failed', "Couldn't read the episode details from Spotify's page.", 'Try an Apple Podcasts link or the RSS feed instead.');
  }

  const exclusive = (show: string) =>
    new ResolveError(
      'spotify_exclusive',
      `"${show}" isn't in Apple's public podcast directory, so it is probably a Spotify exclusive with no public RSS feed.`,
      "Spotify-exclusive audio can't be downloaded. If the show is on another platform, share that link instead.",
    );

  if (kind === 'show') {
    const shows = await findShows(http, m.title, m.publisher);
    const best = shows[0];
    if (!best || best.score < 0.85) throw exclusive(m.title);
    return {
      kind: 'show',
      source: 'spotify',
      pageUrl: u.toString(),
      showTitle: best.collectionName,
      feedUrl: best.feedUrl!,
      notes: best.score < 0.98 ? [`Matched show by name (confidence ${Math.round(best.score * 100)}%).`] : [],
    };
  }

  if (!m.showTitle) {
    throw new ResolveError('fetch_failed', "Couldn't tell which show this Spotify episode belongs to.", 'Try an Apple Podcasts link instead.');
  }
  const showTitle = m.showTitle;
  return resolveByTitles(
    http,
    {
      source: 'spotify',
      pageUrl: u.toString(),
      showTitle,
      episodeTitle: m.title,
      publishedAt: m.publishedAt,
      durationSeconds: m.durationSeconds,
    },
    {
      showMissing: () => exclusive(showTitle),
      episodeMissing: (show) =>
        new ResolveError(
          'not_found',
          `Found the public feed for "${showTitle}", but "${m.title}"${m.publishedAt ? ` (${m.publishedAt.slice(0, 10)})` : ''} isn't in it. It may be Spotify-exclusive, or too old to still be in the public feed.`,
          `Call list_episodes with ${show.feedUrl} to see which episodes are available.`,
        ),
    },
  );
}
