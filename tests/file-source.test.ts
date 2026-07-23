import { Buffer } from 'node:buffer';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { FileAudioSource, readPcmWav, WavFormatError } from '../src/main/audio/file-source.js';
import { pipeAudio } from '../src/main/asr/pipe.js';
import type { PcmFrame } from '../src/main/helper/frames.js';

const dir = mkdtempSync(join(tmpdir(), 'nrj-file-source-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

interface WavOverrides {
  sampleRate?: number;
  channels?: number;
  bitsPerSample?: number;
  format?: number;
  preChunk?: Buffer; // extra chunk inserted before fmt (e.g. LIST)
}

function makeWav(data: Buffer, overrides: WavOverrides = {}): Buffer {
  const { sampleRate = 16000, channels = 1, bitsPerSample = 16, format = 1 } = overrides;
  const fmt = Buffer.alloc(24);
  fmt.write('fmt ', 0, 'ascii');
  fmt.writeUInt32LE(16, 4);
  fmt.writeUInt16LE(format, 8);
  fmt.writeUInt16LE(channels, 10);
  fmt.writeUInt32LE(sampleRate, 12);
  fmt.writeUInt32LE((sampleRate * channels * bitsPerSample) / 8, 16);
  fmt.writeUInt16LE((channels * bitsPerSample) / 8, 20);
  fmt.writeUInt16LE(bitsPerSample, 22);
  const dataHeader = Buffer.alloc(8);
  dataHeader.write('data', 0, 'ascii');
  dataHeader.writeUInt32LE(data.length, 4);
  const body = Buffer.concat([overrides.preChunk ?? Buffer.alloc(0), fmt, dataHeader, data]);
  const riff = Buffer.alloc(12);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(4 + body.length, 4);
  riff.write('WAVE', 8, 'ascii');
  return Buffer.concat([riff, body]);
}

function pcmOfBytes(n: number): Buffer {
  const data = Buffer.alloc(n);
  for (let i = 0; i < n; i += 1) data[i] = i % 251;
  return data;
}

describe('readPcmWav', () => {
  it('extracts the data chunk from a valid 16kHz mono s16le WAV', () => {
    const data = pcmOfBytes(320);
    expect(readPcmWav('t.wav', makeWav(data)).equals(data)).toBe(true);
  });

  it('skips unknown chunks before fmt (word-aligned)', () => {
    const pre = Buffer.alloc(8 + 7 + 1); // odd-sized chunk + pad byte
    pre.write('LIST', 0, 'ascii');
    pre.writeUInt32LE(7, 4);
    const data = pcmOfBytes(64);
    expect(readPcmWav('t.wav', makeWav(data, { preChunk: pre })).equals(data)).toBe(true);
  });

  it.each([
    ['not RIFF', Buffer.from('nope this is not audio at all........')],
    ['wrong sample rate', makeWav(pcmOfBytes(64), { sampleRate: 44100 })],
    ['stereo', makeWav(pcmOfBytes(64), { channels: 2 })],
    ['8-bit', makeWav(pcmOfBytes(64), { bitsPerSample: 8 })],
    ['non-PCM', makeWav(pcmOfBytes(64), { format: 3 })],
    ['empty data', makeWav(Buffer.alloc(0))],
  ])('rejects %s', (_name, wav) => {
    expect(() => readPcmWav('t.wav', wav)).toThrow(WavFormatError);
  });
});

describe('FileAudioSource', () => {
  function writeFixture(name: string, data: Buffer): string {
    const file = join(dir, name);
    writeFileSync(file, makeWav(data));
    return file;
  }

  it('replays the exact PCM bytes as channel-tagged frames, partial tail included', async () => {
    const data = pcmOfBytes(3200 * 2 + 100); // 2 full 100ms frames + partial
    const source = new FileAudioSource({ path: writeFixture('exact.wav', data), speed: 10_000 });
    const frames: PcmFrame[] = [];
    let ended = false;
    source.on('frame', (frame) => frames.push(frame));
    source.on('end', () => {
      ended = true;
    });
    await source.start();
    expect(ended).toBe(true);
    expect(frames.map((f) => f.channel)).toEqual(['mic', 'mic', 'mic']);
    expect(Buffer.concat(frames.map((f) => f.payload)).equals(data)).toBe(true);
  });

  it('impersonates the system channel when asked', async () => {
    const source = new FileAudioSource({
      path: writeFixture('sys.wav', pcmOfBytes(320)),
      channel: 'system',
      speed: 10_000,
    });
    const frames: PcmFrame[] = [];
    source.on('frame', (frame) => frames.push(frame));
    await source.start();
    expect(frames[0]?.channel).toBe('system');
  });

  it('paces frames against wall-clock at realtime speed', async () => {
    // 4 frames of 50 audio-ms: full playback must take >= ~150ms realtime.
    const data = pcmOfBytes(Math.floor((16000 * 2 * 50) / 1000) * 4);
    const source = new FileAudioSource({
      path: writeFixture('paced.wav', data),
      frameMs: 50,
    });
    const started = Date.now();
    await source.start();
    expect(Date.now() - started).toBeGreaterThanOrEqual(140);
  });

  it('stop() halts playback early without emitting end', async () => {
    const data = pcmOfBytes(3200 * 50); // 5s of audio
    const source = new FileAudioSource({ path: writeFixture('stopme.wav', data) });
    let ended = false;
    source.on('end', () => {
      ended = true;
    });
    source.on('frame', () => source.stop());
    await source.start();
    expect(ended).toBe(false);
  });

  it('rejects on a missing file (fresh clones have no fixtures)', async () => {
    const source = new FileAudioSource({ path: join(dir, 'nope.wav') });
    await expect(source.start()).rejects.toThrow(/ENOENT/);
  });

  it('feeds an AsrSession via pipeAudio with channel attribution intact', async () => {
    const source = new FileAudioSource({
      path: writeFixture('piped.wav', pcmOfBytes(3200 + 10)),
      speed: 10_000,
    });
    const received: Array<{ channel: string; bytes: number }> = [];
    // Only sendAudio matters for the pipe seam; a structural stub keeps the
    // test honest about what pipeAudio actually uses.
    const session = {
      sendAudio: (channel: string, pcm: Buffer) => received.push({ channel, bytes: pcm.length }),
    };
    pipeAudio(source, session as never);
    await source.start();
    expect(received).toEqual([
      { channel: 'mic', bytes: 3200 },
      { channel: 'mic', bytes: 10 },
    ]);
  });
});
