// --from-file mode: replay a fixture WAV through the pipeline exactly as if
// it came from the capture helper — same PcmFrame shape, same ~100ms cadence,
// realtime pacing by default so provider streaming behavior (interim results,
// timing, session limits) is exercised honestly without a live meeting.
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { Buffer } from 'node:buffer';

import { SAMPLE_RATE, type Channel, type PcmFrame } from '../helper/frames.js';

export class WavFormatError extends Error {
  constructor(file: string, detail: string) {
    super(`${file}: ${detail}`);
    this.name = 'WavFormatError';
  }
}

/** Extract the s16le sample data from a 16kHz mono PCM WAV, validating format. */
export function readPcmWav(file: string, wav: Buffer): Buffer {
  if (wav.length < 12 || wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') {
    throw new WavFormatError(file, `not a RIFF/WAVE file (${wav.length} bytes)`);
  }
  let fmt: { format: number; channels: number; sampleRate: number; bitsPerSample: number } | null =
    null;
  let offset = 12;
  // Walk chunks (fmt may be preceded/followed by LIST etc.). data must follow fmt.
  while (offset + 8 <= wav.length) {
    const id = wav.toString('ascii', offset, offset + 4);
    const size = wav.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === 'fmt ') {
      if (size < 16 || body + 16 > wav.length) throw new WavFormatError(file, 'truncated fmt chunk');
      fmt = {
        format: wav.readUInt16LE(body),
        channels: wav.readUInt16LE(body + 2),
        sampleRate: wav.readUInt32LE(body + 4),
        bitsPerSample: wav.readUInt16LE(body + 14),
      };
    } else if (id === 'data') {
      if (fmt === null) throw new WavFormatError(file, 'data chunk before fmt chunk');
      if (fmt.format !== 1) throw new WavFormatError(file, `not PCM (format ${fmt.format})`);
      if (fmt.channels !== 1) throw new WavFormatError(file, `${fmt.channels} channels (need mono)`);
      if (fmt.sampleRate !== SAMPLE_RATE) {
        throw new WavFormatError(file, `sample rate ${fmt.sampleRate} (need ${SAMPLE_RATE})`);
      }
      if (fmt.bitsPerSample !== 16) {
        throw new WavFormatError(file, `${fmt.bitsPerSample}-bit (need 16)`);
      }
      const end = Math.min(body + size, wav.length);
      const data = wav.subarray(body, end);
      if (data.length === 0) throw new WavFormatError(file, 'empty data chunk');
      return data;
    }
    offset = body + size + (size % 2); // chunks are word-aligned
  }
  throw new WavFormatError(file, fmt === null ? 'no fmt chunk' : 'no data chunk');
}

export interface FileAudioSourceOptions {
  path: string;
  /** Which capture channel this file impersonates. Default 'mic' (fixtures are Dylan's voice). */
  channel?: Channel;
  /** Frame size in audio-milliseconds. Default 100 (helper cadence). */
  frameMs?: number;
  /** Playback speed multiplier. 1 = realtime (default). Tests use large values. */
  speed?: number;
}

interface FileAudioSourceEvents {
  frame: [PcmFrame];
  end: [];
  [key: string]: unknown[];
}

/**
 * Emits PcmFrames from a fixture WAV at (default) realtime pacing, scheduled
 * against absolute wall-clock so drift never accumulates. Callers must handle
 * a missing file (start() rejects with ENOENT) gracefully — fresh clones have
 * no fixtures (fixtures/README.md).
 */
export class FileAudioSource extends EventEmitter<FileAudioSourceEvents> {
  private readonly options: Required<FileAudioSourceOptions>;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(options: FileAudioSourceOptions) {
    super();
    this.options = {
      path: options.path,
      channel: options.channel ?? 'mic',
      frameMs: options.frameMs ?? 100,
      speed: options.speed ?? 1,
    };
  }

  /** Resolves once the whole file has been emitted (or stop() was called). */
  async start(): Promise<void> {
    const { path, channel, frameMs, speed } = this.options;
    const pcm = readPcmWav(path, await readFile(path));
    const bytesPerFrame = Math.floor((SAMPLE_RATE * 2 * frameMs) / 1000);
    const startedAt = Date.now();

    await new Promise<void>((resolve) => {
      const emitFrame = (index: number): void => {
        if (this.stopped) {
          resolve();
          return;
        }
        const payload = pcm.subarray(index * bytesPerFrame, (index + 1) * bytesPerFrame);
        if (payload.length === 0) {
          this.emit('end');
          resolve();
          return;
        }
        this.emit('frame', { channel, payload: Buffer.from(payload) });
        const nextDue = startedAt + ((index + 1) * frameMs) / speed;
        this.timer = setTimeout(() => emitFrame(index + 1), Math.max(0, nextDue - Date.now()));
      };
      emitFrame(0);
    });
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) clearTimeout(this.timer);
  }
}
