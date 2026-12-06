import Database from 'better-sqlite3';
import { randomBytes } from 'node:crypto';
import type { PublisherTranscriptRef } from './resolve/types.js';
import type { Segment } from './transcripts/types.js';

export type TranscriptStatus = 'queued' | 'processing' | 'complete' | 'failed';
export type TranscriptMethod = 'publisher' | 'stt';

export interface EpisodeRow {
  id: number;
  source: string;
  guid: string | null;
  show_title: string | null;
  title: string | null;
  audio_url: string | null;
  audio_key: string | null;
  feed_url: string | null;
  page_url: string | null;
  duration_seconds: number | null;
  published_at: string | null;
  publisher_transcripts: string; // JSON PublisherTranscriptRef[]
  created_at: string;
}

export interface TranscriptRow {
  id: string;
  episode_id: number;
  status: TranscriptStatus;
  method: TranscriptMethod | null;
  language: string | null;
  requested_language: string | null;
  has_timestamps: number;
  error: string | null;
  progress_done: number;
  progress_total: number;
  stt_minutes: number;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
}

export type TranscriptWithEpisode = TranscriptRow & {
  show_title: string | null;
  title: string | null;
  source: string;
  duration_seconds: number | null;
  published_at: string | null;
  audio_url: string | null;
  feed_url: string | null;
  page_url: string | null;
};

export interface NewEpisode {
  source: string;
  guid?: string | null;
  showTitle?: string | null;
  title?: string | null;
  audioUrl?: string | null;
  audioKey?: string | null;
  feedUrl?: string | null;
  pageUrl?: string | null;
  durationSeconds?: number | null;
  publishedAt?: string | null;
  publisherTranscripts?: PublisherTranscriptRef[];
}

