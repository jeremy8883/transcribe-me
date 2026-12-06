import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { Config } from '../config.js';
import type { Store } from '../db.js';
import type { JobQueue } from '../jobs.js';
import { log } from '../log.js';
import { findShows } from '../resolve/common.js';
import type { Http } from '../resolve/http.js';
import { fetchFeed, resolveLink } from '../resolve/index.js';
import { ResolveError } from '../resolve/types.js';
import { GuardrailError, type TranscriptionService } from '../service.js';
import { block, date, describeEpisode, describeShow, dur, renderTranscript } from './render.js';
import { hms } from '../transcripts/format.js';
import { KEY_TAKEAWAYS_PROMPT } from './prompts.js';

export interface McpDeps {
  config: Config;
  store: Store;
  http: Http;
  jobs: JobQueue;
  service: TranscriptionService;
}

const text = (t: string): CallToolResult => ({ content: [{ type: 'text', text: t }] });

/** Turn any thrown error into a tool error that explains the reason and what to try instead. */
function toolError(err: unknown): CallToolResult {
  let body: string;
  if (err instanceof ResolveError) {
    body = block({ error: err.message, code: err.code, next: err.hint });
  } else if (err instanceof GuardrailError) {
    body = block({ error: err.message, code: 'limit_exceeded', next: `${err.hint} Tell the user politely; don't retry automatically.` });
  } else {
    log.error({ err }, 'tool failed');
    body = block({ error: `Unexpected server error: ${(err as Error)?.message ?? String(err)}`, next: 'Try again; if it keeps failing, tell the user.' });
  }
  return { isError: true, content: [{ type: 'text', text: body }] };
}

function wrap<A>(fn: (args: A) => Promise<CallToolResult>) {
  return async (args: A): Promise<CallToolResult> => {
    try {
      return await fn(args);
    } catch (err) {
      return toolError(err);
    }
  };
}

const formatSchema = z.enum(['segments', 'plain', 'srt', 'vtt']);

