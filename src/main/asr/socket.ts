// Per-channel reconnecting ASR socket — the shared machinery under every
// provider (one instance per channel keeps speaker attribution free):
//
// - Reconnect with exponential backoff + jitter on socket loss. Unlimited
//   attempts until stop(); auth/config rejections (401/403/400) are fatal.
// - NEVER lose captured audio: while disconnected, incoming PCM buffers
//   (bounded); on reconnect it drains first, so the provider hears a
//   contiguous stream. Audio that overflows the bound or can never be
//   re-streamed is recorded in `gaps` for post-meeting batch re-transcription
//   — dropped, but never silently.
// - Meeting-time accounting: providers timestamp relative to the audio THEY
//   received on THIS socket, which resets to 0 every reconnect. Each socket
//   gets a meeting-time base (the meeting-ms of the first byte sent on it);
//   subclasses map provider offsets through toMeetingMs().
import { Buffer } from 'node:buffer';
import WebSocket from 'ws';

import { BYTES_PER_SECOND, type Channel } from '../helper/frames.js';
import type { AsrGap, AsrSegmentEvent, AsrSessionStatus } from './provider.js';

const BYTES_PER_MS = BYTES_PER_SECOND / 1000; // 32 (16kHz mono s16le)

/**
 * Thrown from buildUrl()/buildHeaders() when retrying can never succeed
 * (e.g. the provider rejected our credentials). Anything else thrown there
 * is treated as transient and retried with backoff.
 */
export class FatalSocketError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FatalSocketError';
  }
}

export interface ChannelSocketCallbacks {
  onSegment(event: AsrSegmentEvent): void;
  onStatus(status: AsrSessionStatus): void;
  /** Session-fatal for this channel (auth rejected, bad config). No retry. */
  onFatal(error: Error): void;
}

export interface ChannelSocketOptions {
  channel: Channel;
  callbacks: ChannelSocketCallbacks;
  /** First backoff delay; doubles per attempt. Default 500ms. */
  backoffBaseMs?: number;
  /** Backoff ceiling. Default 15s. */
  backoffCapMs?: number;
  /** Disconnected-audio buffer bound. Default 5 minutes. */
  maxBufferedMs?: number;
  /** How long stop() waits for the provider to flush finals. Default 5s. */
  stopFlushTimeoutMs?: number;
}

interface PendingChunk {
  pcm: Buffer;
  tStartMs: number;
  tEndMs: number;
}

export abstract class ChannelSocket {
  protected readonly channel: Channel;
  private readonly callbacks: ChannelSocketCallbacks;
  private readonly backoffBaseMs: number;
  private readonly backoffCapMs: number;
  private readonly maxBufferedMs: number;
  private readonly stopFlushTimeoutMs: number;

  private ws: WebSocket | null = null;
  private connected = false;
  private attempt = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private stopping = false;
  private failed = false;
  private stopPromise: Promise<void> | null = null;

  /** Total audio ingested from capture, in meeting-ms. */
  private ingestMs = 0;
  /** Meeting-ms of the first byte sent on the current socket. */
  private socketBaseMs = 0;
  private pending: PendingChunk[] = [];
  private pendingBytes = 0;
  private readonly gapList: AsrGap[] = [];

  constructor(options: ChannelSocketOptions) {
    this.channel = options.channel;
    this.callbacks = options.callbacks;
    this.backoffBaseMs = options.backoffBaseMs ?? 500;
    this.backoffCapMs = options.backoffCapMs ?? 15_000;
    this.maxBufferedMs = options.maxBufferedMs ?? 5 * 60_000;
    this.stopFlushTimeoutMs = options.stopFlushTimeoutMs ?? 5_000;
  }

  // --- protocol hooks -------------------------------------------------------
  /** May be async (e.g. a token fetch). Throw FatalSocketError to abort for good. */
  protected abstract buildUrl(): string | Promise<string>;
  protected abstract buildHeaders(): Record<string, string> | Promise<Record<string, string>>;
  /** Text messages to send right after the socket opens (e.g. a config frame). */
  protected openingMessages(): readonly string[] {
    return [];
  }
  /** Message asking the provider to flush remaining finals and close. */
  protected closingMessage(): string | null {
    return null;
  }
  /** Handle one provider text message. Use toMeetingMs()/emitSegment(). */
  protected abstract handleMessage(raw: string): void;

  // --- helpers for subclasses ----------------------------------------------
  /** Map a provider timestamp (ms relative to this socket's audio) to meeting-ms. */
  protected toMeetingMs(socketRelativeMs: number): number {
    return Math.round(this.socketBaseMs + socketRelativeMs);
  }

  protected emitSegment(event: AsrSegmentEvent): void {
    this.callbacks.onSegment(event);
  }

  /**
   * Tear down the current socket and let the normal reconnect path bring up a
   * fresh one (e.g. a provider's max-session-duration was hit). Audio flowing
   * in meanwhile buffers as usual — nothing is lost across the rollover.
   */
  protected resetConnection(): void {
    if (this.stopping || this.failed) return;
    this.ws?.terminate(); // 'close' fires → scheduleReconnect
  }

  protected fatal(error: Error): void {
    if (this.failed || this.stopping) return;
    this.failed = true;
    this.clearReconnect();
    this.ws?.terminate();
    this.ws = null;
    this.connected = false;
    // Everything buffered — and everything still to come — is unrecoverable live.
    for (const chunk of this.pending) this.recordGap(chunk.tStartMs, chunk.tEndMs);
    this.pending = [];
    this.pendingBytes = 0;
    this.callbacks.onStatus({ state: 'failed', channel: this.channel, reason: error.message });
    this.callbacks.onFatal(error);
  }

