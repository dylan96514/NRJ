#!/usr/bin/env node
// Test double for the audio-capture Swift helper: speaks the same frame +
// stderr protocol so CaptureProcess can be exercised without TCC permissions.
// Behavior selected via FAKE_MODE env var: clean | permission | corrupt.
const mode = process.env.FAKE_MODE ?? 'clean';

function frame(tag, payload) {
  const header = Buffer.alloc(5);
  header.writeUInt8(tag, 0);
  header.writeUInt32LE(payload.length, 1);
  process.stdout.write(Buffer.concat([header, payload]));
}

process.on('SIGTERM', () => {
  process.stderr.write('INFO shutting down, flushing pending frames\n');
  process.exit(0);
});

if (mode === 'permission') {
  process.stderr.write(
    'ERR mic_permission: Microphone access not granted for this host app — grant it (open ' +
      '"x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone") ' +
      'and relaunch the host.\n',
  );
  process.exit(1);
} else if (mode === 'corrupt') {
  process.stdout.write(Buffer.from([0xff, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07]));
  setInterval(() => {}, 1000);
} else {
  process.stderr.write('INFO fake helper ready\n');
  frame(0x01, Buffer.from([1, 0, 2, 0]));
  frame(0x02, Buffer.from([3, 0]));
  setInterval(() => {}, 1000);
}
