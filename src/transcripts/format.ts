import type { Segment } from './types.ts';

export type TranscriptFormat = 'segments' | 'plain' | 'srt' | 'vtt';

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

function split(sec: number) {
  const ms = Math.max(0, Math.round(sec * 1000));
  return {
    h: Math.floor(ms / 3_600_000),
    m: Math.floor((ms % 3_600_000) / 60_000),
    s: Math.floor((ms % 60_000) / 1000),
    ms: ms % 1000,
  };
}

/** hh:mm:ss (truncated to whole seconds) */
export function hms(sec: number): string {
  const { h, m, s } = split(Math.floor(Math.max(0, sec)));
  return `${pad(h)}:${pad(m)}:${pad(s)}`;
}

const srtTime = (sec: number) => {
  const { h, m, s, ms } = split(sec);
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms, 3)}`;
};
const vttTime = (sec: number) => srtTime(sec).replace(',', '.');

/** Segments whose time range overlaps [start, end]. Either bound may be omitted. */
export function windowSegments(segments: Segment[], start?: number | null, end?: number | null): Segment[] {
  const lo = start ?? -Infinity;
  const hi = end ?? Infinity;
  return segments.filter((s) => s.end >= lo && s.start <= hi);
}

export function render(segments: Segment[], format: TranscriptFormat, hasTimestamps = true): string {
  switch (format) {
    case 'segments':
      return segments.map((s) => (hasTimestamps ? `[${hms(s.start)}] ${s.text}` : s.text)).join('\n');
    case 'plain': {
      // Paragraph break on long pauses so plain text stays readable.
      let out = '';
      segments.forEach((s, i) => {
        const prev = segments[i - 1];
        if (prev) out += hasTimestamps && s.start - prev.end > 2 ? '\n\n' : ' ';
        out += s.text;
      });
      return out;
    }
    case 'srt':
      return segments.map((s, i) => `${i + 1}\n${srtTime(s.start)} --> ${srtTime(s.end)}\n${s.text}\n`).join('\n');
    case 'vtt':
      return 'WEBVTT\n\n' + segments.map((s) => `${vttTime(s.start)} --> ${vttTime(s.end)}\n${s.text}\n`).join('\n');
  }
}

export interface Page {
  text: string;
  offset: number;
  /** Offset to pass for the next page, or null if this page reaches the end. */
  nextOffset: number | null;
  totalChars: number;
}

/**
 * Slice `text` into a page of at most `maxChars`, breaking at a line boundary when possible
 * so segments/SRT cues aren't cut in half.
 */
export function paginate(text: string, offset: number, maxChars: number): Page {
  const total = text.length;
  const start = Math.min(Math.max(0, offset), total);
  if (total - start <= maxChars) {
    return { text: text.slice(start), offset: start, nextOffset: null, totalChars: total };
  }
  let end = start + maxChars;
  const nl = text.lastIndexOf('\n', end - 1);
  if (nl > start + maxChars / 2) end = nl + 1;
  else {
    const sp = text.lastIndexOf(' ', end - 1);
    if (sp > start + maxChars / 2) end = sp + 1;
  }
  return { text: text.slice(start, end), offset: start, nextOffset: end, totalChars: total };
}
