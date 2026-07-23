// Incremental parser for the audio-capture helper's framed PCM stream.
// Wire format (FrameCodec.swift): [1 byte channel tag][UInt32 little-endian
// payload length][payload], payload = 16kHz mono s16le PCM. Validation rules
// are ported from scripts/verify-p0-smoke.mjs — the two must stay in sync.
import { Buffer } from 'node:buffer';

export const HEADER_SIZE = 5;
export const MAX_PAYLOAD_BYTES = 1_000_000;
export const SAMPLE_RATE = 16_000;
export const BYTES_PER_SECOND = SAMPLE_RATE * 2; // s16le mono

export type Channel = 'mic' | 'system';

const CHANNEL_BY_TAG: ReadonlyMap<number, Channel> = new Map([
  [0x01, 'mic'],
  [0x02, 'system'],
]);

export interface PcmFrame {
  channel: Channel;
  /** 16kHz mono s16le PCM. Owned copy — safe to retain or hand to an ASR socket. */
  payload: Buffer;
}

export class FrameParseError extends Error {
  constructor(
    message: string,
    /** Absolute byte offset into the stream where the corrupt frame starts. */
    readonly byteOffset: number,
  ) {
    super(`${message} at stream byte ${byteOffset}`);
    this.name = 'FrameParseError';
  }
}

/**
 * Feed stdout chunks in, get complete frames out. A parse error is fatal for
 * the stream: the PCM data plane has no resync point, so a corrupt header
 * means everything after it is garbage. The parser latches failed and the
 * owner must kill the helper (never silently continue — pipeline rule).
 */
export class FrameParser {
  private buf: Buffer = Buffer.alloc(0);
  private streamOffset = 0; // absolute stream position of buf[0]
  private failed = false;

  push(chunk: Buffer): PcmFrame[] {
    if (this.failed) {
      throw new FrameParseError('push after parse failure', this.streamOffset);
    }
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    const frames: PcmFrame[] = [];
    let offset = 0;
    while (this.buf.length - offset >= HEADER_SIZE) {
      const frameStart = this.streamOffset + offset;
      const tag = this.buf.readUInt8(offset);
      const channel = CHANNEL_BY_TAG.get(tag);
      if (channel === undefined) {
        this.fail(`unexpected channel tag 0x${tag.toString(16)}`, frameStart);
      }
      const length = this.buf.readUInt32LE(offset + 1);
      if (length === 0 || length % 2 !== 0 || length > MAX_PAYLOAD_BYTES) {
        this.fail(`implausible payload length ${length}`, frameStart);
      }
      if (this.buf.length - offset < HEADER_SIZE + length) break;
      const start = offset + HEADER_SIZE;
      // Copy: retaining a frame must not pin the whole incoming chunk.
      frames.push({ channel, payload: Buffer.from(this.buf.subarray(start, start + length)) });
      offset += HEADER_SIZE + length;
    }
    this.buf = this.buf.subarray(offset);
    this.streamOffset += offset;
    return frames;
  }

  /** Call when stdout ends. A clean helper shutdown drains every frame. */
  end(): void {
    if (this.failed) return;
    if (this.buf.length > 0) {
      this.fail(
        `truncated frame (${this.buf.length} trailing bytes) — writer did not drain on shutdown`,
        this.streamOffset,
      );
    }
  }

  private fail(message: string, offset: number): never {
    this.failed = true;
    throw new FrameParseError(message, offset);
  }
}