  // --- lifecycle ------------------------------------------------------------
  start(): void {
    this.connect();
  }

  sendAudio(pcm: Buffer): void {
    if (pcm.length === 0) return;
    const tStartMs = this.ingestMs;
    const durationMs = pcm.length / BYTES_PER_MS;
    this.ingestMs += durationMs;
    if (this.stopping) return; // post-stop audio is the caller's bug; drop quietly
    if (this.failed) {
      this.recordGap(tStartMs, this.ingestMs);
      return;
    }
    if (this.connected && this.ws !== null) {
      this.ws.send(pcm);
      return;
    }
    this.pending.push({ pcm, tStartMs, tEndMs: this.ingestMs });
    this.pendingBytes += pcm.length;
    const maxBytes = this.maxBufferedMs * BYTES_PER_MS;
    while (this.pendingBytes > maxBytes && this.pending.length > 0) {
      const dropped = this.pending.shift();
      if (dropped === undefined) break;
      this.pendingBytes -= dropped.pcm.length;
      this.recordGap(dropped.tStartMs, dropped.tEndMs);
    }
  }

  get gaps(): readonly AsrGap[] {
    return this.gapList;
  }

  async stop(): Promise<void> {
    this.stopPromise ??= this.doStop();
    return this.stopPromise;
  }

  private async doStop(): Promise<void> {
    this.stopping = true;
    this.clearReconnect();
    // Whatever never reached a socket can only be batch re-transcribed later.
    for (const chunk of this.pending) this.recordGap(chunk.tStartMs, chunk.tEndMs);
    this.pending = [];
    this.pendingBytes = 0;
    const ws = this.ws;
    if (ws === null || (!this.connected && ws.readyState !== WebSocket.OPEN)) {
      ws?.terminate();
      this.ws = null;
      return;
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        ws.terminate();
        resolve();
      }, this.stopFlushTimeoutMs);
      ws.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
      const closing = this.closingMessage();
      if (closing !== null) {
        ws.send(closing); // provider flushes remaining finals, then closes
      } else {
        ws.close();
      }
    });
    this.ws = null;
    this.connected = false;
  }

  // --- connection machinery -------------------------------------------------
  private connect(): void {
    if (this.stopping || this.failed) return;
    this.callbacks.onStatus(
      this.attempt === 0
        ? { state: 'connecting', channel: this.channel }
        : { state: 'reconnecting', channel: this.channel, attempt: this.attempt },
    );
    void this.openSocket();
  }

  private async openSocket(): Promise<void> {
    let url: string;
    let headers: Record<string, string>;
    try {
      url = await this.buildUrl();
      headers = await this.buildHeaders();
    } catch (error) {
      if (this.stopping || this.failed) return;
      if (error instanceof FatalSocketError) {
        this.fatal(error);
      } else {
        this.scheduleReconnect(); // transient (network, 5xx) — retry with backoff
      }
      return;
    }
    if (this.stopping || this.failed) return;
    const ws = new WebSocket(url, { headers });
    this.ws = ws;

    ws.on('open', () => {
      if (this.stopping) return;
      this.attempt = 0;
      for (const message of this.openingMessages()) ws.send(message);
      // Base BEFORE draining: provider time 0 = first byte it hears on this socket.
      this.socketBaseMs = this.pending.length > 0 ? (this.pending[0]?.tStartMs ?? this.ingestMs) : this.ingestMs;
      for (const chunk of this.pending) ws.send(chunk.pcm);
      this.pending = [];
      this.pendingBytes = 0;
      this.connected = true;
      this.callbacks.onStatus({ state: 'connected', channel: this.channel });
    });

    ws.on('message', (data) => {
      if (this.stopping && this.ws !== ws) return;
      this.handleMessage(typeof data === 'string' ? data : data.toString('utf8'));
    });

    ws.on('unexpected-response', (_req, res) => {
      const status = res.statusCode ?? 0;
      if (status === 400 || status === 401 || status === 403) {
        this.fatal(new Error(`${this.constructor.name} rejected the connection: HTTP ${status}`));
      } else {
        ws.terminate(); // surfaces as 'close' → normal retry path
      }
    });

    ws.on('error', () => {
      // 'close' always follows; retry is handled there.
    });

    ws.on('close', () => {
      if (this.ws !== ws) return;
      this.connected = false;
      this.ws = null;
      if (this.stopping || this.failed) return;
      this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    this.attempt += 1;
    const backoff = Math.min(this.backoffCapMs, this.backoffBaseMs * 2 ** (this.attempt - 1));
    const jitter = Math.random() * 0.25 * backoff;
    this.reconnectTimer = setTimeout(() => this.connect(), backoff + jitter);
  }

  private clearReconnect(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private recordGap(tStartMs: number, tEndMs: number): void {
    const last = this.gapList.at(-1);
    if (last !== undefined && Math.abs(last.tEndMs - tStartMs) < 1) {
      // Contiguous with the previous gap — coalesce so the re-transcription
      // offer is "one 40s stretch", not four hundred 100ms slivers.
      this.gapList[this.gapList.length - 1] = { ...last, tEndMs };
    } else {
      this.gapList.push({ channel: this.channel, tStartMs, tEndMs });
    }
  }
}
