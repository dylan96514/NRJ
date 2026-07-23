#!/usr/bin/env node
// P1 smoke: drive the REAL audio-capture binary through the compiled
// TypeScript pipeline (CaptureProcess → FrameParser → stderr protocol) for
// ~3s, with afplay looping a system sound so the 0x02 channel provably
// carries audio — then boot Electron with --smoke to prove the app entry
// compiles and starts. Same TCC requirements as verify-p0-smoke.mjs.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';

import { CaptureProcess, DEFAULT_HELPER_BIN } from '../dist/main/helper/capture.js';
import { BYTES_PER_SECOND } from '../dist/main/helper/frames.js';

const SOUND = '/System/Library/Sounds/Submarine.aiff';
const DURATION_MS = 3000;
const repoRoot = fileURLToPath(new URL('..', import.meta.url));

if (!fs.existsSync(DEFAULT_HELPER_BIN)) {
  console.error(`FAIL: helper binary missing at ${DEFAULT_HELPER_BIN} — run \`make build-audio\``);
  process.exit(1);
}

// --- afplay loop (same trick as verify-p0-smoke: keeps 0x02 non-silent) ---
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

const capture = new CaptureProcess();
const stats = {
  mic: { frames: 0, payloadBytes: 0, nonSilent: false },
  system: { frames: 0, payloadBytes: 0, nonSilent: false },
};
let sawInfoLog = false;
let stopped = false;

// First mic access pays TCC + audio-HAL warm-up: clock starts at first frame.
let killTimer = setTimeout(async () => {
  console.error('FAIL: no audio frames within 15s of spawn');
  await capture.stop(1000);
  process.exit(1);
}, 15_000);

capture.on('frame', (frame) => {
  if (stats.mic.frames + stats.system.frames === 0) {
    clearTimeout(killTimer);
    startPlaybackLoop();
    killTimer = setTimeout(() => {
      stopped = true;
      void capture.stop();
    }, DURATION_MS);
  }
  const channel = stats[frame.channel];
  channel.frames += 1;
  channel.payloadBytes += frame.payload.length;
  if (!channel.nonSilent) channel.nonSilent = frame.payload.some((b) => b !== 0);
});
capture.on('log', (event) => {
  if (event.level === 'info') sawInfoLog = true;
});

capture.start();
const exit = await capture.waitForExit();
clearTimeout(killTimer);
stopPlayback();

const errors = [];
if (!stopped) {
  errors.push('helper exited before the timed stop');
}
if (exit.spawnError) errors.push(`spawn failed: ${exit.spawnError.message}`);
if (exit.parseError) errors.push(`PCM stream corrupt: ${exit.parseError.message}`);
if (exit.permissionDenied) {
  errors.push(
    `permission denied (${exit.lastError?.code}): ${exit.lastError?.message}` +
      (exit.lastError?.settingsUrl ? `\n  fix: open "${exit.lastError.settingsUrl}"` : ''),
  );
} else if (exit.code !== 0) {
  errors.push(
    `exited code=${exit.code} signal=${exit.signal}` +
      (exit.lastError ? ` (last ERR ${exit.lastError.code}: ${exit.lastError.message})` : ''),
  );
}
const micSeconds = stats.mic.payloadBytes / BYTES_PER_SECOND;
if (stats.mic.frames < 20) {
  errors.push(`only ${stats.mic.frames} mic frames in ${DURATION_MS}ms (expected ~30)`);
}
if (micSeconds < 2 || micSeconds > 4) {
  errors.push(`mic payload covers ${micSeconds.toFixed(2)}s (expected ~3s)`);
}
if (stats.system.frames === 0 || !stats.system.nonSilent) {
  errors.push(
    (stats.system.frames === 0
      ? 'no system-audio (0x02) frames'
      : 'system-audio (0x02) all-silent despite afplay') +
      ' — usual cause: Screen & System Audio Recording permission for this terminal',
  );
}
if (!sawInfoLog) errors.push('no INFO stderr lines parsed — stderr protocol path untested');

if (errors.length > 0) {
  console.error(`FAIL (pipeline): ${errors.join('; ')}`);
  process.exit(1);
}
const systemSeconds = stats.system.payloadBytes / BYTES_PER_SECOND;
console.log(
  `OK (pipeline): mic ${stats.mic.frames} frames (~${micSeconds.toFixed(2)}s), ` +
    `system ${stats.system.frames} frames (~${systemSeconds.toFixed(2)}s, non-silent), ` +
    `stderr protocol parsed, clean stop`,
);

// --- Electron boot smoke: `electron . --smoke` must print SMOKE OK, exit 0 ---
const electron = spawn('npx', ['electron', '.', '--smoke'], { cwd: repoRoot });
let electronOut = '';
electron.stdout.on('data', (chunk) => {
  electronOut += chunk.toString('utf8');
});
electron.stderr.on('data', () => {});
const electronTimer = setTimeout(() => {
  console.error('FAIL (electron): no exit within 30s of launch');
  electron.kill('SIGKILL');
  process.exit(1);
}, 30_000);
electron.on('close', (code) => {
  clearTimeout(electronTimer);
  if (code !== 0 || !electronOut.includes('SMOKE OK')) {
    console.error(`FAIL (electron): exit code ${code}, stdout: ${electronOut.trim()}`);
    process.exit(1);
  }
  console.log('OK (electron): main process booted, SMOKE OK, clean quit');
});
