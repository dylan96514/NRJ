// Parser for the audio-capture helper's stderr protocol (Log.swift):
//   INFO <message>
//   WARN <message>
//   ERR <code>: <detail>
// Permission-denial details embed a System Settings deep link as
// `open "x-apple.systempreferences:..."` — extracted so the parent can offer
// an "open System Settings" action instead of crashing (CLAUDE.md hard
// problem #1).
import { StringDecoder } from 'node:string_decoder';

export type HelperLogLevel = 'info' | 'warn' | 'err' | 'unknown';

export interface HelperLogEvent {
  level: HelperLogLevel;
  /** Structured error code — only present for `err` lines. */
  code: string | null;
  message: string;
  /** System Settings deep link extracted from the message, if any. */
  settingsUrl: string | null;
  raw: string;
}

/** ERR codes that mean a TCC permission is missing (vs a runtime failure). */
export const PERMISSION_ERROR_CODES: ReadonlySet<string> = new Set([
  'mic_permission',
  'system_capture_permission',
]);

const ERR_RE = /^ERR (\S+): ?(.*)$/s;
const INFO_RE = /^INFO (.*)$/s;
const WARN_RE = /^WARN (.*)$/s;
const SETTINGS_URL_RE = /open "(x-apple\.systempreferences:[^"]+)"/;

export function parseHelperLogLine(raw: string): HelperLogEvent {
  const settingsUrl = SETTINGS_URL_RE.exec(raw)?.[1] ?? null;
  const err = ERR_RE.exec(raw);
  if (err !== null) {
    return { level: 'err', code: err[1] ?? null, message: err[2] ?? '', settingsUrl, raw };
  }
  const info = INFO_RE.exec(raw);
  if (info !== null) {
    return { level: 'info', code: null, message: info[1] ?? '', settingsUrl, raw };
  }
  const warn = WARN_RE.exec(raw);
  if (warn !== null) {
    return { level: 'warn', code: null, message: warn[1] ?? '', settingsUrl, raw };
  }
  // Off-protocol output (e.g. a Swift runtime message). Keep it, don't guess.
  return { level: 'unknown', code: null, message: raw, settingsUrl, raw };
}

/**
 * Splits a byte stream into lines, handling chunk boundaries mid-line and
 * mid-character (UTF-8 multibyte sequences — messages can contain Korean).
 */
export class LineSplitter {
  private readonly decoder = new StringDecoder('utf8');
  private pending = '';

  push(chunk: Buffer): string[] {
    this.pending += this.decoder.write(chunk);
    const lines = this.pending.split('\n');
    this.pending = lines.pop() ?? '';
    return lines.filter((line) => line.length > 0);
  }

  /** Flush any unterminated final line at stream end. */
  end(): string | null {
    const rest = this.pending + this.decoder.end();
    this.pending = '';
    return rest.length > 0 ? rest : null;
  }
}
