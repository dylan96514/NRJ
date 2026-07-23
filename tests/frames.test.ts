import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';

import {
  FrameParseError,
  FrameParser,
  HEADER_SIZE,
  MAX_PAYLOAD_BYTES,
  type PcmFrame,
} from '../src/main/helper/frames.js';

function encodeFrame(tag: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(HEADER_SIZE);
  header.writeUInt8(tag, 0);
  header.writeUInt32LE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

const micPayload = Buffer.from([1, 2, 3, 4]);
const systemPayload = Buffer.from([9, 8]);

describe('FrameParser', () => {
  it('parses a single complete frame', () => {
    const parser = new FrameParser();
    const frames = parser.push(encodeFrame(0x01, micPayload));
    expect(frames).toHaveLength(1);
    expect(frames[0]?.channel).toBe('mic');
    expect(frames[0]?.payload.equals(micPayload)).toBe(true);
    parser.end();
  });

  it('parses multiple interleaved frames from one chunk', () => {
    const parser = new FrameParser();
    const frames = parser.push(
      Buffer.concat([
        encodeFrame(0x01, micPayload),
        encodeFrame(0x02, systemPayload),
        encodeFrame(0x01, micPayload),
      ]),
    );
    expect(frames.map((f) => f.channel)).toEqual(['mic', 'system', 'mic']);
  });

  it('reassembles frames split at arbitrary chunk boundaries (byte-by-byte)', () => {
    const stream = Buffer.concat([encodeFrame(0x01, micPayload), encodeFrame(0x02, systemPayload)]);
    const parser = new FrameParser();
    const frames: PcmFrame[] = [];
    for (const byte of stream) frames.push(...parser.push(Buffer.from([byte])));
    parser.end();
    expect(frames.map((f) => f.channel)).toEqual(['mic', 'system']);
    expect(frames[0]?.payload.equals(micPayload)).toBe(true);
    expect(frames[1]?.payload.equals(systemPayload)).toBe(true);
  });

  it('returns owned payload copies that survive source buffer mutation', () => {
    const source = encodeFrame(0x01, micPayload);
    const parser = new FrameParser();
    const [frame] = parser.push(source);
    source.fill(0);
    expect(frame?.payload.equals(micPayload)).toBe(true);
  });

  it('rejects an unknown channel tag with the absolute stream offset', () => {
    const parser = new FrameParser();
    parser.push(encodeFrame(0x01, micPayload));
    let error: unknown;
    try {
      parser.push(encodeFrame(0x03, micPayload));
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(FrameParseError);
    expect((error as FrameParseError).byteOffset).toBe(HEADER_SIZE + micPayload.length);
    expect((error as FrameParseError).message).toContain('0x3');
  });

  it.each([
    ['zero', 0],
    ['odd (s16le is 2 bytes/sample)', 3],
    ['oversized', MAX_PAYLOAD_BYTES + 2],
  ])('rejects implausible payload length: %s', (_name, length) => {
    const header = Buffer.alloc(HEADER_SIZE);
    header.writeUInt8(0x01, 0);
    header.writeUInt32LE(length, 1);
    const parser = new FrameParser();
    expect(() => parser.push(header)).toThrow(FrameParseError);
  });

  it('latches failed: push after a parse error throws', () => {
    const parser = new FrameParser();
    expect(() => parser.push(encodeFrame(0x07, micPayload))).toThrow(FrameParseError);
    expect(() => parser.push(encodeFrame(0x01, micPayload))).toThrow(FrameParseError);
  });

  it('end() throws on trailing bytes (undrained shutdown)', () => {
    const parser = new FrameParser();
    parser.push(encodeFrame(0x01, micPayload).subarray(0, 3));
    expect(() => parser.end()).toThrow(/truncated frame/);
  });

  it('end() is clean when every frame drained', () => {
    const parser = new FrameParser();
    parser.push(encodeFrame(0x02, systemPayload));
    expect(() => parser.end()).not.toThrow();
  });
});
