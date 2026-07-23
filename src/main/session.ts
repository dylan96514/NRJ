// Session-layer glue. The full session manager (calendar-triggered start/
// stop, recording pill, auto-stop) arrives in P2; what lives here now is the
// piece P1 needs: TranscriptRecorder — ASR segments → glossary-corrected
// FINAL segments → SQLite, with channel→speaker mapping (the free
// channel-based diarization: mic = me, them = system).
import type { Channel } from './helper/frames.js';
import type { AsrSegmentEvent, AsrSession } from './asr/provider.js';
import { correctFinalText, type GlossaryEntry, buildCorrectionRules } from './context.js';
import type { NrjDb, Speaker } from './db.js';

export function channelToSpeaker(channel: Channel): Speaker {
  return channel === 'mic' ? 'me' : 'them';
}

export class TranscriptRecorder {
  private readonly rules: ReturnType<typeof buildCorrectionRules>;
  private persistedCount = 0;

  constructor(
    private readonly db: NrjDb,
    private readonly meetingId: number,
    glossary: readonly GlossaryEntry[],
  ) {
    this.rules = buildCorrectionRules(glossary);
  }

  /** Subscribe to a session. Finals are corrected + persisted; interims are for the live view only. */
  attach(session: AsrSession): void {
    session.on('segment', (segment) => this.onSegment(segment));
  }

  onSegment(segment: AsrSegmentEvent): void {
    if (!segment.isFinal) return;
    const { text, substitutions } = correctFinalText(segment.text, this.rules);
    for (const sub of substitutions) {
      // Hard problem #8: every substitution is logged, none happen silently.
      console.log(
        `[glossary-correction] meeting=${this.meetingId} "${sub.from}" → "${sub.to}" (${sub.term})`,
      );
    }
    this.db.insertFinalSegment(this.meetingId, {
      tStartMs: segment.tStartMs,
      tEndMs: segment.tEndMs,
      speaker: channelToSpeaker(segment.channel),
      text,
    });
    this.persistedCount += 1;
  }

  get count(): number {
    return this.persistedCount;
  }
}
