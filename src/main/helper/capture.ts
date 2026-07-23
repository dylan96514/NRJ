// Owns the audio-capture Swift helper as a child process: spawn, parse the
// framed PCM stdout stream, parse the stderr log protocol, and shut down
// cleanly. This is the ONLY place the helper binary is touched — session.ts
// (later) consumes frames/events from here.
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import type { Readable } from 'node:stream';

import { FrameParseError, FrameParser, type PcmFrame } from './frames.js';
import {
  LineSplitter,
  parseHelperLogLine,
  PERMISSION_ERROR_CODES,
  type HelperLogEvent,
} from './stderr.js';

/** Dev-build location; a packaged app will override via CaptureOptions.binPath. */
export const DEFAULT_HELPER_BIN = fileURLToPath(
  new URL('../../../helpers/AudioCapture/.build/debug/audio-capture', import.meta.url),
);

export interface CaptureOptions {
  binPath?: string;
  /** Mirror channels to <prefix>-mic.wav / <prefix>-system.wav (helper --to-wav). */
  toWavPrefix?: string;
}

export interface CaptureExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** Last structured ERR line the helper emitted, if any. */
  lastError: HelperLogEvent | null;
  /** True when lastError is a TCC permission denial (open Settings, don't retry blindly). */
  permissionDenied: boolean;
  /** Set when the PCM stream itself was corrupt — helper was killed, data plane unusable. */
  parseError: FrameParseError | null;
  /** Set when the helper binary could not be spawned at all. */
  spawnError: Error | null;
}

interface CaptureEvents {
  frame: [PcmFrame];
  log: [HelperLogEvent];
  exit: [CaptureExit];
}

export class CaptureProcess extends EventEmitter<CaptureEvents> {
  private child: ChildProcessByStdio<null, Readable, Readable> | null = null;
  private lastError: HelperLogEvent | null = null;
  private parseError: FrameParseError | null = null;
  private spawnError: Error | null = null;
  private exited = false;
  private exitResult: CaptureExit | null = null;
  private readonly exitWaiters: Array<(exit: CaptureExit) => void> = [];

  get running(): boolean {
    return this.child !== null && !this.exited;
  }

  start(options: CaptureOptions = {}): void {
    if (this.child !== null) throw new Error('CaptureProcess already started');
    const args: string[] = [];
    if (options.toWavPrefix !== undefined) args.push('--to-wav', options.toWavPrefix);

    const child = spawn(options.binPath ?? DEFAULT_HELPER_BIN, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.child = child;

    const frames = new FrameParser();
    const stderrLines = new LineSplitter();

    child.stdout.on('data', (chunk: Buffer) => {
      let parsed: PcmFrame[];
      try {
        parsed = frames.push(chunk);
      } catch (error) {
        this.onParseError(error);
        return;
      }
      for (const frame of parsed) this.emit('frame', frame);
    });
    child.stdout.on('end', () => {
      try {
        frames.end();
      } catch (error) {
        this.onParseError(error);
      }
    });

    const handleLine = (line: string): void => {
      const event = parseHelperLogLine(line);
      if (event.level === 'err') this.lastError = event;
      this.emit('log', event);
    };
    child.stderr.on('data', (chunk: Buffer) => {
      for (const line of stderrLines.push(chunk)) handleLine(line);
    });
    child.stderr.on('end', () => {
      const rest = stderrLines.end();
      if (rest !== null) handleLine(rest);
    });

    child.on('error', (error) => {
      this.spawnError = error;
      // 'close' never fires when spawn itself fails, so finish here.
      this.finish(null, null);
    });
    child.on('close', (code, signal) => this.finish(code, signal));
  }

  /**
   * Graceful stop: SIGTERM (helper drains pending frames and exits 0),
   * escalating to SIGKILL after gracefulTimeoutMs. Resolves with the exit
   * summary. Safe to call more than once.
   */
  async stop(gracefulTimeoutMs = 3000): Promise<CaptureExit> {
    const child = this.child;
    if (child === null) throw new Error('CaptureProcess never started');
    if (this.exitResult !== null) return this.exitResult;
    child.kill('SIGTERM');
    const killTimer = setTimeout(() => child.kill('SIGKILL'), gracefulTimeoutMs);
    const exit = await this.waitForExit();
    clearTimeout(killTimer);
    return exit;
  }

  waitForExit(): Promise<CaptureExit> {
    if (this.exitResult !== null) return Promise.resolve(this.exitResult);
    return new Promise((resolve) => this.exitWaiters.push(resolve));
  }

  private onParseError(error: unknown): void {
    if (this.parseError !== null) return;
    if (!(error instanceof FrameParseError)) throw error;
    this.parseError = error;
    // Corrupt data plane has no resync point: kill hard, report via exit.
    this.child?.kill('SIGKILL');
  }

  private finish(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exited) return;
    this.exited = true;
    const errorCode = this.lastError?.code ?? null;
    const exit: CaptureExit = {
      code,
      signal,
      lastError: this.lastError,
      permissionDenied: errorCode !== null && PERMISSION_ERROR_CODES.has(errorCode),
      parseError: this.parseError,
      spawnError: this.spawnError,
    };
    this.exitResult = exit;
    this.emit('exit', exit);
    for (const waiter of this.exitWaiters.splice(0)) waiter(exit);
  }
}
