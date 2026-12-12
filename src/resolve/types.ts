export type SourceType = 'apple' | 'spotify' | 'pocketcasts' | 'rss' | 'direct';

/** A `<podcast:transcript>` entry from an RSS feed. */
export interface PublisherTranscriptRef {
  url: string;
  type: string;
  language?: string;
  rel?: string;
}

export interface FeedEpisode {
  guid?: string;
  title?: string;
  audioUrl?: string;
  durationSeconds?: number;
  publishedAt?: string; // ISO 8601
  transcripts: PublisherTranscriptRef[];
}

export interface Feed {
  feedUrl: string;
  title?: string;
  episodes: FeedEpisode[];
}

export interface ResolvedEpisode {
  kind: 'episode';
  source: SourceType;
  pageUrl: string;
  showTitle?: string;
  episodeTitle?: string;
  feedUrl?: string;
  guid?: string;
  audioUrl?: string;
  durationSeconds?: number;
  publishedAt?: string;
  transcripts: PublisherTranscriptRef[];
  /** Human-readable notes about how the link was resolved (e.g. fuzzy-match confidence). */
  notes: string[];
}

export interface ResolvedShow {
  kind: 'show';
  source: SourceType;
  pageUrl: string;
  showTitle?: string;
  feedUrl: string;
  notes: string[];
}

export type Resolved = ResolvedEpisode | ResolvedShow;

export type ResolveErrorCode =
  | 'unsupported_url'
  | 'not_found'
  | 'spotify_exclusive'
  | 'no_feed'
  | 'fetch_failed'
  | 'blocked_url'
  | 'ambiguous';

/** A resolution failure with a reason the model can relay and a suggestion for what to try next. */
export class ResolveError extends Error {
  readonly code: ResolveErrorCode;
  readonly hint: string;
  readonly candidates: string[];

  constructor(code: ResolveErrorCode, message: string, hint: string, candidates: string[] = []) {
    super(message);
    this.code = code;
    this.hint = hint;
    this.candidates = candidates;
    this.name = 'ResolveError';
  }
}
