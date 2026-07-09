#!/usr/bin/env node
// P0 smoke test: run audio-capture for ~3s and validate that stdout is a
// well-formed dual-channel frame stream (see FrameCodec.swift for the format):
// mic (0x01) from the real microphone, system audio (0x02) driven by afplay
// looping a short system sound so the channel provably carries real audio.
// Requires Microphone AND Screen & System Audio Recording permission for the
// terminal (host app) this runs under — the latter has no programmatic request:
// first grant needs System Settings + a terminal relaunch. Denials fail loud
// in the binary itself (ERR mic_permission / system_capture_permission on
// stderr, exit 1, with the System Settings deep link); the checks below on
// frame content are backstops.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BIN = fileURLToPath(
  new URL('../helpers/AudioCapture/.build/debug/audio-capture', import.meta.url),
);
const SOUND = '/System/Library/Sounds/Submarine.aiff';
const DURATION_MS = 3000;
const BYTES_PER_SECOND = 16000 * 2; // 16kHz mono s16le

// --to-wav is exercised on every smoke run: the WAV mirror of each channel must
// byte-match the payloads that came over the frame stream.
const wavDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrj-smoke-'));
const wavPrefix = path.join(wavDir, 'smoke');

const child = spawn(BIN, ['--to-wav', wavPrefix], { stdio: ['ignore', 'pipe', 'inherit'] });
const chunks = [];

// afplay loop: keeps sound playing for the whole capture window so 0x02 has
// non-silent content regardless of where SCStream's async start lands in it.
let playing = false;
let player = null;
function startPlaybackLoop() {
  playing = true;
  const playNext = () => {
    if (!playing) return;
    player = spawn('afplay', [SOUND], { stdio: 'ignore' });
    player.on('exit', playNext);
    player.on('error', () => {
      playing = false;
      console.error('WARN: could not spawn afplay; 0x02 non-silence check may fail');
    });
  };
  playNext();
}
function stopPlayback() {
  playing = false;
  if (player) player.kill('SIGKILL');
}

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
    startPlaybackLoop();
    killTimer = setTimeout(() => child.kill('SIGTERM'), DURATION_MS);
  }
  chunks.push(chunk);
});
child.on('error', (err) => {
  console.error(`FAIL: could not spawn ${BIN}: ${err.message}`);
  process.exit(1);
});

child.on('close', (code, signal) => {
  stopPlayback();
  const buf = Buffer.concat(chunks);
  const errors = [];

  if (code !== 0) {
    errors.push(`exited code=${code} signal=${signal} (expected clean exit 0 on SIGTERM)`);
  }

  const channels = {
    0x01: { name: 'mic', frames: 0, payloadBytes: 0, allZero: true },
    0x02: { name: 'system', frames: 0, payloadBytes: 0, allZero: true },
  };
  let offset = 0;
  while (offset < buf.length) {
    if (offset + 5 > buf.length) {
      errors.push(`truncated frame header at byte ${offset}`);
      break;
    }
    const tag = buf[offset];
    const length = buf.readUInt32LE(offset + 1);
    const channel = channels[tag];
    if (!channel) {
      errors.push(`unexpected channel tag 0x${tag.toString(16)} at byte ${offset}`);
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
    if (channel.allZero) {
      channel.allZero = buf.subarray(offset + 5, offset + 5 + length).every((b) => b === 0);
    }
    channel.frames += 1;
    channel.payloadBytes += length;
    offset += 5 + length;
  }

  const mic = channels[0x01];
  const system = channels[0x02];
  const micSeconds = mic.payloadBytes / BYTES_PER_SECOND;
  if (mic.frames < 20) {
    errors.push(`only ${mic.frames} mic frames in ${DURATION_MS}ms (expected ~30 at 100ms cadence)`);
  }
  if (micSeconds < 2 || micSeconds > 4) {
    errors.push(`mic payload covers ${micSeconds.toFixed(2)}s of audio (expected ~3s)`);
  }
  if (mic.frames > 0 && mic.allZero) {
    errors.push(
      'every mic sample is exactly zero — unexpected, since a denied mic now fails loud ' +
        'as ERR mic_permission before frames flow; check the input device and its level.',
    );
  }
  if (system.frames === 0 || system.allZero) {
    errors.push(
      (system.frames === 0
        ? 'no system-audio (0x02) frames at all'
        : 'every system-audio (0x02) sample is exactly zero despite afplay playing') +
        ' — Screen & System Audio Recording permission for this terminal is the usual cause ' +
        '(System Settings → Privacy & Security → Screen & System Audio Recording; first grant ' +
        'needs a terminal relaunch, and grants are per host app).',
    );
  }

  for (const [suffix, channel] of [['mic', mic], ['system', system]]) {
    errors.push(...validateWav(`${wavPrefix}-${suffix}.wav`, channel));
  }
  fs.rmSync(wavDir, { recursive: true, force: true });

  if (errors.length > 0) {
    console.error(`FAIL: ${errors.join('; ')}`);
    process.exit(1);
  }
  const systemSeconds = system.payloadBytes / BYTES_PER_SECOND;
  console.log(
    `OK: mic ${mic.frames} frames (~${micSeconds.toFixed(2)}s), ` +
      `system ${system.frames} frames (~${systemSeconds.toFixed(2)}s, non-silent), ` +
      `interleaved @16kHz mono s16le, WAV mirrors byte-match, clean drain + exit`,
  );
});

// A --to-wav file must be a valid 16kHz mono s16le WAV whose data chunk is
// exactly the payload bytes the frame stream carried for that channel.
function validateWav(file, channel) {
  let wav;
  try {
    wav = fs.readFileSync(file);
  } catch {
    return [`--to-wav did not produce ${file}`];
  }
  const errors = [];
  if (wav.length < 44 || wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') {
    return [`${file} is not a WAV (${wav.length} bytes)`];
  }
  if (wav.readUInt32LE(24) !== 16000) errors.push(`${file} sample rate ${wav.readUInt32LE(24)} (expected 16000)`);
  if (wav.readUInt16LE(22) !== 1) errors.push(`${file} has ${wav.readUInt16LE(22)} channels (expected mono)`);
  const dataSize = wav.readUInt32LE(40);
  if (dataSize !== channel.payloadBytes) {
    errors.push(`${file} data chunk ${dataSize}B != streamed ${channel.name} payload ${channel.payloadBytes}B`);
  }
  if (wav.length !== 44 + dataSize) {
    errors.push(`${file} is ${wav.length}B, expected 44 + ${dataSize}`);
  }
  return errors;
}
