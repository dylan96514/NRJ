import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

import { NrjDb } from '../src/main/db.js';
import { channelToSpeaker, TranscriptRecorder } from '../src/main/session.js';
import { parseGlossary } from '../src/main/context.js';
import type { AsrSessionEvents } from '../src/main/asr/provider.js';

const dir = mkdtempSync(join(tmpdir(), 'nrj-db-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => vi.restoreAllMocks());

let dbCount = 0;
function freshDb(): NrjDb {
  dbCount += 1;
  return new NrjDb(join(dir, `test-${dbCount}.sqlite`));
}

function seedMeeting(db: NrjDb): number {
  return db.createMeeting({
    startedAt: '2026-07-23T10:00:00Z',
    title: 'Kakao 위클리 싱크',
    calendarEventId: 'cal-evt-1',
    attendees: [{ name: '김민준', email: 'minjun@kakao.com' }],
    langMode: 'mixed',
  });
}

describe('NrjDb', () => {
  it('applies the schema idempotently (reopen same file)', () => {
    const path = join(dir, 'reopen.sqlite');
    const first = new NrjDb(path);
    const meetingId = first.createMeeting({
      startedAt: '2026-07-23T09:00:00Z',
      title: 't',
      langMode: 'ko',
    });
    first.close();
    const second = new NrjDb(path);
    expect(second.getMeeting(meetingId)?.title).toBe('t');
    second.close();
  });

  it('round-trips a meeting with attendees, end time, and summary', () => {
    const db = freshDb();
    const id = seedMeeting(db);
    db.endMeeting(id, '2026-07-23T10:30:00Z');
    db.saveSummary(id, '## Summary\n- Discussed 카카오 incubator budget');
    const row = db.getMeeting(id);
    expect(row?.ended_at).toBe('2026-07-23T10:30:00Z');
    expect(row?.lang_mode).toBe('mixed');
    expect(JSON.parse(row?.attendees_json ?? '[]')).toEqual([
      { name: '김민준', email: 'minjun@kakao.com' },
    ]);
    expect(row?.summary_md).toContain('incubator');
    db.close();
  });

  it('stores final segments ordered by time regardless of insert order', () => {
    const db = freshDb();
    const id = seedMeeting(db);
    db.insertFinalSegment(id, { tStartMs: 5000, tEndMs: 8000, speaker: 'them', text: 'second' });
    db.insertFinalSegment(id, { tStartMs: 1000, tEndMs: 4000, speaker: 'me', text: 'first' });
    const transcript = db.getTranscript(id);
    expect(transcript.map((s) => s.text)).toEqual(['first', 'second']);
    expect(transcript.map((s) => s.speaker)).toEqual(['me', 'them']);
    expect(transcript.every((s) => s.is_final === 1)).toBe(true);
    db.close();
  });

  it('rejects invalid speaker and lang_mode values at the schema level', () => {
    const db = freshDb();
    const id = seedMeeting(db);
    expect(() =>
      db.insertFinalSegment(id, {
        tStartMs: 0,
        tEndMs: 1,
        speaker: 'narrator' as never,
        text: 'x',
      }),
    ).toThrow(/CHECK/);
    expect(() =>
      db.createMeeting({ startedAt: 'now', title: 'x', langMode: 'fr' as never }),
    ).toThrow(/CHECK/);
    db.close();
  });

  it('finds Korean inside agglutinated tokens via trigram FTS', () => {
    const db = freshDb();
    const id = seedMeeting(db);
    db.insertFinalSegment(id, {
      tStartMs: 0,
      tEndMs: 1000,
      speaker: 'me',
      text: '카카오에서 런웨이 얘기했어요',
    });
    db.insertFinalSegment(id, {
      tStartMs: 1000,
      tEndMs: 2000,
      speaker: 'them',
      text: 'Revenue was up nine percent last week.',
    });
    expect(db.search('카카오').map((h) => h.source)).toEqual(['segment']);
    expect(db.search('revenue')).toHaveLength(1); // trigram is case-insensitive for ASCII
    expect(db.search('없는말')).toHaveLength(0);
    db.close();
  });

  it('falls back to LIKE for 1-2 char queries (딜런, 리즈)', () => {
    const db = freshDb();
    const id = seedMeeting(db);
    db.insertFinalSegment(id, {
      tStartMs: 0,
      tEndMs: 1000,
      speaker: 'them',
      text: '리즈가 그러는데요',
    });
    const hits = db.search('리즈');
    expect(hits).toHaveLength(1);
    expect(hits[0]?.snippet).toContain('리즈');
    db.close();
  });

  it('indexes summaries for search once saved', () => {
    const db = freshDb();
    const id = seedMeeting(db);
    db.saveSummary(id, '## Summary\n- Scafold onboarding flow reviewed');
    const hits = db.search('Scafold');
    expect(hits).toEqual([
      expect.objectContaining({ meetingId: id, source: 'summary' }),
    ]);
    // Re-saving replaces the indexed copy (no stale duplicates).
    db.saveSummary(id, '## Summary\n- totally different now');
    expect(db.search('Scafold')).toHaveLength(0);
    expect(db.search('different')).toHaveLength(1);
    db.close();
  });
});

describe('TranscriptRecorder', () => {
  it('maps channels to speakers', () => {
    expect(channelToSpeaker('mic')).toBe('me');
    expect(channelToSpeaker('system')).toBe('them');
  });

  it('persists corrected finals only, logging each substitution', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const db = freshDb();
    const id = seedMeeting(db);
    const glossary = parseGlossary('Kakao | 카카오, cacao | employer');
    const recorder = new TranscriptRecorder(db, id, glossary);

    const session = new EventEmitter<AsrSessionEvents>();
    recorder.attach(session as never);
    session.emit('segment', {
      channel: 'mic',
      text: 'we shipped the cacao integration',
      isFinal: false, // interim — must NOT persist
      tStartMs: 0,
      tEndMs: 900,
    });
    session.emit('segment', {
      channel: 'mic',
      text: 'we shipped the cacao integration',
      isFinal: true,
      tStartMs: 0,
      tEndMs: 1000,
    });
    session.emit('segment', {
      channel: 'system',
      text: '카카오 쪽에서 확인했어요',
      isFinal: true,
      tStartMs: 1000,
      tEndMs: 2000,
    });

    const transcript = db.getTranscript(id);
    expect(recorder.count).toBe(2);
    expect(transcript).toHaveLength(2);
    expect(transcript[0]).toMatchObject({
      speaker: 'me',
      text: 'we shipped the Kakao integration',
    });
    expect(transcript[1]).toMatchObject({ speaker: 'them', text: '카카오 쪽에서 확인했어요' });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('"cacao" → "Kakao"'));
    db.close();
  });
});
