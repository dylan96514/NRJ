import { chmodSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import { CaptureProcess } from '../src/main/helper/capture.js';
import type { PcmFrame } from '../src/main/helper/frames.js';
import type { HelperLogEvent } from '../src/main/helper/stderr.js';

const FAKE_BIN = fileURLToPath(new URL('./helpers/fake-capture.mjs', import.meta.url));

beforeAll(() => {
  chmodSync(FAKE_BIN, 0o755);
});

afterEach(() => {
  delete process.env['FAKE_MODE'];
});

describe('CaptureProcess', () => {
  it('streams frames and logs from a clean helper and stops gracefully', async () => {
    process.env['FAKE_MODE'] = 'clean';
    const capture = new CaptureProcess();
    const frames: PcmFrame[] = [];
    const logs: HelperLogEvent[] = [];
    capture.on('frame', (frame) => frames.push(frame));
    capture.on('log', (log) => logs.push(log));
    capture.start({ binPath: FAKE_BIN });

    await new Promise<void>((resolve) => {
      capture.on('frame', () => {
        if (frames.length >= 2) resolve();
      });
    });
    const exit = await capture.stop();

    expect(exit.code).toBe(0);
    expect(exit.parseError).toBeNull();
    expect(exit.spawnError).toBeNull();
    expect(exit.permissionDenied).toBe(false);
    expect(frames.map((f) => f.channel)).toEqual(['mic', 'system']);
    expect(logs.some((l) => l.level === 'info' && /shutting down/.test(l.message))).toBe(true);
  });

  it('classifies a permission denial and surfaces the Settings deep link', async () => {
    process.env['FAKE_MODE'] = 'permission';
    const capture = new CaptureProcess();
    capture.start({ binPath: FAKE_BIN });
    const exit = await capture.waitForExit();

    expect(exit.code).toBe(1);
    expect(exit.permissionDenied).toBe(true);
    expect(exit.lastError?.code).toBe('mic_permission');
    expect(exit.lastError?.settingsUrl).toBe(
      'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
    );
  });

  it('kills the helper on a corrupt PCM stream and reports the parse error', async () => {
    process.env['FAKE_MODE'] = 'corrupt';
    const capture = new CaptureProcess();
    capture.start({ binPath: FAKE_BIN });
    const exit = await capture.waitForExit();

    expect(exit.parseError).not.toBeNull();
    expect(exit.parseError?.message).toContain('0xff');
    expect(exit.signal).toBe('SIGKILL');
  });

  it('reports a spawn failure for a missing binary', async () => {
    const capture = new CaptureProcess();
    capture.start({ binPath: '/nonexistent/audio-capture' });
    const exit = await capture.waitForExit();

    expect(exit.spawnError).not.toBeNull();
    expect(exit.code).toBeNull();
  });

  it('refuses double start', () => {
    process.env['FAKE_MODE'] = 'clean';
    const capture = new CaptureProcess();
    capture.start({ binPath: FAKE_BIN });
    expect(() => capture.start({ binPath: FAKE_BIN })).toThrow(/already started/);
    return capture.stop();
  });
});
