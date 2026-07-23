// SQLite storage (better-sqlite3), schema per CLAUDE.md. Everything lives in
// one local file; the P4 MCP server reads the same file. FTS5 indexes are
// content-linked with triggers, so segments/summaries are searchable from the
// moment they're written.
//
// Korean search note: FTS5's unicode61 tokenizer treats "카카오에서"
// (noun+particle) as one token, so a query for 카카오 would miss it. The FTS
// tables therefore use the trigram tokenizer (substring matching, needs
// ≥3-char queries); search() falls back to LIKE scans for 1–2 char queries
// (딜런, 리즈…) — fine at personal-archive scale.
import DatabaseConstructor, { type Database } from 'better-sqlite3';

import type { LangMode } from './asr/provider.js';

export type Speaker = 'me' | 'them';

export interface MeetingRow {
  id: number;
  started_at: string; // ISO 8601 UTC
  ended_at: string | null;
  title: string;
  calendar_event_id: string | null;
  attendees_json: string;
  lang_mode: LangMode;
  audio_path: string | null;
  summary_md: string | null;
}

export interface SegmentRow {
  id: number;
  meeting_id: number;
  t_start_ms: number;
  t_end_ms: number;
  speaker: Speaker;
  text: string;
  is_final: number;
}

export interface NewMeeting {
  startedAt: string;
  title: string;
  calendarEventId?: string;
  attendees?: Array<{ name: string; email: string }>;
  langMode: LangMode;
  audioPath?: string;
}

export interface NewSegment {
  tStartMs: number;
  tEndMs: number;
  speaker: Speaker;
  text: string;
}

export interface SearchHit {
  meetingId: number;
  source: 'segment' | 'summary';
  snippet: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meetings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  title TEXT NOT NULL DEFAULT '',
  calendar_event_id TEXT,
  attendees_json TEXT NOT NULL DEFAULT '[]',
  lang_mode TEXT NOT NULL CHECK (lang_mode IN ('ko','en','mixed')),
  audio_path TEXT,
  summary_md TEXT
);

CREATE TABLE IF NOT EXISTS segments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  meeting_id INTEGER NOT NULL REFERENCES meetings(id),
  t_start_ms INTEGER NOT NULL,
  t_end_ms INTEGER NOT NULL,
  speaker TEXT NOT NULL CHECK (speaker IN ('me','them')),
  text TEXT NOT NULL,
  is_final INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_segments_meeting ON segments(meeting_id, t_start_ms);

