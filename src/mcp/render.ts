import type { TranscriptWithEpisode } from '../db.js';
import type { ResolvedEpisode, ResolvedShow } from '../resolve/types.js';
import { hms, paginate, render, windowSegments, type TranscriptFormat } from '../transcripts/format.js';
import type { Segment } from '../transcripts/types.js';

/**
 * Tool results are plain "key: value" headers followed by an optional body. Every result ends its
 * header with a `next:` line telling the model what to do next.
 */
export function block(fields: Record<string, string | number | boolean | null | undefined>, body?: string): string {
  const lines = Object.entries(fields)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}: ${typeof v === 'boolean' ? (v ? 'yes' : 'no') : v}`);
  return body !== undefined ? `${lines.join('\n')}\n\n${body}` : lines.join('\n');
}

export const date = (iso: string | null | undefined) => (iso ? iso.slice(0, 10) : undefined);
export const dur = (sec: number | null | undefined) => (sec ? hms(sec) : undefined);

export function describeEpisode(r: ResolvedEpisode) {
  return {
    type: 'episode',
    source: r.source,
    show: r.showTitle,
    episode: r.episodeTitle,
    published: date(r.publishedAt),
    duration: dur(r.durationSeconds),
    feed_url: r.feedUrl,
    episode_guid: r.guid,
    audio_url: r.audioUrl,
    publisher_transcript: r.transcripts.length > 0 ? `yes (${[...new Set(r.transcripts.map((t) => t.type))].join(', ')})` : 'no',
    notes: r.notes.length ? r.notes.join(' ') : undefined,
  };
}

export function describeShow(r: ResolvedShow) {
  return { type: 'show', source: r.source, show: r.showTitle, feed_url: r.feedUrl, notes: r.notes.length ? r.notes.join(' ') : undefined };
}

export interface TranscriptView {
  format: TranscriptFormat;
  startSeconds?: number | null;
  endSeconds?: number | null;
  offset: number;
  maxChars: number;
}

/** Render a transcript's status + metadata, and when complete, the requested page of text. */
export function renderTranscript(
  t: TranscriptWithEpisode,
  segments: Segment[] | null,
  view: TranscriptView,
  extra: Record<string, string | undefined> = {},
): string {
  const meta = {
    status: t.status,
    transcript_id: t.id,
    show: t.show_title,
    episode: t.title,
    published: date(t.published_at),
    duration: dur(t.duration_seconds),
    method: t.method,
    language: t.language,
    ...extra,
  };

  if (t.status === 'failed') {
    return block({
      ...meta,
      error: t.error,
      next: 'Tell the user why it failed. If the cause was temporary, call transcribe again with the same link to retry.',
    });
  }
  if (t.status !== 'complete' || !segments) {
    const progress = t.progress_total > 0 ? `${t.progress_done}/${t.progress_total} chunks transcribed` : t.status === 'queued' ? 'waiting in queue' : 'preparing audio';
    return block({
      ...meta,
      progress,
      next: `Still working. Call get_transcript with id="${t.id}" again in about 15 seconds. Don't call transcribe again.`,
    });
  }

  const hasTs = t.has_timestamps === 1;
  const windowed = view.startSeconds != null || view.endSeconds != null;
  if (windowed && !hasTs) {
    return block({
      ...meta,
      timestamps: false,
      next: `This publisher transcript has no timestamps, so time windows aren't available. Call get_transcript with id="${t.id}" without start_seconds/end_seconds.`,
    });
  }
  const segs = windowed ? windowSegments(segments, view.startSeconds, view.endSeconds) : segments;
  const text = render(segs, view.format, hasTs);
  const page = paginate(text, view.offset, view.maxChars);
  const windowLabel = windowed ? `${hms(view.startSeconds ?? 0)}–${view.endSeconds != null ? hms(view.endSeconds) : 'end'}` : undefined;

  const next =
    page.nextOffset !== null
      ? `Text truncated. To continue, call get_transcript with id="${t.id}", offset=${page.nextOffset}${windowed ? ', the same start_seconds/end_seconds' : ''} and the same format.`
      : segs.length === 0
        ? 'No speech in that time window. Try a wider window.'
        : windowed
          ? 'This is all of the requested window.'
          : 'This is the complete transcript. For key takeaways, follow the key_takeaways prompt guidance (concrete claims with timestamps).';

  return block(
    {
      ...meta,
      timestamps: hasTs,
      format: view.format,
      window: windowLabel,
      chars: `${page.offset}–${page.offset + page.text.length} of ${page.totalChars}`,
      next_offset: page.nextOffset ?? undefined,
      next,
    },
    page.text,
  );
}
