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
    const response = SonioxResponse.safeParse(json);
    if (!response.success) {
      // {"finished": true} and other non-token frames land here by design.
      return;
    }
    const speech = response.data.tokens.filter((t) => !MARKER_TOKENS.has(t.text.trim()));
    this.emitTokens(speech.filter((t) => t.is_final), true);
    this.emitTokens(speech.filter((t) => !t.is_final), false);
  }

  /**
   * Tokens → one AsrSegmentEvent. Finals arrive exactly once (append-only
   * downstream); non-finals are a rolling hypothesis that replaces the
   * previous interim — same semantics as Deepgram/RTZR interims.
   */
  private emitTokens(tokens: readonly SonioxTokenT[], isFinal: boolean): void {
    if (tokens.length === 0) return;
    const text = tokens.map((t) => t.text).join('');
    if (text.trim().length === 0) return;
    const starts = tokens.map((t) => t.start_ms).filter((v): v is number => v !== undefined);
    const ends = tokens.map((t) => t.end_ms).filter((v): v is number => v !== undefined);
    if (starts.length === 0 || ends.length === 0) return; // untimed = not speech
    this.emitSegment({
      channel: this.channel,
      text: text.trim(),
      isFinal,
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
