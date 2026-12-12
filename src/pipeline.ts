import { mkdir, readdir, rm } from 'node:fs/promises';
import { extname, join } from 'node:path';
import type { Config } from './config.ts';
import type { EpisodeRow, Store } from './db.ts';
import { log } from './log.ts';
import { blockedReason } from './net/guard.ts';
import { DownloadError, downloadToFile } from './audio/download.ts';
import { FfmpegError, cut, encodeForStt, extensionFor, probeDuration } from './audio/ffmpeg.ts';
import { getText, type Http } from './resolve/http.ts';
import { ResolveError, type PublisherTranscriptRef } from './resolve/types.ts';
import { SttError, type SttClient } from './stt/client.ts';
import { kindOf, parsePublisherTranscript, rankTranscriptRefs } from './transcripts/publisher.ts';
import { planChunks, stitchChunks, type ChunkResult } from './transcripts/stitch.ts';
import type { Semaphore } from './jobs.ts';

export interface PipelineDeps {
  config: Config;
  store: Store;
  http: Http;
  stt: SttClient | null;
  sttSlots: Semaphore;
}

/** A failure whose message is safe and useful to show the user (stored on the transcript). */
export class JobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JobError';
  }
}

const nextUtcMidnight = () => {
  const d = new Date();
  d.setUTCHours(24, 0, 0, 0);
  return d.toISOString().replace('.000Z', 'Z');
};

export function friendlyError(err: unknown): string {
  const blocked = blockedReason(err);
  if (blocked) return blocked;
  if (err instanceof JobError || err instanceof DownloadError || err instanceof SttError) return err.message;
  if (err instanceof ResolveError) return `${err.message} ${err.hint}`;
  if (err instanceof FfmpegError) return `Audio processing failed: ${err.message}. The file may be corrupt or not audio.`;
  return `Unexpected error: ${(err as Error)?.message ?? String(err)}`;
}

export function audioDir(config: Config, transcriptId: string): string {
  return join(config.DATA_DIR, 'audio', transcriptId);
}

/** Run one transcript job to completion, recording the result or a clear error in the store. */
export async function runTranscriptJob(deps: PipelineDeps, id: string, signal: AbortSignal): Promise<void> {
  const { store } = deps;
  const t = store.getTranscript(id);
  if (!t) return; // deleted while queued
  const ep = store.getEpisode(t.episode_id);
  if (!ep) return;
  store.markProcessing(id);
  const started = Date.now();

  try {
    const publisherErrors: string[] = [];
    const fromPublisher = await tryPublisherTranscript(deps, ep, t.requested_language, signal, publisherErrors);
    if (fromPublisher) {
      store.completeTranscript(id, { method: 'publisher', ...fromPublisher });
      log.info({ method: 'publisher', segments: fromPublisher.segments.length, ms: Date.now() - started }, 'transcript complete');
      return;
    }
    if (!deps.stt && publisherErrors.length > 0) {
      throw new JobError(
        `The publisher's transcript couldn't be used (${publisherErrors.join('; ')}) and speech-to-text isn't configured. ` +
          'Try transcribe again later in case the problem was temporary.',
      );
    }
    const result = await transcribeWithStt(deps, id, ep, t.requested_language, t.stt_minutes > 0, signal);
    if (!store.getTranscript(id)) return; // deleted mid-run
    store.completeTranscript(id, { method: 'stt', hasTimestamps: true, ...result });
    log.info({ method: 'stt', segments: result.segments.length, ms: Date.now() - started }, 'transcript complete');
  } catch (err) {
    if (signal.aborted) {
      // Deleted or shutting down. If it still exists it stays 'processing' and is re-queued on restart.
      log.info({ reason: String(signal.reason) }, 'job aborted');
      return;
    }
    const message = friendlyError(err);
    log.warn({ err: (err as Error).message }, 'transcript failed');
    store.markFailed(id, message);
  } finally {
    if (!deps.config.KEEP_AUDIO || !store.getTranscript(id)) {
      await rm(audioDir(deps.config, id), { recursive: true, force: true });
    }
  }
}

async function tryPublisherTranscript(
  deps: PipelineDeps,
  ep: EpisodeRow,
  language: string | null,
  signal: AbortSignal,
  errors: string[],
): Promise<{ segments: { start: number; end: number; text: string }[]; hasTimestamps: boolean; language: string | null } | null> {
  const refs = rankTranscriptRefs(JSON.parse(ep.publisher_transcripts) as PublisherTranscriptRef[], language);
  for (const ref of refs) {
    signal.throwIfAborted();
    try {
      const r = await getText(deps.http, ref.url);
      if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
      const parsed = parsePublisherTranscript(r.text, kindOf(ref)!);
      if (parsed.segments.length > 0) return { ...parsed, language: ref.language ?? null };
      errors.push(`${ref.type || 'transcript'} file was empty`);
    } catch (err) {
      errors.push(`${ref.type || 'transcript'}: ${(err as Error).message}`);
      log.warn({ type: ref.type, err: (err as Error).message }, 'publisher transcript unusable, trying next option');
    }
  }
  return null;
}

