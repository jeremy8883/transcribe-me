/** Lowercase, strip accents/apostrophes/punctuation so "What’s a Hard Fork?" == "whats-a-hard-fork". */
export function normalizeTitle(s: string): string {
  return s
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/['’‘`]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length]!;
}

export function ratio(a: string, b: string): number {
  const max = Math.max(a.length, b.length);
  return max === 0 ? 1 : 1 - levenshtein(a, b) / max;
}

/**
 * Similarity in [0, 1]. Average of a whole-string comparison (penalises extra words) and a
 * token-set comparison (tolerates reordering and extra words), so "Hard Fork" scores higher
 * against "Hard Fork" than against "Hard Fork Decentralized".
 */
export function similarity(a: string, b: string): number {
  const na = normalizeTitle(a);
  const nb = normalizeTitle(b);
  if (na === nb) return 1;
  const ta = new Set(na.split(' ').filter(Boolean));
  const tb = new Set(nb.split(' ').filter(Boolean));
  const inter = [...ta].filter((t) => tb.has(t)).sort();
  const onlyA = [...ta].filter((t) => !tb.has(t)).sort();
  const onlyB = [...tb].filter((t) => !ta.has(t)).sort();
  const i = inter.join(' ');
  const sa = [i, ...onlyA].join(' ').trim();
  const sb = [i, ...onlyB].join(' ').trim();
  const tokenSet = Math.max(i ? ratio(i, sa) : 0, i ? ratio(i, sb) : 0, ratio(sa, sb));
  const tokenSort = ratio([...ta].sort().join(' '), [...tb].sort().join(' '));
  return (tokenSet + tokenSort) / 2;
}

export interface Candidate<T> {
  item: T;
  title?: string;
  publishedAt?: string;
}

export interface Match<T> {
  item: T;
  score: number;
}

const DAY = 86_400_000;

/**
 * Best episode match by title, nudged by publish-date proximity when both dates are known.
 * Returns undefined if nothing reaches `threshold`.
 */
export function bestEpisodeMatch<T>(
  target: { title: string; publishedAt?: string },
  candidates: Candidate<T>[],
  threshold = 0.85,
): Match<T> | undefined {
  const targetDate = target.publishedAt ? Date.parse(target.publishedAt) : NaN;
  let best: Match<T> | undefined;
  for (const c of candidates) {
    if (!c.title) continue;
    let score = similarity(target.title, c.title);
    const d = c.publishedAt ? Date.parse(c.publishedAt) : NaN;
    if (!Number.isNaN(targetDate) && !Number.isNaN(d)) {
      const days = Math.abs(targetDate - d) / DAY;
      if (days <= 2) score += 0.1;
      else if (days > 14) score -= 0.15;
    }
    if (!best || score > best.score) best = { item: c.item, score };
  }
  return best && best.score >= threshold ? { item: best.item, score: Math.min(1, best.score) } : undefined;
}
