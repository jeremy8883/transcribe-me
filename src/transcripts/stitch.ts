import type { Segment } from './types.ts';

export interface ChunkPlan {
  index: number;
  /** Start of this chunk in the full audio (seconds). */
  offset: number;
  /** Length of audio to extract, including the trailing overlap. */
  duration: number;
}

/**
 * Plan fixed-length chunks with a trailing overlap. A tiny final remainder (< 30 s) is folded
 * into the previous chunk rather than sent on its own (short clips transcribe poorly).
 */
export function planChunks(totalSeconds: number, chunkSeconds: number, overlapSeconds: number): ChunkPlan[] {
  if (totalSeconds <= 0) return [];
  const minTail = Math.min(30, chunkSeconds / 2);
  const offsets: number[] = [];
  for (let o = 0; o < totalSeconds; o += chunkSeconds) offsets.push(o);
  if (offsets.length > 1 && totalSeconds - offsets[offsets.length - 1]! < minTail) offsets.pop();
  return offsets.map((offset, index) => {
    const next = offsets[index + 1];
    const end = next === undefined ? totalSeconds : Math.min(totalSeconds, next + overlapSeconds);
    return { index, offset, duration: end - offset };
  });
}

export interface ChunkResult {
  offset: number;
  /** Segment timestamps relative to the start of the chunk. */
  segments: Segment[];
}

const norm = (w: string) => w.toLowerCase().replace(/[^\p{L}\p{N}']/gu, '');

/**
 * Remove words at the start of `next` that repeat the end of `prevTail`.
 * Looks for the longest run (>= 2 words) of prevTail's final words appearing near the start of next,
 * then drops everything up to and including that run.
 */
export function dropRepeatedPrefix(prevTail: string, next: string): string {
  const prevWords = prevTail.split(/\s+/).filter(Boolean).map(norm).filter(Boolean);
  const rawNext = next.split(/\s+/).filter(Boolean);
  const nextWords = rawNext.map(norm);
  const maxK = Math.min(20, prevWords.length, nextWords.length);
  for (let k = maxK; k >= 2; k--) {
    const tail = prevWords.slice(-k);
    for (let p = 0; p <= Math.min(10, nextWords.length - k); p++) {
      let ok = true;
      for (let j = 0; j < k; j++) {
        if (nextWords[p + j] !== tail[j]) {
          ok = false;
          break;
        }
      }
      if (ok) return rawNext.slice(p + k).join(' ');
    }
  }
  return next;
}

/**
 * Stitch per-chunk transcripts into one timeline.
 *
 * For each boundary between chunk i and i+1 the overlap region is [nextOffset, nextOffset + overlap].
 * - From chunk i, keep segments that start before the midpoint of the overlap (the audio at the very
 *   end of a chunk is cut mid-word, so the next chunk transcribes it better).
 * - From chunk i+1, drop segments that end before what we've already kept, and trim any repeated
 *   words at the start of the first kept segment.
 */
export function stitchChunks(chunks: ChunkResult[], overlapSeconds: number): Segment[] {
  const sorted = [...chunks].sort((a, b) => a.offset - b.offset);
  const out: Segment[] = [];

  sorted.forEach((chunk, i) => {
    const nextChunk = sorted[i + 1];
    const cut = nextChunk ? nextChunk.offset + overlapSeconds / 2 : Infinity;
    let segs = chunk.segments
      .map((s) => ({ start: s.start + chunk.offset, end: s.end + chunk.offset, text: s.text.trim() }))
      .filter((s) => s.text !== '' && s.start < cut);

    const last = out[out.length - 1];
    if (i > 0 && last) {
      const covered = last.end;
      const kept: Segment[] = [];
      for (const s of segs) {
        if (s.start >= covered) {
          kept.push(s);
          continue;
        }
        // Segment overlaps time we already have: keep only words that aren't a repeat of the tail.
        const tail = [...out.slice(-3), ...kept].map((x) => x.text).join(' ');
        const trimmed = dropRepeatedPrefix(tail, s.text);
        if (trimmed === '') continue;
        // No textual overlap found and entirely inside covered time: most likely the same words
        // transcribed differently, so drop it rather than duplicate.
        if (trimmed === s.text && s.end <= covered) continue;
        kept.push({ start: Math.max(s.start, covered), end: s.end, text: trimmed });
      }
      segs = kept;
    }
    for (const s of segs) {
      const prev = out[out.length - 1];
      // Keep the timeline monotonic even if the provider returns slightly odd timestamps.
      const start = prev ? Math.max(s.start, prev.start) : s.start;
      out.push({ start, end: Math.max(s.end, start), text: s.text });
    }
  });
  return out;
}
