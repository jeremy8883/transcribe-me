import { rm } from 'node:fs/promises';
import type { Config } from './config.ts';
import type { EpisodeRow, Store, TranscriptRow } from './db.ts';
import type { JobQueue } from './jobs.ts';
import { audioDir } from './pipeline.ts';
import type { Http } from './resolve/http.ts';
import { audioCacheKey, episodeFromShow, resolveLink } from './resolve/index.ts';
import { ResolveError, type ResolvedEpisode } from './resolve/types.ts';

/** A request refused by a guardrail (length, budget). Message explains why; hint says what to do. */
export class GuardrailError extends Error {
  readonly hint: string;
  constructor(message: string, hint: string) {
    super(message);
    this.hint = hint;
    this.name = 'GuardrailError';
  }
}

export interface StartResult {
  transcript: TranscriptRow;
  episode: EpisodeRow;
  /** True if an existing transcript (complete or in progress) was reused. */
  reused: boolean;
  notes: string[];
}

export class TranscriptionService {
  private readonly deps: { config: Config; store: Store; http: Http; jobs: JobQueue; sttEnabled: boolean };
  constructor(deps: { config: Config; store: Store; http: Http; jobs: JobQueue; sttEnabled: boolean }) {
    this.deps = deps;
  }

  /** Resolve a link to a single episode (a show link needs a GUID). */
  async resolveEpisode(url: string, episodeGuid?: string | null): Promise<ResolvedEpisode> {
    const r = await resolveLink(this.deps.http, url);
    if (r.kind === 'episode') return r;
    if (episodeGuid) return episodeFromShow(this.deps.http, r, episodeGuid);
    throw new ResolveError(
      'ambiguous',
      `That link is the show "${r.showTitle ?? r.feedUrl}", not a single episode.`,
      `Call list_episodes with ${r.feedUrl}, then call transcribe with that feed URL and the episode_guid you want.`,
    );
  }

  async start(url: string, opts: { language?: string | null; episodeGuid?: string | null } = {}): Promise<StartResult> {
    const { store, config, jobs } = this.deps;
    const language = opts.language?.trim().toLowerCase() || null;
    const r = await this.resolveEpisode(url, opts.episodeGuid);
    if (!r.audioUrl && r.transcripts.length === 0) {
      throw new ResolveError('not_found', 'Found the episode but it has no audio file or transcript.', 'Try a different link for the same episode.');
    }

    const audioKey = r.audioUrl ? audioCacheKey(r.audioUrl) : null;
    const fields = {
      source: r.source,
      guid: r.guid,
      showTitle: r.showTitle,
      title: r.episodeTitle,
      audioUrl: r.audioUrl,
      audioKey,
      feedUrl: r.feedUrl,
      pageUrl: r.pageUrl,
      durationSeconds: r.durationSeconds,
      publishedAt: r.publishedAt,
      publisherTranscripts: r.transcripts,
    };
    let episode = store.findEpisode({ feedUrl: r.feedUrl, guid: r.guid, audioKey });
    if (episode) {
      store.updateEpisode(episode.id, fields);
      episode = store.getEpisode(episode.id)!;
    } else {
      episode = store.insertEpisode(fields);
    }

    // Cache: reuse a finished or in-flight transcript unless a different language was asked for.
    const existing = store.bestTranscriptForEpisode(episode.id);
    const languageClash = existing && language && existing.requested_language && existing.requested_language !== language;
    if (existing && existing.status !== 'failed' && !languageClash) {
      if (existing.status !== 'complete' && !jobs.isActive(existing.id)) jobs.enqueue(existing.id);
      return { transcript: existing, episode, reused: true, notes: r.notes };
    }

    // Guardrails we can check before any work (the pipeline re-checks with the real duration).
    const needsStt = r.transcripts.length === 0;
    if (needsStt) {
      if (!this.deps.sttEnabled) {
        throw new GuardrailError(
          "This episode has no publisher transcript and speech-to-text isn't configured on the server.",
          'Set STT_API_KEY in the server config to enable transcription.',
        );
      }
      const max = config.MAX_EPISODE_MINUTES;
      if (r.durationSeconds && r.durationSeconds > max * 60) {
        throw new GuardrailError(
          `This episode is ${Math.round(r.durationSeconds / 60)} minutes long, over the ${max}-minute limit.`,
          'Raise MAX_EPISODE_MINUTES in the server config to allow longer episodes.',
        );
      }
      const remaining = config.MAX_STT_MINUTES_PER_DAY - store.sttMinutesToday();
      if (r.durationSeconds && r.durationSeconds / 60 > remaining) {
        throw new GuardrailError(
          `Not enough speech-to-text budget left today: ${Math.max(0, Math.floor(remaining))} minutes remaining, episode needs ${Math.ceil(r.durationSeconds / 60)}.`,
          'The budget resets at midnight UTC; try again then, or raise MAX_STT_MINUTES_PER_DAY.',
        );
      }
    }

    let transcript: TranscriptRow;
    if (existing?.status === 'failed' && !languageClash) {
      store.markQueued(existing.id, { resetUsage: true, requestedLanguage: language });
      transcript = store.getTranscript(existing.id)!;
    } else {
      transcript = store.createTranscript(episode.id, language);
    }
    jobs.enqueue(transcript.id);
    return { transcript, episode, reused: false, notes: r.notes };
  }

  async delete(id: string): Promise<boolean> {
    this.deps.jobs.cancel(id);
    const ok = this.deps.store.deleteTranscript(id);
    await rm(audioDir(this.deps.config, id), { recursive: true, force: true });
    return ok;
  }

  /** Re-queue jobs that were queued or mid-flight when the process last stopped. */
  recover(): number {
    const ids = this.deps.store.unfinishedTranscriptIds();
    for (const id of ids) {
      this.deps.store.markQueued(id);
      this.deps.jobs.enqueue(id);
    }
    return ids.length;
  }
}
