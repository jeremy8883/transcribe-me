import { XMLParser } from 'fast-xml-parser';
import { getText, type Http } from './http.ts';
import { ResolveError, type Feed, type FeedEpisode, type PublisherTranscriptRef } from './types.ts';

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  parseTagValue: false,
  trimValues: true,
  processEntities: true,
  htmlEntities: true,
  isArray: (name) => ['item', 'entry', 'podcast:transcript', 'enclosure', 'link'].includes(name),
});

type Node = Record<string, unknown>;

function text(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'string' || typeof v === 'number') return String(v).trim() || undefined;
  if (Array.isArray(v)) return text(v[0]);
  if (typeof v === 'object') return text((v as Node)['#text']);
  return undefined;
}

/** itunes:duration may be "3600", "60:00" or "1:00:00". */
export function parseDuration(v: string | undefined): number | undefined {
  if (!v) return undefined;
  const parts = v.trim().split(':').map(Number);
  if (parts.some((n) => Number.isNaN(n))) return undefined;
  const secs = parts.reduce((acc, n) => acc * 60 + n, 0);
  return secs > 0 ? secs : undefined;
}

function toIso(date: string | undefined): string | undefined {
  if (!date) return undefined;
  const t = Date.parse(date);
  return Number.isNaN(t) ? undefined : new Date(t).toISOString();
}

export function looksLikeFeed(body: string): boolean {
  const head = body.slice(0, 2000).trimStart();
  return /^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*<(rss|feed|rdf:RDF)\b/i.test(head);
}

export function parseFeed(xml: string, feedUrl: string): Feed {
  let doc: Node;
  try {
    doc = parser.parse(xml) as Node;
  } catch (err) {
    throw new ResolveError('fetch_failed', `The feed at ${feedUrl} is not valid XML: ${(err as Error).message}`, 'Check the feed URL.');
  }
  const channel = ((doc.rss as Node | undefined)?.channel ?? doc.feed) as Node | undefined;
  if (!channel) throw new ResolveError('fetch_failed', `${feedUrl} is not an RSS feed.`, 'Pass a podcast RSS feed URL or an episode link.');

  const items = ((channel.item ?? channel.entry ?? []) as Node[]).map((item): FeedEpisode => {
    const enclosure = (item.enclosure as Node[] | undefined)?.[0];
    const transcripts: PublisherTranscriptRef[] = ((item['podcast:transcript'] ?? []) as Node[])
      .filter((t) => typeof t['@_url'] === 'string')
      .map((t) => ({
        url: t['@_url'] as string,
        type: String(t['@_type'] ?? ''),
        language: t['@_language'] ? String(t['@_language']) : undefined,
        rel: t['@_rel'] ? String(t['@_rel']) : undefined,
      }));
    return {
      guid: text(item.guid) ?? text(item.id),
      title: text(item.title),
      audioUrl: enclosure ? (enclosure['@_url'] as string | undefined) : undefined,
      durationSeconds: parseDuration(text(item['itunes:duration'])),
      publishedAt: toIso(text(item.pubDate) ?? text(item.published)),
      transcripts,
    };
  });

  return { feedUrl, title: text(channel.title), episodes: items };
}

export async function fetchFeed(http: Http, feedUrl: string): Promise<Feed> {
  const r = await getText(http, feedUrl, { accept: 'application/rss+xml, application/xml, text/xml, */*' });
  if (r.status !== 200) {
    throw new ResolveError('fetch_failed', `The RSS feed returned HTTP ${r.status}.`, 'The feed may have moved; try an Apple Podcasts link instead.');
  }
  return parseFeed(r.text, feedUrl);
}