CREATE VIRTUAL TABLE IF NOT EXISTS segments_fts USING fts5(
  text, content='segments', content_rowid='id', tokenize='trigram'
);
CREATE TRIGGER IF NOT EXISTS segments_fts_insert AFTER INSERT ON segments BEGIN
  INSERT INTO segments_fts(rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER IF NOT EXISTS segments_fts_delete AFTER DELETE ON segments BEGIN
  INSERT INTO segments_fts(segments_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;
CREATE TRIGGER IF NOT EXISTS segments_fts_update AFTER UPDATE OF text ON segments BEGIN
  INSERT INTO segments_fts(segments_fts, rowid, text) VALUES ('delete', old.id, old.text);
  INSERT INTO segments_fts(rowid, text) VALUES (new.id, new.text);
END;

CREATE VIRTUAL TABLE IF NOT EXISTS summaries_fts USING fts5(
  summary_md, content='meetings', content_rowid='id', tokenize='trigram'
);
CREATE TRIGGER IF NOT EXISTS summaries_fts_update AFTER UPDATE OF summary_md ON meetings
WHEN new.summary_md IS NOT NULL BEGIN
  INSERT INTO summaries_fts(summaries_fts, rowid, summary_md)
    SELECT 'delete', old.id, old.summary_md WHERE old.summary_md IS NOT NULL;
  INSERT INTO summaries_fts(rowid, summary_md) VALUES (new.id, new.summary_md);
END;
`;

export class NrjDb {
  private readonly db: Database;

  constructor(path: string) {
    this.db = new DatabaseConstructor(path);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.db.exec(SCHEMA);
  }

  createMeeting(meeting: NewMeeting): number {
    const result = this.db
      .prepare(
        `INSERT INTO meetings (started_at, title, calendar_event_id, attendees_json, lang_mode, audio_path)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        meeting.startedAt,
        meeting.title,
        meeting.calendarEventId ?? null,
        JSON.stringify(meeting.attendees ?? []),
        meeting.langMode,
        meeting.audioPath ?? null,
      );
    return Number(result.lastInsertRowid);
  }

  endMeeting(meetingId: number, endedAt: string): void {
    this.db.prepare('UPDATE meetings SET ended_at = ? WHERE id = ?').run(endedAt, meetingId);
  }

  saveSummary(meetingId: number, summaryMd: string): void {
    this.db.prepare('UPDATE meetings SET summary_md = ? WHERE id = ?').run(summaryMd, meetingId);
  }

  getMeeting(meetingId: number): MeetingRow | undefined {
    return this.db.prepare('SELECT * FROM meetings WHERE id = ?').get(meetingId) as
      | MeetingRow
      | undefined;
  }

  /** Only FINAL segments are ever persisted (CLAUDE.md) — is_final stays 1. */
  insertFinalSegment(meetingId: number, segment: NewSegment): number {
    const result = this.db
      .prepare(
        `INSERT INTO segments (meeting_id, t_start_ms, t_end_ms, speaker, text, is_final)
         VALUES (?, ?, ?, ?, ?, 1)`,
      )
      .run(meetingId, segment.tStartMs, segment.tEndMs, segment.speaker, segment.text);
    return Number(result.lastInsertRowid);
  }

  getTranscript(meetingId: number): SegmentRow[] {
    return this.db
      .prepare('SELECT * FROM segments WHERE meeting_id = ? ORDER BY t_start_ms, id')
      .all(meetingId) as SegmentRow[];
  }

  /** Bilingual search over transcripts + summaries (trigram FTS, LIKE for short queries). */
  search(query: string, limit = 50): SearchHit[] {
    const trimmed = query.trim();
    if (trimmed.length === 0) return [];
    if ([...trimmed].length < 3) {
      const like = `%${trimmed.replace(/[%_]/g, (c) => `\\${c}`)}%`;
      const segments = this.db
        .prepare(
          `SELECT meeting_id, text FROM segments WHERE text LIKE ? ESCAPE '\\' LIMIT ?`,
        )
        .all(like, limit) as Array<{ meeting_id: number; text: string }>;
      const summaries = this.db
        .prepare(
          `SELECT id, summary_md FROM meetings WHERE summary_md LIKE ? ESCAPE '\\' LIMIT ?`,
        )
        .all(like, limit) as Array<{ id: number; summary_md: string }>;
      return [
        ...segments.map((row): SearchHit => ({
          meetingId: row.meeting_id,
          source: 'segment',
          snippet: row.text,
        })),
        ...summaries.map((row): SearchHit => ({
          meetingId: row.id,
          source: 'summary',
          snippet: row.summary_md,
        })),
      ].slice(0, limit);
    }
    const ftsQuery = `"${trimmed.replaceAll('"', '""')}"`;
    const segments = this.db
      .prepare(
        `SELECT s.meeting_id AS meeting_id, snippet(segments_fts, 0, '[', ']', '…', 12) AS snip
         FROM segments_fts JOIN segments s ON s.id = segments_fts.rowid
         WHERE segments_fts MATCH ? ORDER BY rank LIMIT ?`,
      )
      .all(ftsQuery, limit) as Array<{ meeting_id: number; snip: string }>;
    const summaries = this.db
      .prepare(
        `SELECT m.id AS id, snippet(summaries_fts, 0, '[', ']', '…', 12) AS snip
         FROM summaries_fts JOIN meetings m ON m.id = summaries_fts.rowid
         WHERE summaries_fts MATCH ? ORDER BY rank LIMIT ?`,
      )
      .all(ftsQuery, limit) as Array<{ id: number; snip: string }>;
    return [
      ...segments.map((row): SearchHit => ({
        meetingId: row.meeting_id,
        source: 'segment',
        snippet: row.snip,
      })),
      ...summaries.map((row): SearchHit => ({
        meetingId: row.id,
        source: 'summary',
        snippet: row.snip,
      })),
    ].slice(0, limit);
  }

  close(): void {
    this.db.close();
  }
}
