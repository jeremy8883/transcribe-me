import { parse as parseHtmlDoc } from 'node-html-parser';
import type { PublisherTranscriptRef } from '../resolve/types.ts';
import type { Segment } from './types.ts';

export type TranscriptKind = 'vtt' | 'srt' | 'json' | 'html' | 'text';

export interface ParsedTranscript {
  segments: Segment[];
  hasTimestamps: boolean;
}

export function kindOf(ref: PublisherTranscriptRef): TranscriptKind | null {
  const t = ref.type.toLowerCase();
  const path = ref.url.toLowerCase().split('?')[0] ?? '';
  if (t.includes('vtt') || path.endsWith('.vtt')) return 'vtt';
  if (t.includes('srt') || t.includes('subrip') || path.endsWith('.srt')) return 'srt';
  if (t.includes('json') || path.endsWith('.json')) return 'json';
  if (t.includes('html') || path.endsWith('.html') || path.endsWith('.htm')) return 'html';
  if (t.startsWith('text/') || path.endsWith('.txt')) return 'text';
  return null;
}

const RANK: Record<TranscriptKind, number> = { vtt: 0, srt: 1, json: 2, html: 3, text: 4 };

/** Order refs best-first (timestamped formats first), skipping ones in the wrong language. */
export function rankTranscriptRefs(refs: PublisherTranscriptRef[], language?: string | null): PublisherTranscriptRef[] {
  const lang = language?.toLowerCase().split('-')[0];
  return refs
    .filter((r) => kindOf(r) !== null)
    .filter((r) => !lang || !r.language || r.language.toLowerCase().split('-')[0] === lang)
    .sort((a, b) => RANK[kindOf(a)!] - RANK[kindOf(b)!]);
}

/** Parse "hh:mm:ss.mmm", "mm:ss,mmm", "ss.mmm" etc. into seconds. */
export function parseTimestamp(ts: string): number | null {
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?$/.exec(ts.trim());
  if (!m) return null;
  const [, h, mi, s, frac] = m;
  return Number(h ?? 0) * 3600 + Number(mi) * 60 + Number(s) + (frac ? Number(frac.padEnd(3, '0')) / 1000 : 0);
}

function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&');
}

interface RawCue extends Segment {
  speaker?: string;
}