async function transcribeWithStt(
  deps: PipelineDeps,
  id: string,
  ep: EpisodeRow,
  language: string | null,
  alreadyReserved: boolean,
  signal: AbortSignal,
) {
  const { config, store, stt } = deps;
  if (!stt) {
    throw new JobError("This episode has no publisher transcript and speech-to-text isn't configured (STT_API_KEY is empty).");
  }
  if (!ep.audio_url) throw new JobError('No audio URL is known for this episode, so it cannot be transcribed.');
  const maxSeconds = config.MAX_EPISODE_MINUTES * 60;
  if (ep.duration_seconds && ep.duration_seconds > maxSeconds) throw tooLong(ep.duration_seconds, config);

  const dir = audioDir(config, id);
  await mkdir(dir, { recursive: true });
  const ext = extname(new URL(ep.audio_url).pathname).slice(0, 6) || '.audio';
  const source = join(dir, `source${ext}`);
  await downloadToFile(ep.audio_url, source, {
    fetch: deps.http.fetch,
    userAgent: config.USER_AGENT,
    maxBytes: config.MAX_DOWNLOAD_MB * 1024 * 1024,
    signal,
  });

  const duration = await probeDuration(source, signal);
  store.setEpisodeDuration(ep.id, duration);
  if (duration > maxSeconds) throw tooLong(duration, config);

  const minutes = Math.round((duration / 60) * 100) / 100;
  if (!alreadyReserved) {
    if (!store.tryReserveSttMinutes(minutes, config.MAX_STT_MINUTES_PER_DAY)) {
      const used = Math.round(store.sttMinutesToday());
      throw new JobError(
        `Daily speech-to-text budget reached: ${used} of ${config.MAX_STT_MINUTES_PER_DAY} minutes used today and this episode needs ${Math.ceil(minutes)}. ` +
          `The budget resets at ${nextUtcMidnight()}; call transcribe again after that (or raise MAX_STT_MINUTES_PER_DAY).`,
      );
    }
    store.addSttMinutes(id, minutes);
  }

  const encoded = join(dir, `encoded.${extensionFor(config.STT_AUDIO_FORMAT)}`);
  await encodeForStt(source, encoded, config.STT_AUDIO_FORMAT, signal);
  if (!config.KEEP_AUDIO) await rm(source, { force: true });

  const plan = planChunks(duration, config.CHUNK_SECONDS, config.CHUNK_OVERLAP_SECONDS);
  store.setProgress(id, 0, plan.length);
  const chunkFiles: string[] = [];
  for (const c of plan) {
    const file = join(dir, `chunk-${String(c.index).padStart(3, '0')}.${extensionFor(config.STT_AUDIO_FORMAT)}`);
    await cut(encoded, file, c.offset, c.duration, { signal });
    chunkFiles.push(file);
  }

  let done = 0;
  let detectedLanguage: string | undefined;
  // If one chunk fails for good, stop the others rather than paying for audio we'll throw away.
  const chunksAbort = new AbortController();
  const chunkSignal = AbortSignal.any([signal, chunksAbort.signal]);
  const results: ChunkResult[] = await Promise.all(
    plan.map((c, i) =>
      deps.sttSlots
        .use(async () => {
          chunkSignal.throwIfAborted();
          const r = await stt.transcribe(chunkFiles[i]!, { language, signal: chunkSignal });
          detectedLanguage ??= r.language;
          store.setProgress(id, ++done, plan.length);
          await rm(chunkFiles[i]!, { force: true });
          return { offset: c.offset, segments: r.segments };
        })
        .catch((err: unknown) => {
          chunksAbort.abort(err);
          throw err;
        }),
    ),
  );

  // Tidy intermediate files; with KEEP_AUDIO only the original download remains.
  for (const f of await readdir(dir).catch(() => [])) if (!f.startsWith('source')) await rm(join(dir, f), { force: true });

  const segments = stitchChunks(results, config.CHUNK_OVERLAP_SECONDS);
  if (segments.length === 0) throw new JobError('Speech-to-text returned no text; the audio may be silent or music only.');
  return { segments, language: language ?? detectedLanguage ?? null };
}

function tooLong(seconds: number, config: Config): JobError {
  return new JobError(
    `Episode is ${Math.round(seconds / 60)} minutes long, over the ${config.MAX_EPISODE_MINUTES}-minute limit (MAX_EPISODE_MINUTES). ` +
      'Raise the limit in the server config to transcribe it.',
  );
}
