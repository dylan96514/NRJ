// Soniox streaming provider — the MIXED-mode (KR↔EN code-switching)
// candidate. Whether it earns mixed mode is bake-off decision D1; until then
// rtzr `ko` remains the fallback. Protocol (soniox.com/docs): single WS at
// stt-rt.soniox.com, auth + config as the FIRST text message (api_key, model
// stt-rt-v5, audio_format pcm_s16le, language_hints, context.terms for
// boosting), binary PCM after; responses carry a token stream where finals
// arrive exactly once and non-finals are re-sent until they stabilize; an
// empty frame asks the server to flush ({"finished": true}) and close.
// Session cap: 300 min audio per connection → 413 error, handled as a
// seamless rollover (reconnect + buffered audio), not a failure.
import { EventEmitter } from 'node:events';
import { Buffer } from 'node:buffer';
import { z } from 'zod';

import type { Channel } from '../helper/frames.js';
import type {
  AsrGap,
  AsrProvider,
  AsrProviderConfig,
  AsrSession,
  AsrSessionEvents,
  LangMode,
} from './provider.js';
import { ChannelSocket, type ChannelSocketCallbacks } from './socket.js';

export const SONIOX_URL = 'wss://stt-rt.soniox.com/transcribe-websocket';
export const SONIOX_MODEL = 'stt-rt-v5';

/** context.terms budget is ~10k chars total (8k tokens) — stay well under. */
const MAX_CONTEXT_CHARS = 8000;

export interface SonioxProviderOptions {
  apiKey: string;
  /** Override for tests (local mock server). */
  baseUrl?: string;
  model?: string;
  backoffBaseMs?: number;
  backoffCapMs?: number;
  maxBufferedMs?: number;
  stopFlushTimeoutMs?: number;
}

const SonioxToken = z.looseObject({
  text: z.string(),
  start_ms: z.number().optional(),
  end_ms: z.number().optional(),
  is_final: z.boolean(),
});
type SonioxTokenT = z.infer<typeof SonioxToken>;

const SonioxResponse = z.looseObject({
  tokens: z.array(SonioxToken),
});

const SonioxError = z.looseObject({
  error_code: z.number(),
  error_message: z.string().optional(),
});

const SonioxFinished = z.looseObject({ finished: z.literal(true) });

const FATAL_ERROR_CODES = new Set([400, 401, 402]); // bad config / auth / billing
/** Endpoint-detection markers, not speech. We don't enable them, but be safe. */
const MARKER_TOKENS = new Set(['<end>', '<fin>']);

class SonioxChannelSocket extends ChannelSocket {
  constructor(
    private readonly provider: SonioxProviderOptions,
    private readonly config: AsrProviderConfig,
    channel: Channel,
    callbacks: ChannelSocketCallbacks,
  ) {
    super({
      channel,
      callbacks,
      backoffBaseMs: provider.backoffBaseMs,
      backoffCapMs: provider.backoffCapMs,
      maxBufferedMs: provider.maxBufferedMs,
      stopFlushTimeoutMs: provider.stopFlushTimeoutMs,
    });
  }

  protected buildUrl(): string {
    return this.provider.baseUrl ?? SONIOX_URL;
  }

  protected buildHeaders(): Record<string, string> {
    return {}; // auth rides in the config message
  }

  protected override openingMessages(): readonly string[] {
    const terms: string[] = [];
    let budget = MAX_CONTEXT_CHARS;
    for (const term of this.config.glossaryTerms ?? []) {
      if (term.length === 0) continue;
      if (term.length > budget) {
        console.warn(`[soniox:${this.channel}] context budget reached; dropping "${term}"+rest`);
        break;
      }
      terms.push(term);
      budget -= term.length;
    }
    return [
      JSON.stringify({
        api_key: this.provider.apiKey,
        model: this.provider.model ?? SONIOX_MODEL,
        audio_format: 'pcm_s16le',
        sample_rate: 16000,
        num_channels: 1,
        language_hints: ['ko', 'en'],
        ...(terms.length > 0 ? { context: { terms } } : {}),
      }),
    ];
  }

  protected override closingMessage(): string {
    return ''; // empty frame = flush finals, send {"finished": true}, close
  }