export function createMcpServer(deps: McpDeps): McpServer {
  const { store, http, jobs, service } = deps;
  const server = new McpServer(
    { name: 'transcribe-me', version: '1.0.0' },
    {
      instructions:
        'Podcast transcription server. It finds, fetches, transcribes and stores transcripts; it does not summarise. ' +
        'Typical flow: transcribe(url) → if status is processing, poll get_transcript(id) → read the text and do the analysis yourself. ' +
        'Use search_transcripts to find past discussions across all stored transcripts.',
    },
  );

  server.registerTool(
    'resolve_link',
    {
      title: 'Resolve podcast link',
      description:
        'Identify a podcast link without transcribing it. Accepts Apple Podcasts, Spotify, Pocket Casts (pca.st), RSS feed or direct audio URLs. ' +
        'Returns show, episode, feed URL, GUID, audio URL, duration, date and whether a publisher transcript exists. ' +
        'Not needed before transcribe, which resolves links itself.',
      inputSchema: {
        url: z.string().describe('Podcast episode/show link, RSS feed URL or direct audio URL'),
        episode_guid: z.string().optional().describe('With a feed/show URL: pick this episode (from list_episodes)'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    wrap(async ({ url, episode_guid }) => {
      const r = episode_guid ? await service.resolveEpisode(url, episode_guid) : await resolveLink(http, url);
      if (r.kind === 'show') {
        return text(block({ ...describeShow(r), next: `This is a show, not an episode. Call list_episodes with "${r.feedUrl}" to pick an episode.` }));
      }
      return text(block({ ...describeEpisode(r), next: 'Call transcribe with the same url (and episode_guid if you used one) to get the transcript.' }));
    }),
  );

  server.registerTool(
    'list_episodes',
    {
      title: 'List podcast episodes',
      description:
        "List a show's recent episodes (title, date, duration, GUID, audio URL). Pass an RSS feed URL, a show link, or a show name to search for. " +
        'If a name matches several shows, returns candidates to choose from.',
      inputSchema: {
        feed_url_or_show_name: z.string().describe('RSS feed URL, Apple/Spotify/Pocket Casts show link, or show name'),
        limit: z.number().int().min(1).max(100).default(10),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    wrap(async ({ feed_url_or_show_name: q, limit }) => {
      let feedUrl: string;
      if (/^https?:\/\//i.test(q.trim())) {
        const r = await resolveLink(http, q);
        if (!r.feedUrl) {
          throw new ResolveError('no_feed', 'That link has no RSS feed to list episodes from.', 'Call transcribe with it directly instead.');
        }
        feedUrl = r.feedUrl;
      } else {
        const shows = await findShows(http, q);
        const [best, second] = shows;
        if (!best) throw new ResolveError('not_found', `No podcasts found matching "${q}".`, 'Check the spelling or pass the RSS feed URL.');
        const clear = best.score === 1 ? !second || second.score < 1 : best.score >= 0.9 && (!second || best.score - second.score >= 0.1);
        if (!clear) {
          const list = shows
            .slice(0, 6)
            .map((s, i) => `${i + 1}. ${s.collectionName}${s.artistName ? ` — ${s.artistName}` : ''}\n   feed_url: ${s.feedUrl}`)
            .join('\n');
          return text(
            block(
              { status: 'ambiguous', query: q, next: 'Ask the user which show they mean (or pick the obvious one), then call list_episodes with its feed_url.' },
              list,
            ),
          );
        }
        feedUrl = best.feedUrl!;
      }
      const feed = await fetchFeed(http, feedUrl);
      const eps = [...feed.episodes]
        .sort((a, b) => (b.publishedAt ?? '').localeCompare(a.publishedAt ?? ''))
        .slice(0, limit);
      const list = eps
        .map(
          (e, i) =>
            `${i + 1}. [${date(e.publishedAt) ?? 'no date'}] ${e.title ?? '(untitled)'}${e.durationSeconds ? ` (${hms(e.durationSeconds)})` : ''}` +
            `\n   episode_guid: ${e.guid ?? '(none)'}${e.transcripts.length ? '\n   publisher_transcript: yes' : ''}${e.audioUrl ? `\n   audio_url: ${e.audioUrl}` : ''}`,
        )
        .join('\n');
      return text(
        block(
          {
            show: feed.title,
            feed_url: feedUrl,
            episodes_in_feed: feed.episodes.length,
            shown: eps.length,
            next: `To transcribe one, call transcribe with url="${feedUrl}" and its episode_guid.`,
          },
          list || '(the feed has no episodes)',
        ),
      );
    }),
  );

  server.registerTool(
    'transcribe',
    {
      title: 'Transcribe episode',
      description:
        'Get a full timestamped transcript for a podcast episode link (Apple, Spotify, Pocket Casts, RSS + episode_guid, or direct audio). ' +
        'Uses the cache, then the publisher transcript, then speech-to-text. Waits up to wait_seconds and returns the transcript inline if done; ' +
        'otherwise returns status "processing" and a transcript id to poll with get_transcript.',
      inputSchema: {
        url: z.string().describe('Episode link, direct audio URL, or RSS feed URL together with episode_guid'),
        episode_guid: z.string().optional().describe('Required when url is a feed or show link'),
        language: z.string().optional().describe('ISO-639-1 code (e.g. "en") if known; otherwise auto-detected'),
        wait_seconds: z.number().min(0).max(50).default(45).describe('How long to wait for completion before returning (max 50)'),
      },
      annotations: { readOnlyHint: false, openWorldHint: true, idempotentHint: true },
    },
    wrap(async ({ url, episode_guid, language, wait_seconds }) => {
      const started = await service.start(url, { language, episodeGuid: episode_guid });
      const id = started.transcript.id;
      await jobs.waitFor(id, Math.min(50, Math.max(0, wait_seconds)) * 1000);
      const t = store.getTranscriptWithEpisode(id)!;
      const segments = t.status === 'complete' ? store.getSegments(id) : null;
      return text(
        renderTranscript(t, segments, { format: 'segments', offset: 0, maxChars: 60_000 }, {
          cached: started.reused && t.status === 'complete' ? 'yes' : undefined,
          notes: started.notes.length ? started.notes.join(' ') : undefined,
        }),
      );
    }),
  );

  server.registerTool(
    'get_transcript',
    {
      title: 'Get transcript',
      description:
        'Fetch a transcript by id: status/progress while processing, text when complete. ' +
        'Use start_seconds/end_seconds for a time window (e.g. "what did they say around 23 minutes?"). Long text is paginated: pass next_offset as offset.',
      inputSchema: {
        id: z.string().describe('Transcript id (tr_...)'),
        format: formatSchema.default('segments').describe('segments = "[hh:mm:ss] text" lines; plain; srt; vtt'),
        start_seconds: z.number().min(0).optional(),
        end_seconds: z.number().min(0).optional(),
        offset: z.number().int().min(0).default(0),
        max_chars: z.number().int().min(1000).max(200_000).default(60_000),
      },
      annotations: { readOnlyHint: true },
    },
    wrap(async ({ id, format, start_seconds, end_seconds, offset, max_chars }) => {
      const t = store.getTranscriptWithEpisode(id.trim());
      if (!t) {
        throw new ResolveError('not_found', `No transcript with id "${id}".`, 'Call list_transcripts to see stored transcripts, or transcribe to create one.');
      }
      if (start_seconds != null && end_seconds != null && end_seconds < start_seconds) {
        throw new ResolveError('not_found', 'end_seconds is before start_seconds.', 'Swap them or widen the window.');
      }
      const segments = t.status === 'complete' ? store.getSegments(t.id) : null;
      return text(renderTranscript(t, segments, { format, startSeconds: start_seconds, endSeconds: end_seconds, offset, maxChars: max_chars }));
    }),
  );

  server.registerTool(
    'search_transcripts',
    {
      title: 'Search transcripts',
      description:
        'Full-text search across the spoken text of all stored transcripts (not just titles). Returns episode, transcript id, timestamp and snippet for each match.',
      inputSchema: {
        query: z.string().min(1).describe('Words to find; all must appear in the same segment. Stemmed, case-insensitive.'),
        limit: z.number().int().min(1).max(50).default(10),
      },
      annotations: { readOnlyHint: true },
    },
    wrap(async ({ query, limit }) => {
      const hits = store.search(query, limit);
      if (hits.length === 0) {
        return text(block({ matches: 0, next: 'No matches. Try fewer or different words; only completed transcripts are searchable.' }));
      }
      const list = hits
        .map((h, i) => `${i + 1}. ${h.show_title ?? ''}${h.show_title ? ' — ' : ''}${h.title ?? '(untitled)'}\n   transcript_id: ${h.transcript_id} at ${hms(h.start)}\n   «…» ${h.snippet}`)
        .join('\n');
      return text(
        block(
          { matches: hits.length, next: 'For context around a match, call get_transcript with that id, start_seconds a little before the timestamp and end_seconds a minute or two after.' },
          list,
        ),
      );
    }),
  );

  server.registerTool(
    'list_transcripts',
    {
      title: 'List transcripts',
      description: 'List stored transcripts, newest first (metadata only, no text). Optionally filter by status.',
      inputSchema: {
        limit: z.number().int().min(1).max(200).default(20),
        status: z.enum(['queued', 'processing', 'complete', 'failed']).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    wrap(async ({ limit, status }) => {
      const rows = store.listTranscripts(limit, status);
      const list = rows
        .map(
          (t, i) =>
            `${i + 1}. ${t.id} [${t.status}${t.method ? `, ${t.method}` : ''}] ${t.show_title ?? ''}${t.show_title ? ' — ' : ''}${t.title ?? '(untitled)'}` +
            `${t.duration_seconds ? ` (${dur(t.duration_seconds)})` : ''} created ${date(t.created_at)}${t.error ? `\n   error: ${t.error}` : ''}`,
        )
        .join('\n');
      return text(block({ count: rows.length, next: rows.length ? 'Call get_transcript with an id to read one.' : 'Nothing stored yet. Call transcribe with an episode link.' }, list || undefined));
    }),
  );

  server.registerTool(
    'delete_transcript',
    {
      title: 'Delete transcript',
      description: 'Permanently delete a transcript and any cached audio. Always confirm with the user before calling this.',
      inputSchema: { id: z.string().describe('Transcript id (tr_...)') },
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    wrap(async ({ id }) => {
      const t = store.getTranscriptWithEpisode(id.trim());
      const ok = await service.delete(id.trim());
      if (!ok) {
        throw new ResolveError('not_found', `No transcript with id "${id}".`, 'Call list_transcripts to see stored transcripts.');
      }
      return text(block({ deleted: id, episode: t?.title, next: 'Done. The transcript and any cached audio are gone.' }));
    }),
  );

  server.registerPrompt(
    'key_takeaways',
    {
      title: 'Key takeaways',
      description: 'Extract concrete claims, advice and insights (with timestamps) from a transcript.',
      argsSchema: { transcript_id: z.string().optional().describe('Transcript id; omit to use the one in the conversation') },
    },
    ({ transcript_id }) => ({
      messages: [{ role: 'user', content: { type: 'text', text: KEY_TAKEAWAYS_PROMPT(transcript_id) } }],
    }),
  );

  return server;
}
