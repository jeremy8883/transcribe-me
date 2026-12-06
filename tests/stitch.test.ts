import { describe, expect, it } from 'vitest';
import { dropRepeatedPrefix, planChunks, stitchChunks } from '../src/transcripts/stitch.js';

describe('planChunks', () => {
  it('splits with trailing overlap', () => {
    expect(planChunks(1500, 600, 5)).toEqual([
      { index: 0, offset: 0, duration: 605 },
      { index: 1, offset: 600, duration: 605 },
      { index: 2, offset: 1200, duration: 300 },
    ]);
  });
  it('folds a tiny tail into the previous chunk', () => {
    expect(planChunks(1210, 600, 5)).toEqual([
      { index: 0, offset: 0, duration: 605 },
      { index: 1, offset: 600, duration: 610 },
    ]);
  });
  it('handles short and empty audio', () => {
    expect(planChunks(20, 600, 5)).toEqual([{ index: 0, offset: 0, duration: 20 }]);
    expect(planChunks(0, 600, 5)).toEqual([]);
  });
});

describe('dropRepeatedPrefix', () => {
  it('removes words repeated from the previous tail', () => {
    expect(dropRepeatedPrefix('and that is why we compost every week', 'compost every week. Next up, worms.')).toBe(
      'Next up, worms.',
    );
  });
  it('tolerates a few leading garbage words before the repeat', () => {
    expect(dropRepeatedPrefix('the soil is alive', 'uh is alive and well')).toBe('and well');
  });
  it('ignores punctuation and case', () => {
    expect(dropRepeatedPrefix('It is Alive!', 'it is alive, truly')).toBe('truly');
  });
  it('leaves text alone when nothing repeats', () => {
    expect(dropRepeatedPrefix('one two three', 'four five six')).toBe('four five six');
  });
  it('requires at least two matching words', () => {
    expect(dropRepeatedPrefix('the end', 'end of story')).toBe('end of story');
  });
});

describe('stitchChunks', () => {
  it('offsets timestamps and drops duplicated overlap text', () => {
    // Chunk 0 covers 0–605, chunk 1 covers 600–1205 (5 s overlap).
    const chunks = [
      {
        offset: 0,
        segments: [
          { start: 0, end: 300, text: 'Intro section.' },
          { start: 300, end: 598, text: 'We were talking about compost and' },
          { start: 598, end: 604.9, text: 'how worms help break it' }, // starts before cut (602.5): kept
        ],
      },
      {
        offset: 600,
        segments: [
          { start: 0, end: 4.5, text: 'worms help break it down quickly.' }, // overlaps, trim repeat
          { start: 4.5, end: 200, text: 'Next topic: mulch.' },
        ],
      },
    ];
    const out = stitchChunks(chunks, 5);
    expect(out.map((s) => s.text)).toEqual([
      'Intro section.',
      'We were talking about compost and',
      'how worms help break it',
      'down quickly.',
      'Next topic: mulch.',
    ]);
    expect(out[3]!.start).toBeCloseTo(604.9);
    expect(out[4]!.start).toBeCloseTo(604.9); // clamped so the timeline stays monotonic
    expect(out[4]!.end).toBe(800);
  });

  it('drops chunk-end segments past the overlap midpoint and keeps the next chunk version', () => {
    const chunks = [
      {
        offset: 0,
        segments: [
          { start: 0, end: 600, text: 'Long first part.' },
          { start: 603, end: 605, text: 'garbled cut-off wor' }, // starts after cut 602.5: dropped
        ],
      },
      { offset: 600, segments: [{ start: 3, end: 10, text: 'Clean words here.' }] },
    ];
    expect(stitchChunks(chunks, 5).map((s) => [s.start, s.text])).toEqual([
      [0, 'Long first part.'],
      [603, 'Clean words here.'],
    ]);
  });

  it('drops next-chunk segments fully inside already-covered time', () => {
    const chunks = [
      { offset: 0, segments: [{ start: 0, end: 602, text: 'Everything up to here.' }] },
      {
        offset: 600,
        segments: [
          { start: 0, end: 1.9, text: 'up to here.' },
          { start: 2, end: 8, text: 'New content.' },
        ],
      },
    ];
    expect(stitchChunks(chunks, 5).map((s) => s.text)).toEqual(['Everything up to here.', 'New content.']);
  });

  it('sorts chunks and works with zero overlap', () => {
    const chunks = [
      { offset: 600, segments: [{ start: 0, end: 5, text: 'B' }] },
      { offset: 0, segments: [{ start: 0, end: 5, text: 'A' }] },
    ];
    expect(stitchChunks(chunks, 0)).toEqual([
      { start: 0, end: 5, text: 'A' },
      { start: 600, end: 605, text: 'B' },
    ]);
  });
});
