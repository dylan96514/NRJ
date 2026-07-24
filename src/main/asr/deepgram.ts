// Deepgram streaming provider — English mode (nova-3). One WebSocket per
// channel (mic, system) on wss://api.deepgram.com/v1/listen; auth is the
// `Authorization: Token <key>` header; PCM goes over the socket as binary
// frames; results arrive as JSON `Results` messages (Zod-validated).
// Output policy: punctuate=true, numerals=true (Dylan's call 2026-07-23:
// digits everywhere); smart_format stays OFF (broader rewriting than digits).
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

export const DEEPGRAM_URL = 'wss://api.deepgram.com/v1/listen';

export interface DeepgramProviderOptions {
  apiKey: string;
  /** Override for tests (local mock server). */
  baseUrl?: string;
  backoffBaseMs?: number;
  backoffCapMs?: number;
  maxBufferedMs?: number;
  stopFlushTimeoutMs?: number;
}

/**
 * nova-3 keyterm limits (developers.deepgram.com/docs/keyterm): up to 100
 * terms. This provider runs the `en` model, so Hangul-only glossary terms are
 * dropped silently — that's routine for a bilingual glossary, not an error.
 */
export function sanitizeDeepgramKeyterms(terms: readonly string[]): string[] {
  const valid: string[] = [];
  for (const raw of terms) {
    const term = raw.trim();
    if (term.length === 0 || !/[A-Za-z]/.test(term)) continue;
    if (valid.length === 100) {
      console.warn(`[deepgram] keyterm limit (100) reached; skipping "${term}" and the rest`);
      break;
    }
    valid.push(term);
  }
  return valid;
}

// Results per https://developers.deepgram.com/reference/speech-to-text/listen-streaming
const ResultsMessage = z.looseObject({
  type: z.literal('Results'),
  start: z.number(), // seconds, relative to audio sent on THIS socket
  duration: z.number(),
  is_final: z.boolean(),
  channel: z.looseObject({
    alternatives: z.array(z.looseObject({ transcript: z.string() })).min(1),
  }),
});

const AnyMessage = z.looseObject({ type: z.string() });

/** Message types we knowingly ignore (not transcription content). */
const IGNORED_TYPES = new Set(['Metadata', 'UtteranceEnd', 'SpeechStarted']);

class DeepgramChannelSocket extends ChannelSocket {
  constructor(
    private readonly provider: DeepgramProviderOptions,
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
    const url = new URL(this.provider.baseUrl ?? DEEPGRAM_URL);
    url.searchParams.set('model', 'nova-3');
    url.searchParams.set('language', 'en');
    url.searchParams.set('encoding', 'linear16');
    url.searchParams.set('sample_rate', '16000');
    url.searchParams.set('channels', '1');
    url.searchParams.set('interim_results', 'true');
    url.searchParams.set('punctuate', 'true');
    url.searchParams.set('numerals', 'true');
    for (const term of this.config.glossaryTerms ?? []) {
      url.searchParams.append('keyterm', term);
    }
    return url.toString();
  }

  protected buildHeaders(): Record<string, string> {
    return { Authorization: `Token ${this.provider.apiKey}` };
  }

  protected override closingMessage(): string {
    return JSON.stringify({ type: 'CloseStream' });
  }

  protected handleMessage(raw: string): void {
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      console.warn(`[deepgram:${this.channel}] non-JSON message ignored: ${raw.slice(0, 120)}`);
      return;
    }
    const results = ResultsMessage.safeParse(json);
    if (results.success) {
      const transcript = results.data.channel.alternatives[0]?.transcript ?? '';
      if (transcript.length === 0) return; // silence produces empty interims
      this.emitSegment({
        channel: this.channel,
        text: transcript,
        isFinal: results.data.is_final,
        tStartMs: this.toMeetingMs(results.data.start * 1000),
        tEndMs: this.toMeetingMs((results.data.start + results.data.duration) * 1000),
      });
      return;
    }
    const any = AnyMessage.safeParse(json);
    if (any.success && IGNORED_TYPES.has(any.data.type)) return;
    // Malformed content is a provider bug, not a meeting-ending event: log, drop.
    console.warn(`[deepgram:${this.channel}] unrecognized message ignored: ${raw.slice(0, 200)}`);
  }
}

class DeepgramSession extends EventEmitter<AsrSessionEvents> implements AsrSession {
  private readonly sockets: Record<Channel, DeepgramChannelSocket>;
  private fatalEmitted = false;

  constructor(options: DeepgramProviderOptions, rawConfig: AsrProviderConfig) {
    super();
    const config: AsrProviderConfig = {
      ...rawConfig,
      glossaryTerms: sanitizeDeepgramKeyterms(rawConfig.glossaryTerms ?? []),
    };
    const callbacks = (channel: Channel): ChannelSocketCallbacks => ({
      onSegment: (event) => this.emit('segment', event),
      onStatus: (status) => this.emit('status', status),
      onFatal: (error) => {
        // One channel failing fatally (auth/config) means the other will too —
        // report once. Capture keeps recording regardless; gaps cover the rest.
        if (this.fatalEmitted) return;
        this.fatalEmitted = true;
        this.emit('error', new Error(`deepgram ${channel}: ${error.message}`));
      },
    });
    this.sockets = {
      mic: new DeepgramChannelSocket(options, config, 'mic', callbacks('mic')),
      system: new DeepgramChannelSocket(options, config, 'system', callbacks('system')),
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

export class DeepgramProvider implements AsrProvider {
  readonly name = 'deepgram';

  constructor(private readonly options: DeepgramProviderOptions) {}

  supports(langMode: LangMode): boolean {
    return langMode === 'en';
  }

  start(config: AsrProviderConfig): Promise<AsrSession> {
    if (!this.supports(config.langMode)) {
      return Promise.reject(
        new Error(`deepgram is routed for 'en' only (got '${config.langMode}') — see CLAUDE.md`),
      );
    }
    return Promise.resolve(new DeepgramSession(this.options, config));
  }
}
