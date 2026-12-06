import type { Http } from './http.ts';
import { lookupEpisodes, searchPodcasts, type ItunesEpisode, type ItunesPodcast } from './itunes.ts';
import { bestEpisodeMatch, similarity } from './match.ts';
import { fetchFeed } from './rss.ts';
import { ResolveError, type Feed, type FeedEpisode, type ResolvedEpisode, type SourceType } from './types.ts';

export interface ShowCandidate extends ItunesPodcast {
  score: number;
}

/** Search Apple's directory for a show by name; returns candidates with a feed, best first. */
export async function findShows(http: Http, showName: string, publisher?: string): Promise<ShowCandidate[]> {
  const results = await searchPodcasts(http, showName, 15);
  return results
    .filter((p) => p.feedUrl)
    .map((p) => {
      let score = similarity(showName, p.collectionName);
      if (publisher && p.artistName && similarity(publisher, p.artistName) > 0.8) score += 0.05;
      return { ...p, score: Math.min(1, score) };
    })
    .sort((a, b) => b.score - a.score);
}

export interface LocateTarget {
  source: SourceType;
  pageUrl: string;
  showTitle?: string;
  feedUrl?: string;
  itunesId?: string | number;
  guid?: string;
  title?: string;
  publishedAt?: string;
  durationSeconds?: number;
  /** Episode list from iTunes, if already fetched. */
  itunesEpisodes?: ItunesEpisode[];
  notes?: string[];
}

/**
 * Find an episode in a show's RSS feed and/or Apple's episode list (which often includes episodes
 * a restricted feed has dropped). Feed data wins where both exist since only the feed carries
 * publisher transcripts.
 */
export async function locateEpisode(http: Http, t: LocateTarget): Promise<ResolvedEpisode | null> {
  const notes = [...(t.notes ?? [])];
  let feed: Feed | undefined;
  if (t.feedUrl) {
    try {
      feed = await fetchFeed(http, t.feedUrl);
    } catch (err) {
      notes.push(`Could not read the RSS feed (${(err as Error).message}); used Apple's episode data instead.`);
    }
  }

  let feedEp: FeedEpisode | undefined;
  if (feed) {
    if (t.guid) feedEp = feed.episodes.find((e) => e.guid === t.guid);
    if (!feedEp && t.title) {
      const m = bestEpisodeMatch(
        { title: t.title, publishedAt: t.publishedAt },
        feed.episodes.map((e) => ({ item: e, title: e.title, publishedAt: e.publishedAt })),
      );
      if (m) {
        feedEp = m.item;
        if (m.score < 0.98) notes.push(`Matched episode by title (confidence ${Math.round(m.score * 100)}%).`);
      }
    }
  }

  let itEp: ItunesEpisode | undefined;
  if (!feedEp && t.itunesId) {
    let eps = t.itunesEpisodes;
    if (!eps) {
      try {
        eps = await lookupEpisodes(http, t.itunesId);
      } catch {
        eps = [];
      }
    }
    if (t.guid) itEp = eps.find((e) => e.episodeGuid === t.guid);
    if (!itEp && t.title) {
      const m = bestEpisodeMatch(
        { title: t.title, publishedAt: t.publishedAt },
        eps.map((e) => ({ item: e, title: e.trackName, publishedAt: e.releaseDate })),
      );
      if (m) {
        itEp = m.item;
        if (m.score < 0.98) notes.push(`Matched episode by title (confidence ${Math.round(m.score * 100)}%).`);
      }
    }
    if (itEp && feed) notes.push("Episode isn't in the public RSS feed; using Apple's copy of the audio URL.");
  }

  if (!feedEp && !itEp) return null;
  return {
    kind: 'episode',
    source: t.source,
    pageUrl: t.pageUrl,
    showTitle: feed?.title ?? t.showTitle ?? itEp?.collectionName,
    episodeTitle: feedEp?.title ?? itEp?.trackName ?? t.title,
    feedUrl: t.feedUrl,
    guid: feedEp?.guid ?? itEp?.episodeGuid ?? t.guid,
    audioUrl: feedEp?.audioUrl ?? itEp?.episodeUrl,
    durationSeconds:
      feedEp?.durationSeconds ?? (itEp?.trackTimeMillis ? Math.round(itEp.trackTimeMillis / 1000) : undefined) ?? t.durationSeconds,
    publishedAt: feedEp?.publishedAt ?? itEp?.releaseDate ?? t.publishedAt,
    transcripts: feedEp?.transcripts ?? [],
    notes,
  };
}

/**
 * Resolve an episode known only by show name + episode title (Spotify, Pocket Casts):
 * find the show on Apple, then the episode in its feed / episode list.
 */
export async function resolveByTitles(
  http: Http,
  t: {
    source: SourceType;
    pageUrl: string;
    showTitle: string;
    publisher?: string;
    episodeTitle: string;
    publishedAt?: string;
    durationSeconds?: number;
    feedUrl?: string;
  },
  notFound: { showMissing: () => ResolveError; episodeMissing: (show: ShowCandidate | { feedUrl: string }) => ResolveError },
): Promise<ResolvedEpisode> {
  if (t.feedUrl) {
    const r = await locateEpisode(http, { ...t, title: t.episodeTitle });
    if (r) return r;
    throw notFound.episodeMissing({ feedUrl: t.feedUrl });
  }
  const shows = (await findShows(http, t.showTitle, t.publisher)).filter((s) => s.score >= 0.8);
  if (shows.length === 0) throw notFound.showMissing();
  for (const show of shows.slice(0, 3)) {
    const r = await locateEpisode(http, {
      ...t,
      title: t.episodeTitle,
      feedUrl: show.feedUrl,
      itunesId: show.collectionId,
      showTitle: show.collectionName,
      notes: show.score < 0.98 ? [`Matched show "${show.collectionName}" by name (confidence ${Math.round(show.score * 100)}%).`] : [],
    });
    if (r) return r;
  }
  throw notFound.episodeMissing(shows[0]!);
}
