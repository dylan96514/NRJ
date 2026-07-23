import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';

import {
  LineSplitter,
  parseHelperLogLine,
  PERMISSION_ERROR_CODES,
} from '../src/main/helper/stderr.js';

describe('parseHelperLogLine', () => {
  it('parses INFO lines', () => {
    const event = parseHelperLogLine('INFO shutting down, flushing pending frames');
    expect(event.level).toBe('info');
    expect(event.code).toBeNull();
    expect(event.message).toBe('shutting down, flushing pending frames');
  });

  it('parses WARN lines', () => {
    const event = parseHelperLogLine('WARN screen-capture preflight negative; attempting anyway');
    expect(event.level).toBe('warn');
    expect(event.message).toMatch(/^screen-capture/);
  });

  it('parses ERR lines into code + detail', () => {
    const event = parseHelperLogLine('ERR system_capture_stopped: stream died mid-run: boom');
    expect(event.level).toBe('err');
    expect(event.code).toBe('system_capture_stopped');
    expect(event.message).toBe('stream died mid-run: boom');
  });

  it('extracts the System Settings deep link from permission denials', () => {
    const line =
      'ERR mic_permission: Microphone access not granted — grant it (open ' +
      '"x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone") and relaunch.';
    const event = parseHelperLogLine(line);
    expect(event.code).toBe('mic_permission');
    expect(event.settingsUrl).toBe(
      'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
    );
    expect(PERMISSION_ERROR_CODES.has(event.code ?? '')).toBe(true);
  });

  it('classifies off-protocol lines as unknown without discarding them', () => {
    const event = parseHelperLogLine('Fatal error: something swift printed');
    expect(event.level).toBe('unknown');
    expect(event.message).toBe('Fatal error: something swift printed');
  });
});

describe('LineSplitter', () => {
  it('splits complete lines and holds partial ones', () => {
    const splitter = new LineSplitter();
    expect(splitter.push(Buffer.from('INFO a\nINFO b\nWAR'))).toEqual(['INFO a', 'INFO b']);
    expect(splitter.push(Buffer.from('N c\n'))).toEqual(['WARN c']);
    expect(splitter.end()).toBeNull();
  });

  it('flushes an unterminated final line on end()', () => {
    const splitter = new LineSplitter();
    expect(splitter.push(Buffer.from('ERR x: partial'))).toEqual([]);
    expect(splitter.end()).toBe('ERR x: partial');
  });

  it('handles UTF-8 multibyte characters split across chunks', () => {
    const bytes = Buffer.from('INFO 누룽지 준비됨\n', 'utf8');
    const splitter = new LineSplitter();
    const lines: string[] = [];
    for (const byte of bytes) lines.push(...splitter.push(Buffer.from([byte])));
    expect(lines).toEqual(['INFO 누룽지 준비됨']);
  });

  it('drops empty lines', () => {
    const splitter = new LineSplitter();
    expect(splitter.push(Buffer.from('\n\nINFO x\n\n'))).toEqual(['INFO x']);
  });
});
