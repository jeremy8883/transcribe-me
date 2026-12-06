import { describe, expect, it } from 'vitest';
import { hms, paginate, render, windowSegments } from '../src/transcripts/format.js';
import type { Segment } from '../src/transcripts/types.js';

const segs: Segment[] = [
  { start: 0, end: 4.5, text: 'Hello and welcome.' },
  { start: 4.5, end: 9, text: 'Today we talk about soil.' },
  { start: 12, end: 15.25, text: 'First, compost.' },
  { start: 3700, end: 3705, text: 'Over an hour in.' },
];

describe('render', () => {
  it('segments format', () => {
    expect(render(segs, 'segments')).toBe(
      '[00:00:00] Hello and welcome.\n[00:00:04] Today we talk about soil.\n[00:00:12] First, compost.\n[01:01:40] Over an hour in.',
    );
  });
  it('segments format without timestamps', () => {
    expect(render(segs.slice(0, 2), 'segments', false)).toBe('Hello and welcome.\nToday we talk about soil.');
  });
  it('plain format breaks paragraphs on long pauses', () => {
    expect(render(segs.slice(0, 3), 'plain')).toBe('Hello and welcome. Today we talk about soil.\n\nFirst, compost.');
  });
  it('srt format', () => {
    expect(render(segs.slice(2, 3), 'srt')).toBe('1\n00:00:12,000 --> 00:00:15,250\nFirst, compost.\n');
  });
  it('vtt format', () => {
    expect(render(segs.slice(2, 3), 'vtt')).toBe('WEBVTT\n\n00:00:12.000 --> 00:00:15.250\nFirst, compost.\n');
  });
  it('hms', () => {
    expect(hms(0)).toBe('00:00:00');
    expect(hms(59.99)).toBe('00:00:59');
    expect(hms(3661)).toBe('01:01:01');
  });
});

describe('windowSegments', () => {
  it('returns overlapping segments', () => {
    expect(windowSegments(segs, 5, 12).map((s) => s.text)).toEqual(['Today we talk about soil.', 'First, compost.']);
  });
  it('supports open-ended windows', () => {
    expect(windowSegments(segs, 3600, null)).toHaveLength(1);
    expect(windowSegments(segs, null, 4)).toHaveLength(1);
    expect(windowSegments(segs)).toHaveLength(4);
  });
});

describe('paginate', () => {
  const text = Array.from({ length: 100 }, (_, i) => `[00:00:${String(i).padStart(2, '0')}] line number ${i}`).join('\n');

  it('returns everything when it fits', () => {
    const p = paginate('short', 0, 100);
    expect(p).toEqual({ text: 'short', offset: 0, nextOffset: null, totalChars: 5 });
  });

  it('breaks on line boundaries and walks the whole text without gaps or overlap', () => {
    let offset: number | null = 0;
    let rebuilt = '';
    let pages = 0;
    while (offset !== null) {
      const p = paginate(text, offset, 500);
      expect(p.text.length).toBeLessThanOrEqual(500);
      if (p.nextOffset !== null) expect(p.text.endsWith('\n')).toBe(true);
      rebuilt += p.text;
      offset = p.nextOffset;
      pages++;
    }
    expect(rebuilt).toBe(text);
    expect(pages).toBeGreaterThan(5);
  });

  it('falls back to a hard cut with no line breaks', () => {
    const p = paginate('x'.repeat(1000), 0, 300);
    expect(p.text).toHaveLength(300);
    expect(p.nextOffset).toBe(300);
  });

  it('clamps offsets past the end', () => {
    expect(paginate('abc', 99, 10)).toEqual({ text: '', offset: 3, nextOffset: null, totalChars: 3 });
  });
});