export interface SearchHit {
  transcript_id: string;
  show_title: string | null;
  title: string | null;
  start: number;
  snippet: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS episodes (
  id INTEGER PRIMARY KEY,
  source TEXT NOT NULL,
  guid TEXT,
  show_title TEXT,
  title TEXT,
  audio_url TEXT,
  audio_key TEXT,
  feed_url TEXT,
  page_url TEXT,
  duration_seconds REAL,
  published_at TEXT,
  publisher_transcripts TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS episodes_guid ON episodes(feed_url, guid);
CREATE INDEX IF NOT EXISTS episodes_audio_key ON episodes(audio_key);

CREATE TABLE IF NOT EXISTS transcripts (
  id TEXT PRIMARY KEY,
  episode_id INTEGER NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  method TEXT,
  language TEXT,
  requested_language TEXT,
  has_timestamps INTEGER NOT NULL DEFAULT 1,
  error TEXT,
  progress_done INTEGER NOT NULL DEFAULT 0,
  progress_total INTEGER NOT NULL DEFAULT 0,
  stt_minutes REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  started_at TEXT,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS transcripts_episode ON transcripts(episode_id);
CREATE INDEX IF NOT EXISTS transcripts_created ON transcripts(created_at);

CREATE TABLE IF NOT EXISTS segments (
  id INTEGER PRIMARY KEY,
  transcript_id TEXT NOT NULL REFERENCES transcripts(id) ON DELETE CASCADE,
  idx INTEGER NOT NULL,
  start REAL NOT NULL,
  end REAL NOT NULL,
  text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS segments_transcript ON segments(transcript_id, idx);

CREATE VIRTUAL TABLE IF NOT EXISTS segments_fts USING fts5(
  text, content='segments', content_rowid='id', tokenize='porter unicode61'
);
CREATE TRIGGER IF NOT EXISTS segments_ai AFTER INSERT ON segments BEGIN
  INSERT INTO segments_fts(rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER IF NOT EXISTS segments_ad AFTER DELETE ON segments BEGIN
  INSERT INTO segments_fts(segments_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;

CREATE TABLE IF NOT EXISTS stt_usage (
  day TEXT PRIMARY KEY,
  minutes REAL NOT NULL DEFAULT 0
);
`;

export function newTranscriptId(): string {
  // 10 chars of base32 ≈ 50 bits; plenty for a single-user store and short enough to type.
  const alphabet = 'abcdefghijkmnpqrstuvwxyz23456789';
  const bytes = randomBytes(10);
  let out = 'tr_';
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return out;
}

const utcDay = (d = new Date()) => d.toISOString().slice(0, 10);

/** Turn free text into a safe FTS5 query: every token quoted, all required. */
export function toFtsQuery(query: string): string | null {
  const tokens = query.match(/[\p{L}\p{N}']+/gu) ?? [];
  if (tokens.length === 0) return null;
  return tokens.map((t) => `"${t.replace(/"/g, '')}"`).join(' ');
}

export class Store {
  readonly db: Database.Database;

  constructor(path: string) {
    this.db = new Database(path);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('busy_timeout = 5000');
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  // ---- episodes ----

  findEpisode(opts: { feedUrl?: string | null; guid?: string | null; audioKey?: string | null }): EpisodeRow | undefined {
    if (opts.guid && opts.feedUrl) {
      const row = this.db
        .prepare<[string, string], EpisodeRow>('SELECT * FROM episodes WHERE feed_url = ? AND guid = ? ORDER BY id DESC LIMIT 1')
        .get(opts.feedUrl, opts.guid);
      if (row) return row;
    }
    if (opts.audioKey) {
      return this.db
        .prepare<[string], EpisodeRow>('SELECT * FROM episodes WHERE audio_key = ? ORDER BY id DESC LIMIT 1')
        .get(opts.audioKey);
    }
    return undefined;
  }

  insertEpisode(e: NewEpisode): EpisodeRow {
    const info = this.db
      .prepare(
        `INSERT INTO episodes (source, guid, show_title, title, audio_url, audio_key, feed_url, page_url,
           duration_seconds, published_at, publisher_transcripts)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        e.source,
        e.guid ?? null,
        e.showTitle ?? null,
        e.title ?? null,
        e.audioUrl ?? null,
        e.audioKey ?? null,
        e.feedUrl ?? null,
        e.pageUrl ?? null,
        e.durationSeconds ?? null,
        e.publishedAt ?? null,
        JSON.stringify(e.publisherTranscripts ?? []),
      );
    return this.getEpisode(Number(info.lastInsertRowid))!;
  }

  /** Refresh metadata that may have changed since we first saw the episode (e.g. a transcript was published). */
  updateEpisode(id: number, e: NewEpisode): void {
    this.db
      .prepare(
        `UPDATE episodes SET
           show_title = COALESCE(?, show_title), title = COALESCE(?, title),
           audio_url = COALESCE(?, audio_url), audio_key = COALESCE(?, audio_key),
           duration_seconds = COALESCE(?, duration_seconds), published_at = COALESCE(?, published_at),
           publisher_transcripts = ?
         WHERE id = ?`,
      )
      .run(
        e.showTitle ?? null,
        e.title ?? null,
        e.audioUrl ?? null,
        e.audioKey ?? null,
        e.durationSeconds ?? null,
        e.publishedAt ?? null,
        JSON.stringify(e.publisherTranscripts ?? []),
        id,
      );
  }

  setEpisodeDuration(id: number, seconds: number): void {
    this.db.prepare('UPDATE episodes SET duration_seconds = ? WHERE id = ?').run(seconds, id);
  }

  getEpisode(id: number): EpisodeRow | undefined {
    return this.db.prepare<[number], EpisodeRow>('SELECT * FROM episodes WHERE id = ?').get(id);
  }

  // ---- transcripts ----

  createTranscript(episodeId: number, requestedLanguage: string | null): TranscriptRow {
    const id = newTranscriptId();
    this.db
      .prepare('INSERT INTO transcripts (id, episode_id, status, requested_language) VALUES (?, ?, ?, ?)')
      .run(id, episodeId, 'queued', requestedLanguage);
    return this.getTranscript(id)!;
  }

  getTranscript(id: string): TranscriptRow | undefined {
    return this.db.prepare<[string], TranscriptRow>('SELECT * FROM transcripts WHERE id = ?').get(id);
  }

  getTranscriptWithEpisode(id: string): TranscriptWithEpisode | undefined {
    return this.db
      .prepare<[string], TranscriptWithEpisode>(
        `SELECT t.*, e.show_title, e.title, e.source, e.duration_seconds, e.published_at, e.audio_url, e.feed_url, e.page_url
         FROM transcripts t JOIN episodes e ON e.id = t.episode_id WHERE t.id = ?`,
      )
      .get(id);
  }

  /** The most useful existing transcript for an episode: complete > in progress > failed. */
  bestTranscriptForEpisode(episodeId: number): TranscriptRow | undefined {
    return this.db
      .prepare<[number], TranscriptRow>(
        `SELECT * FROM transcripts WHERE episode_id = ?
         ORDER BY CASE status WHEN 'complete' THEN 0 WHEN 'processing' THEN 1 WHEN 'queued' THEN 2 ELSE 3 END,
                  created_at DESC
         LIMIT 1`,
      )
      .get(episodeId);
  }

  listTranscripts(limit: number, status?: TranscriptStatus): TranscriptWithEpisode[] {
    const where = status ? 'WHERE t.status = ?' : '';
    const params: (string | number)[] = status ? [status, limit] : [limit];
    return this.db
      .prepare<(string | number)[], TranscriptWithEpisode>(
        `SELECT t.*, e.show_title, e.title, e.source, e.duration_seconds, e.published_at, e.audio_url, e.feed_url, e.page_url
         FROM transcripts t JOIN episodes e ON e.id = t.episode_id ${where}
         ORDER BY t.created_at DESC, t.rowid DESC LIMIT ?`,
      )
      .all(...params);
  }

  unfinishedTranscriptIds(): string[] {
    return this.db
      .prepare<[], { id: string }>(`SELECT id FROM transcripts WHERE status IN ('queued','processing') ORDER BY created_at`)
      .all()
      .map((r) => r.id);
  }

  /**
   * Reset a transcript to queued. `resetUsage` clears its recorded STT minutes so a retry reserves
   * budget again; restart recovery keeps them so an interrupted job isn't charged twice.
   */
  markQueued(id: string, opts: { resetUsage?: boolean; requestedLanguage?: string | null } = {}): void {
    this.db
      .prepare(
        `UPDATE transcripts SET status = 'queued', error = NULL, progress_done = 0, progress_total = 0,
           started_at = NULL, completed_at = NULL,
           stt_minutes = CASE WHEN ? THEN 0 ELSE stt_minutes END,
           requested_language = CASE WHEN ? THEN ? ELSE requested_language END
         WHERE id = ?`,
      )
      .run(opts.resetUsage ? 1 : 0, opts.requestedLanguage !== undefined ? 1 : 0, opts.requestedLanguage ?? null, id);
  }

  markProcessing(id: string): void {
    this.db
      .prepare(`UPDATE transcripts SET status = 'processing', started_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?`)
      .run(id);
  }

  setProgress(id: string, done: number, total: number): void {
    this.db.prepare('UPDATE transcripts SET progress_done = ?, progress_total = ? WHERE id = ?').run(done, total, id);
  }

  addSttMinutes(id: string, minutes: number): void {
    this.db.prepare('UPDATE transcripts SET stt_minutes = stt_minutes + ? WHERE id = ?').run(minutes, id);
  }

  markFailed(id: string, error: string): void {
    this.db
      .prepare(
        `UPDATE transcripts SET status = 'failed', error = ?, completed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?`,
      )
      .run(error, id);
  }

  /** Atomically replace segments and mark complete. */
  completeTranscript(
    id: string,
    result: { method: TranscriptMethod; language: string | null; hasTimestamps: boolean; segments: Segment[] },
  ): void {
    const tx = this.db.transaction(() => {
      this.db.prepare('DELETE FROM segments WHERE transcript_id = ?').run(id);
      const ins = this.db.prepare('INSERT INTO segments (transcript_id, idx, start, end, text) VALUES (?, ?, ?, ?, ?)');
      result.segments.forEach((s, i) => ins.run(id, i, s.start, s.end, s.text));
      this.db
        .prepare(
          `UPDATE transcripts SET status = 'complete', method = ?, language = ?, has_timestamps = ?, error = NULL,
             completed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?`,
        )
        .run(result.method, result.language, result.hasTimestamps ? 1 : 0, id);
    });
    tx();
  }

  getSegments(id: string): Segment[] {
    return this.db
      .prepare<[string], Segment>('SELECT start, end, text FROM segments WHERE transcript_id = ? ORDER BY idx')
      .all(id);
  }

  /** Deletes the transcript; also deletes the episode if nothing else references it. */
  deleteTranscript(id: string): boolean {
    const tx = this.db.transaction(() => {
      const t = this.getTranscript(id);
      if (!t) return false;
      this.db.prepare('DELETE FROM transcripts WHERE id = ?').run(id);
      const others = this.db.prepare('SELECT 1 FROM transcripts WHERE episode_id = ? LIMIT 1').get(t.episode_id);
      if (!others) this.db.prepare('DELETE FROM episodes WHERE id = ?').run(t.episode_id);
      return true;
    });
    return tx();
  }

  // ---- search ----

  search(query: string, limit: number): SearchHit[] {
    const fts = toFtsQuery(query);
    if (!fts) return [];
    return this.db
      .prepare<[string, number], SearchHit>(
        `SELECT s.transcript_id, e.show_title, e.title, s.start,
                snippet(segments_fts, 0, '«', '»', '…', 24) AS snippet
         FROM segments_fts
         JOIN segments s ON s.id = segments_fts.rowid
         JOIN transcripts t ON t.id = s.transcript_id
         JOIN episodes e ON e.id = t.episode_id
         WHERE segments_fts MATCH ? AND t.status = 'complete'
         ORDER BY bm25(segments_fts) LIMIT ?`,
      )
      .all(fts, limit);
  }

  // ---- STT budget (UTC days) ----

  sttMinutesToday(now = new Date()): number {
    const row = this.db.prepare<[string], { minutes: number }>('SELECT minutes FROM stt_usage WHERE day = ?').get(utcDay(now));
    return row?.minutes ?? 0;
  }

  /**
   * Reserve STT minutes against today's budget. Returns false (and reserves nothing) if it would exceed the limit.
   * better-sqlite3 is synchronous, so check-and-add is atomic within this process.
   */
  tryReserveSttMinutes(minutes: number, limit: number, now = new Date()): boolean {
    const tx = this.db.transaction(() => {
      if (this.sttMinutesToday(now) + minutes > limit) return false;
      this.db
        .prepare('INSERT INTO stt_usage (day, minutes) VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET minutes = minutes + excluded.minutes')
        .run(utcDay(now), minutes);
      return true;
    });
    return tx();
  }
}
