#!/usr/bin/env node
// P0 smoke test: run audio-capture against the real mic for ~3s and validate
// that stdout is a well-formed frame stream (see FrameCodec.swift for the format).
// Requires mic permission for the terminal this runs under.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const BIN = fileURLToPath(
  new URL('../helpers/AudioCapture/.build/debug/audio-capture', import.meta.url),
);
const DURATION_MS = 3000;
const BYTES_PER_SECOND = 16000 * 2; // 16kHz mono s16le

const child = spawn(BIN, [], { stdio: ['ignore', 'pipe', 'inherit'] });
const chunks = [];
// First mic access pays TCC-grant + audio-HAL spin-up latency, so the capture
// clock starts at the first frame, not at spawn. The outer timer catches the
// no-audio-at-all case.
let killTimer = setTimeout(() => {
  console.error('FAIL: no audio frames within 15s of spawn');
  child.kill('SIGKILL');
  process.exit(1);
}, 15_000);
child.stdout.on('data', (chunk) => {
  if (chunks.length === 0) {
    clearTimeout(killTimer);
    killTimer = setTimeout(() => child.kill('SIGTERM'), DURATION_MS);
  }
  chunks.push(chunk);
});
child.on('error', (err) => {
  console.error(`FAIL: could not spawn ${BIN}: ${err.message}`);
  process.exit(1);
});

child.on('close', (code, signal) => {
  const buf = Buffer.concat(chunks);
  const errors = [];

  if (code !== 0) {
    errors.push(`exited code=${code} signal=${signal} (expected clean exit 0 on SIGTERM)`);
  }

  let offset = 0;
  let frames = 0;
  let payloadBytes = 0;
  let allZero = true;
  while (offset < buf.length) {
    if (offset + 5 > buf.length) {
      errors.push(`truncated frame header at byte ${offset}`);
      break;
    }
    const tag = buf[offset];
    const length = buf.readUInt32LE(offset + 1);
    if (tag !== 0x01) {
      errors.push(`unexpected channel tag 0x${tag.toString(16)} at byte ${offset} (P0-1 is mic-only)`);
      break;
    }
    if (length === 0 || length % 2 !== 0 || length > 1_000_000) {
      errors.push(`implausible payload length ${length} at byte ${offset}`);
      break;
    }
    if (offset + 5 + length > buf.length) {
      errors.push(`truncated payload at byte ${offset} — writer did not drain on shutdown`);
      break;
    }
    if (allZero) {
      allZero = buf.subarray(offset + 5, offset + 5 + length).every((b) => b === 0);
    }
    frames += 1;
    payloadBytes += length;
    offset += 5 + length;
  }

  const seconds = payloadBytes / BYTES_PER_SECOND;
  if (frames < 20) {
    errors.push(`only ${frames} frames in ${DURATION_MS}ms (expected ~30 at 100ms cadence)`);
  }
  if (seconds < 2 || seconds > 4) {
    errors.push(`payload covers ${seconds.toFixed(2)}s of audio (expected ~3s)`);
  }
  if (frames > 0 && allZero) {
    errors.push(
      'every sample is exactly zero — mic permission is likely denied for this terminal ' +
        '(System Settings → Privacy & Security → Microphone). Permission UX lands in P0-3.',
    );
  }

  if (errors.length > 0) {
    console.error(`FAIL: ${errors.join('; ')}`);
    process.exit(1);
  }
  console.log(
    `OK: ${frames} frames, ${payloadBytes} payload bytes (~${seconds.toFixed(2)}s @16kHz mono s16le), clean drain + exit`,
  );
});
