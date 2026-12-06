import { getText, parsePageMeta, type Http } from './http.js';
import { lookupEpisodes, lookupPodcast } from './itunes.js';
import { locateEpisode } from './common.js';
import { ResolveError, type Resolved } from './types.js';

export function isAppleUrl(u: URL): boolean {
  return /(^|\.)podcasts\.apple\.com$|(^|\.)itunes\.apple\.com$/.test(u.hostname);
}

export async function resolveApple(http: Http, u: URL): Promise<Resolved> {
  const showId = /\/id(\d+)/.exec(u.pathname)?.[1];
  const episodeId = u.searchParams.get('i');
  if (!showId) {
    throw new ResolveError('unsupported_url', "That Apple Podcasts link doesn't contain a show id.", 'Share a link to a specific show or episode.');
  }
  const show = await lookupPodcast(http, showId);
  if (!show) throw new ResolveError('not_found', `Apple has no podcast with id ${showId}.`, 'Check the link.');
  if (!show.feedUrl) {
    throw new ResolveError(
      'no_feed',
      `"${show.collectionName}" has no public RSS feed (it may be an Apple Podcasts subscription-only show).`,
      'Only shows with a public feed can be transcribed.',
    );
  }
  if (!episodeId) {
    return { kind: 'show', source: 'apple', pageUrl: u.toString(), showTitle: show.collectionName, feedUrl: show.feedUrl, notes: [] };
  }

  const episodes = await lookupEpisodes(http, showId).catch(() => []);
  const itEp = episodes.find((e) => String(e.trackId) === episodeId);
  let title = itEp?.trackName;
  const notes: string[] = [];
  if (!itEp) {
    // Older than the 200 episodes the Lookup API returns: get the title from the episode page.
    const page = await getText(http, u.toString(), { accept: 'text/html' }).catch(() => undefined);
    if (page?.status === 200) title = parsePageMeta(page.text, page.url).meta.get('og:title');
  }

  const r = await locateEpisode(http, {
    source: 'apple',
    pageUrl: u.toString(),
    showTitle: show.collectionName,
    feedUrl: show.feedUrl,
    itunesId: showId,
    guid: itEp?.episodeGuid,
    title,
    publishedAt: itEp?.releaseDate,
    itunesEpisodes: episodes,
    notes,
  });
  if (!r) {
    throw new ResolveError(
      'not_found',
      `Couldn't find ${title ? `"${title}"` : 'that episode'} in the feed for "${show.collectionName}".`,
      `Call list_episodes with ${show.feedUrl} to see which episodes are available.`,
    );
  }
  return r;
}
