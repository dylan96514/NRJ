// RTZR (Return Zero / VITO) streaming provider — Korean mode, and the MANUAL
// fallback for mixed mode (Soniox won D1 and owns mixed-mode routing).
// Protocol (developers.rtzr.ai): JWT from POST /v1/authenticate (form-encoded
// client_id/client_secret, expire_at unix-seconds), then one WebSocket per
// channel at /v1/transcribe:streaming with Bearer auth; binary PCM in, JSON
// results out ({seq, start_at, duration, final, alternatives}, ms from stream
// start); text "EOS" asks the server to flush finals and close.
// Output policy: use_punctuation=true, use_itn=true (Dylan's call 2026-07-23:
// digits everywhere — his own reference scripts write numbers as digits),
// disfluency/profanity filters off.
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
import { ChannelSocket, FatalSocketError, type ChannelSocketCallbacks } from './socket.js';

export const RTZR_AUTH_URL = 'https://openapi.vito.ai/v1/authenticate';
export const RTZR_WS_URL = 'wss://openapi.vito.ai/v1/transcribe:streaming';

export interface RtzrProviderOptions {
  clientId: string;
  clientSecret: string;
  /** Overrides for tests (local mock servers). */
  authUrl?: string;
  baseUrl?: string;
  backoffBaseMs?: number;
  backoffCapMs?: number;
  maxBufferedMs?: number;
  stopFlushTimeoutMs?: number;
}

/**
 * RTZR keyword constraints (documented limits): Korean phonetics, ≤20 chars,
 * max 100 keywords; ','/':' are the wire syntax so terms containing them are
 * unusable. Invalid terms are skipped with a warning — a rejected connection
 * (H0001) would take the whole channel down, which is worse than one unboosted
 * term. context.ts (P1-6) feeds this the glossary's Korean alt-spellings.
 */
export function sanitizeRtzrKeywords(terms: readonly string[]): string[] {
  const valid: string[] = [];
  for (const raw of terms) {
    const term = raw.trim();
    if (term.length === 0) continue;
    if (term.length > 20 || /[,:]/.test(term) || !/[가-힣]/.test(term)) {
      console.warn(
        `[rtzr] keyword skipped (must be Korean phonetics, ≤20 chars, no ','/':'): "${term}"`,
      );
      continue;
    }
    if (valid.length === 100) {
      console.warn(`[rtzr] keyword limit (100) reached; skipping "${term}" and the rest`);
      break;
    }
    valid.push(term);
  }
  return valid;
}

const TokenResponse = z.looseObject({
  access_token: z.string().min(1),
  expire_at: z.number(), // unix seconds
});

/** One cached JWT shared by both channel sockets; refreshes 60s before expiry. */
export class RtzrAuth {
  private token: { value: string; expireAtMs: number } | null = null;
  private inflight: Promise<string> | null = null;

  constructor(
    private readonly clientId: string,
    private readonly clientSecret: string,
    private readonly authUrl: string = RTZR_AUTH_URL,
  ) {}

  async getToken(): Promise<string> {
    if (this.token !== null && Date.now() < this.token.expireAtMs - 60_000) {
      return this.token.value;
    }
    this.inflight ??= this.fetchToken().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async fetchToken(): Promise<string> {
    const response = await fetch(this.authUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: this.clientId,
        client_secret: this.clientSecret,
      }).toString(),
    });
    if (response.status === 400 || response.status === 401 || response.status === 403) {
      throw new FatalSocketError(`RTZR authenticate rejected credentials: HTTP ${response.status}`);
    }
    if (!response.ok) {
      throw new Error(`RTZR authenticate failed: HTTP ${response.status}`); // transient → retry
    }
    const parsed = TokenResponse.parse(await response.json());
    this.token = { value: parsed.access_token, expireAtMs: parsed.expire_at * 1000 };
    return parsed.access_token;
  }
}

const RtzrResult = z.looseObject({
  start_at: z.number(), // ms relative to audio sent on THIS socket
  duration: z.number(),
  final: z.boolean(),
  alternatives: z.array(z.looseObject({ text: z.string() })).min(1),
});

class RtzrChannelSocket extends ChannelSocket {
  constructor(
    private readonly provider: RtzrProviderOptions,
    private readonly auth: RtzrAuth,
    private readonly keywords: readonly string[],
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
    const url = new URL(this.provider.baseUrl ?? RTZR_WS_URL);
    url.searchParams.set('sample_rate', '16000');
    url.searchParams.set('encoding', 'LINEAR16');
    url.searchParams.set('model_name', 'sommers_ko');
    url.searchParams.set('use_itn', 'true');
    url.searchParams.set('use_punctuation', 'true');
    url.searchParams.set('use_disfluency_filter', 'false');
    if (this.keywords.length > 0) url.searchParams.set('keywords', this.keywords.join(','));
    return url.toString();
  }

  protected async buildHeaders(): Promise<Record<string, string>> {
    return { Authorization: `Bearer ${await this.auth.getToken()}` };
  }

  protected override closingMessage(): string {
    return 'EOS';
  }

  protected handleMessage(raw: string): void {
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      console.warn(`[rtzr:${this.channel}] non-JSON message ignored: ${raw.slice(0, 120)}`);
      return;
    }
    const result = RtzrResult.safeParse(json);
    if (!result.success) {
      console.warn(`[rtzr:${this.channel}] unrecognized message ignored: ${raw.slice(0, 200)}`);
      return;
    }
    const text = result.data.alternatives[0]?.text ?? '';
    if (text.length === 0) return;
    this.emitSegment({
      channel: this.channel,
      text,
      isFinal: result.data.final,
      tStartMs: this.toMeetingMs(result.data.start_at),
      tEndMs: this.toMeetingMs(result.data.start_at + result.data.duration),
    });
  }
}

class RtzrSession extends EventEmitter<AsrSessionEvents> implements AsrSession {
  private readonly sockets: Record<Channel, RtzrChannelSocket>;
  private fatalEmitted = false;

  constructor(options: RtzrProviderOptions, config: AsrProviderConfig) {
    super();
    const auth = new RtzrAuth(options.clientId, options.clientSecret, options.authUrl);
    const keywords = sanitizeRtzrKeywords(config.glossaryTerms ?? []);
    const callbacks = (channel: Channel): ChannelSocketCallbacks => ({
      onSegment: (event) => this.emit('segment', event),
      onStatus: (status) => this.emit('status', status),
      onFatal: (error) => {
        if (this.fatalEmitted) return;
        this.fatalEmitted = true;
        this.emit('error', new Error(`rtzr ${channel}: ${error.message}`));
      },
    });
    this.sockets = {
      mic: new RtzrChannelSocket(options, auth, keywords, 'mic', callbacks('mic')),
      system: new RtzrChannelSocket(options, auth, keywords, 'system', callbacks('system')),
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

export class RtzrProvider implements AsrProvider {
  readonly name = 'rtzr';

  constructor(private readonly options: RtzrProviderOptions) {}

  /** ko natively; mixed accepted as the MANUAL fallback (Soniox owns mixed routing per D1). */
  supports(langMode: LangMode): boolean {
    return langMode === 'ko' || langMode === 'mixed';
  }

  start(config: AsrProviderConfig): Promise<AsrSession> {
    if (!this.supports(config.langMode)) {
      return Promise.reject(
        new Error(`rtzr is routed for 'ko'/'mixed' only (got '${config.langMode}')`),
      );
    }
    return Promise.resolve(new RtzrSession(this.options, config));
  }
}
