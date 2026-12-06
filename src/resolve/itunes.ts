import { getJson, type Http } from './http.js';

const BASE = 'https://itunes.apple.com';

export interface ItunesPodcast {
  collectionId: number;
  collectionName: string;
  artistName?: string;
  feedUrl?: string;
  collectionViewUrl?: string;
}

export interface ItunesEpisode {
  trackId: number;
  trackName: string;
  episodeGuid?: string;
  episodeUrl?: string;
  releaseDate?: string;
  trackTimeMillis?: number;
  feedUrl?: string;
  collectionName?: string;
}

interface ItunesResponse {
  resultCount: number;
  results: Record<string, unknown>[];
}

export async function searchPodcasts(http: Http, term: string, limit = 10): Promise<ItunesPodcast[]> {
  const url = `${BASE}/search?media=podcast&entity=podcast&limit=${limit}&term=${encodeURIComponent(term)}`;
  const data = await getJson<ItunesResponse>(http, url);
  return data.results.filter((r) => r.kind === 'podcast' || r.wrapperType === 'track') as unknown as ItunesPodcast[];
}

export async function lookupPodcast(http: Http, id: string | number): Promise<ItunesPodcast | undefined> {
  const data = await getJson<ItunesResponse>(http, `${BASE}/lookup?id=${id}`);
  return data.results.find((r) => r.kind === 'podcast' || r.wrapperType === 'track') as ItunesPodcast | undefined;
}

/** Up to 200 most recent episodes Apple knows about, each with its enclosure URL. */
export async function lookupEpisodes(http: Http, podcastId: string | number, limit = 200): Promise<ItunesEpisode[]> {
  const data = await getJson<ItunesResponse>(http, `${BASE}/lookup?id=${podcastId}&entity=podcastEpisode&limit=${limit}`);
  return data.results.filter((r) => r.wrapperType === 'podcastEpisode') as unknown as ItunesEpisode[];
}