  protected handleMessage(raw: string): void {
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      console.warn(`[soniox:${this.channel}] non-JSON message ignored: ${raw.slice(0, 120)}`);
      return;
    }
    const error = SonioxError.safeParse(json);
    if (error.success) {
      const { error_code, error_message } = error.data;
      if (FATAL_ERROR_CODES.has(error_code)) {
        this.fatal(new Error(`soniox error ${error_code}: ${error_message ?? 'unknown'}`));
      } else {
        // 413 = 300-min session cap; 429/5xx = transient. Roll the socket over;
        // audio buffers through the gapless reconnect.
        console.warn(
          `[soniox:${this.channel}] error ${error_code} (${error_message ?? '?'}) — rolling socket over`,
        );
        this.resetConnection();
      }
      return;
    }
    if (SonioxFinished.safeParse(json).success) {
      this.flushFinalCarry(); // stream over — the held-back word can't complete further
      return;
    }
    const response = SonioxResponse.safeParse(json);
    if (!response.success) {
      return; // other non-token frames are fine to ignore
    }
    const speech = response.data.tokens.filter((t) => !MARKER_TOKENS.has(t.text.trim()));
    this.emitFinalBatch(speech.filter((t) => t.is_final));
    this.emitInterim(speech.filter((t) => !t.is_final));
  }

  /**
   * Soniox spacing semantics: a token with a leading space starts a new word;
   * without one it CONTINUES the previous token's word — and a final batch
   * can end mid-word ("convers" now, "ion" in the next batch). Emitting
   * batches verbatim would scatter bogus spaces through the transcript, so
   * the trailing partial word is held back and prepended to the next batch
   * (flushed on the finished frame, or by the safety valve). Timestamps for a
   * carried word are approximated by its originating batch — segment-level
   * seek tolerance, not word-level.
   */
  private finalCarry: { text: string; tStartMs: number; tEndMs: number } | null = null;

  private emitFinalBatch(tokens: readonly SonioxTokenT[]): void {
    if (tokens.length === 0) return;
    const batchText = tokens.map((t) => t.text).join('');
    if (batchText.length === 0) return;
    const starts = tokens.map((t) => t.start_ms).filter((v): v is number => v !== undefined);
    const ends = tokens.map((t) => t.end_ms).filter((v): v is number => v !== undefined);
    if (starts.length === 0 || ends.length === 0) return; // untimed = not speech
    const tStartMs = this.finalCarry?.tStartMs ?? this.toMeetingMs(Math.min(...starts));
    const tEndMs = this.toMeetingMs(Math.max(...ends));
    const text = (this.finalCarry?.text ?? '') + batchText;
    this.finalCarry = null;

    let emitText = text;
    let carryText = '';
    if (!/\s$/.test(text)) {
      const match = /^([\s\S]*\s)(\S+)$/.exec(text);
      if (match !== null) {
        emitText = match[1] ?? '';
        carryText = match[2] ?? '';
      } else {
        emitText = ''; // single in-flight word — hold all of it
        carryText = text;
      }
    }
    if (carryText.length > 60) {
      // Safety valve: pathological no-whitespace stream — emit rather than hoard.
      emitText = text;
      carryText = '';
    }
    if (carryText.length > 0) this.finalCarry = { text: carryText, tStartMs, tEndMs };
    const trimmed = emitText.trim();
    if (trimmed.length === 0) return;
    this.emitSegment({ channel: this.channel, text: trimmed, isFinal: true, tStartMs, tEndMs });
  }

  private flushFinalCarry(): void {
    const carry = this.finalCarry;
    this.finalCarry = null;
    if (carry === null || carry.text.trim().length === 0) return;
    this.emitSegment({
      channel: this.channel,
      text: carry.text.trim(),
      isFinal: true,
      tStartMs: carry.tStartMs,
      tEndMs: carry.tEndMs,
    });
  }

  /** Non-finals are a rolling hypothesis replacing the previous interim. */
  private emitInterim(tokens: readonly SonioxTokenT[]): void {
    if (tokens.length === 0) return;
    const text = tokens.map((t) => t.text).join('').trim();
    if (text.length === 0) return;
    const starts = tokens.map((t) => t.start_ms).filter((v): v is number => v !== undefined);
    const ends = tokens.map((t) => t.end_ms).filter((v): v is number => v !== undefined);
    if (starts.length === 0 || ends.length === 0) return;
    this.emitSegment({
      channel: this.channel,
      text,
      isFinal: false,
      tStartMs: this.toMeetingMs(Math.min(...starts)),
      tEndMs: this.toMeetingMs(Math.max(...ends)),
    });
  }
}

class SonioxSession extends EventEmitter<AsrSessionEvents> implements AsrSession {
  private readonly sockets: Record<Channel, SonioxChannelSocket>;
  private fatalEmitted = false;

  constructor(options: SonioxProviderOptions, config: AsrProviderConfig) {
    super();
    const callbacks = (channel: Channel): ChannelSocketCallbacks => ({
      onSegment: (event) => this.emit('segment', event),
      onStatus: (status) => this.emit('status', status),
      onFatal: (error) => {
        if (this.fatalEmitted) return;
        this.fatalEmitted = true;
        this.emit('error', new Error(`soniox ${channel}: ${error.message}`));
      },
    });
    this.sockets = {
      mic: new SonioxChannelSocket(options, config, 'mic', callbacks('mic')),
      system: new SonioxChannelSocket(options, config, 'system', callbacks('system')),
    };
    this.sockets.mic.start();
    this.sockets.system.start();
  }

  sendAudio(channel: Channel, pcm: Buffer): void {
    this.sockets[channel].sendAudio(pcm);
  }

  async stop(): Promise<void> {
    await Promise.all([this.sockets.mic.stop(), this.sockets.system.stop()]);
  }

  get gaps(): readonly AsrGap[] {
    return [...this.sockets.mic.gaps, ...this.sockets.system.gaps];
  }
}

export class SonioxProvider implements AsrProvider {
  readonly name = 'soniox';

  constructor(private readonly options: SonioxProviderOptions) {}

  /** Mixed-mode candidate only (decision D1) — ko/en have dedicated providers. */
  supports(langMode: LangMode): boolean {
    return langMode === 'mixed';
  }

  start(config: AsrProviderConfig): Promise<AsrSession> {
    if (!this.supports(config.langMode)) {
      return Promise.reject(
        new Error(`soniox is routed for 'mixed' only (got '${config.langMode}')`),
      );
    }
    return Promise.resolve(new SonioxSession(this.options, config));
  }
}
