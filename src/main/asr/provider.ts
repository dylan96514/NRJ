// The one interface all ASR providers implement (CLAUDE.md locked decision):
// rtzr.ts (ko), deepgram.ts (en), soniox.ts (mixed candidate). Swapping
// providers must never touch anything outside asr/.
//
// Contract notes that BIND every implementation (not later hardening):
// - One socket per channel (mic, system) so speaker attribution stays free.
// - Reconnect with backoff on socket loss. While disconnected, the session
//   emits status 'reconnecting'; audio keeps flowing IN via sendAudio and the
//   implementation buffers or journals it — captured audio is NEVER lost. If
//   the gap can't be re-streamed, the session reports it via `gaps` so the
//   caller can offer batch re-transcription afterwards.
// - All provider wire payloads are Zod-validated before use.
import type { EventEmitter } from 'node:events';

import type { Channel } from '../helper/frames.js';

export type LangMode = 'ko' | 'en' | 'mixed';

/** One hypothesis/final from a provider, channel-tagged for speaker attribution. */
export interface AsrSegmentEvent {
  channel: Channel;
  /** Verbatim text in whichever language was spoken. Never translated. */
  text: string;
  /** Finals are persisted; partials only update the live view. */
  isFinal: boolean;
  /** Milliseconds relative to the start of that channel's audio stream. */
  tStartMs: number;
  tEndMs: number;
}

export type AsrSessionStatus =
  | { state: 'connecting'; channel: Channel }
  | { state: 'connected'; channel: Channel }
  | { state: 'reconnecting'; channel: Channel; attempt: number }
  | { state: 'failed'; channel: Channel; reason: string };

/** A stretch of audio that streamed while the socket was down and could not be recovered. */
export interface AsrGap {
  channel: Channel;
  tStartMs: number;
  tEndMs: number;
}

export interface AsrSessionEvents {
  segment: [AsrSegmentEvent];
  status: [AsrSessionStatus];
  /** Fatal, session-level (e.g. auth rejected). Socket-level errors reconnect instead. */
  error: [Error];
  [key: string]: unknown[];
}

export interface AsrSession extends EventEmitter<AsrSessionEvents> {
  /** Feed 16kHz mono s16le PCM. Must be safe to call in ANY connection state. */
  sendAudio(channel: Channel, pcm: Buffer): void;
  /** Flush pending audio, wait for remaining finals, close sockets. Idempotent. */
  stop(): Promise<void>;
  /** Unrecoverable audio stretches (for post-meeting batch re-transcription). */
  readonly gaps: readonly AsrGap[];
}

export interface AsrProviderConfig {
  langMode: LangMode;
  /** Glossary terms for keyword boosting (wired in P1-6; providers may ignore). */
  glossaryTerms?: readonly string[];
}

export interface AsrProvider {
  readonly name: string;
  /** Which language modes this provider is routed for (see CLAUDE.md table). */
  supports(langMode: LangMode): boolean;
  start(config: AsrProviderConfig): Promise<AsrSession>;
}