/** Shared parser for VTT and SRT: both are blocks of "start --> end" followed by text lines. */
function parseCues(body: string): RawCue[] {
  const cues: RawCue[] = [];
  const blocks = body.replace(/\r\n?/g, '\n').split(/\n{2,}/);
  for (const block of blocks) {
    const lines = block.split('\n');
    const idx = lines.findIndex((l) => l.includes('-->'));
    if (idx < 0) continue;
    const [a, b] = lines[idx]!.split('-->');
    const start = parseTimestamp(a ?? '');
    const end = parseTimestamp((b ?? '').trim().split(/\s+/)[0] ?? '');
    if (start === null || end === null) continue;
    let raw = lines.slice(idx + 1).join(' ');
    let speaker: string | undefined;
    const voice = /<v(?:\.[\w.]+)?\s+([^>]+)>/.exec(raw);
    if (voice) speaker = voice[1]!.trim();
    raw = decodeEntities(raw.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
    if (raw) cues.push({ start, end, text: raw, speaker });
  }
  return cues;
}

function parseJsonTranscript(body: string): RawCue[] {
  const data = JSON.parse(body) as { segments?: unknown[] };
  const segs = Array.isArray(data.segments) ? data.segments : Array.isArray(data) ? (data as unknown[]) : [];
  const out: RawCue[] = [];
  for (const s of segs as Record<string, unknown>[]) {
    const start = Number(s.startTime ?? s.start);
    const end = Number(s.endTime ?? s.end ?? start);
    const text = String(s.body ?? s.text ?? '').trim();
    if (!Number.isFinite(start) || !text) continue;
    out.push({ start, end: Number.isFinite(end) ? end : start, text, speaker: s.speaker ? String(s.speaker) : undefined });
  }
  return out;
}

const LEADING_TS = /^\s*\[?((?:\d+:)?\d{1,2}:\d{2}(?:[.,]\d+)?)\]?\s*/;

/**
 * Paragraph-based transcripts (HTML/plain text). If most paragraphs carry a leading timestamp
 * (e.g. "[00:12:30] Speaker: ..." or "<time>12:30</time>") we use them; otherwise no timestamps.
 */
function parseParagraphs(paragraphs: string[]): ParsedTranscript {
  const paras = paragraphs.map((p) => p.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const stamped = paras.map((p) => {
    const m = LEADING_TS.exec(p) ?? /^\s*([^:]{1,40}:)\s*\[?((?:\d+:)?\d{1,2}:\d{2})\]?\s*/.exec(p);
    return m;
  });
  const withTs = stamped.filter(Boolean).length;
  if (paras.length > 0 && withTs / paras.length >= 0.6) {
    const segs: Segment[] = [];
    paras.forEach((p, i) => {
      const m = stamped[i];
      let start: number | null = null;
      let text = p;
      if (m && m.length === 2) {
        start = parseTimestamp(m[1]!);
        text = p.slice(m[0].length);
      } else if (m && m.length === 3) {
        start = parseTimestamp(m[2]!);
        text = `${m[1]} ${p.slice(m[0].length)}`;
      }
      const prev = segs[segs.length - 1];
      if (start === null) {
        if (prev) prev.text += ' ' + text;
        return;
      }
      if (prev) prev.end = Math.max(prev.start, start);
      segs.push({ start, end: start, text: text.trim() });
    });
    return { segments: segs.filter((s) => s.text), hasTimestamps: true };
  }
  return { segments: paras.map((text) => ({ start: 0, end: 0, text })), hasTimestamps: false };
}

/**
 * Publisher transcripts are often word- or phrase-level. Merge cues into readable segments:
 * break on speaker change, or once a segment is long enough and ends a sentence, or at 30 s.
 */
export function mergeCues(cues: RawCue[]): Segment[] {
  const out: (Segment & { speaker?: string })[] = [];
  let lastSpeaker: string | undefined;
  for (const c of cues) {
    const cur = out[out.length - 1];
    const dur = cur ? c.end - cur.start : 0;
    const sentenceDone = cur ? /[.!?…]["')\]]?$/.test(cur.text) : true;
    const speakerChange = c.speaker !== undefined && c.speaker !== cur?.speaker;
    if (!cur || speakerChange || dur > 30 || (sentenceDone && cur.end - cur.start >= 6)) {
      const label = c.speaker && c.speaker !== lastSpeaker ? `${c.speaker}: ` : '';
      out.push({ start: c.start, end: c.end, text: label + c.text, speaker: c.speaker });
      if (c.speaker) lastSpeaker = c.speaker;
    } else {
      cur.text += ' ' + c.text;
      cur.end = Math.max(cur.end, c.end);
    }
  }
  return out.map(({ start, end, text }) => ({ start, end, text }));
}

export function parsePublisherTranscript(body: string, kind: TranscriptKind): ParsedTranscript {
  switch (kind) {
    case 'vtt':
    case 'srt':
      return { segments: mergeCues(parseCues(body)), hasTimestamps: true };
    case 'json':
      return { segments: mergeCues(parseJsonTranscript(body)), hasTimestamps: true };
    case 'html': {
      const root = parseHtmlDoc(body);
      root.querySelectorAll('script, style, head').forEach((n) => n.remove());
      const blocks = root.querySelectorAll('p, li, h1, h2, h3, h4, blockquote');
      const paras = blocks.length > 0 ? blocks.map((b) => decodeEntities(b.text)) : decodeEntities(root.text).split(/\n\s*\n/);
      return parseParagraphs(paras);
    }
    case 'text':
      // Some publishers serve SRT/VTT as text/plain.
      if (/-->/.test(body) && /\d{2}:\d{2}/.test(body)) return { segments: mergeCues(parseCues(body)), hasTimestamps: true };
      return parseParagraphs(body.replace(/\r\n?/g, '\n').split(/\n\s*\n|\n(?=\[?\d{1,2}:\d{2})/));
  }
}
