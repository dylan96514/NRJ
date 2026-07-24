import { afterEach, describe, expect, it, vi } from 'vitest';

import { SonioxProvider } from '../src/main/asr/soniox.js';
import type { AsrSegmentEvent, AsrSession, AsrSessionStatus } from '../src/main/asr/provider.js';
import { pcmMs, startMockServer, waitUntil, type MockServer } from './helpers/mock-ws.js';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(cleanups.splice(0).map((fn) => fn()));
});

async function startSession(glossaryTerms?: string[]): Promise<{
  server: MockServer;
  session: AsrSession;
  segments: AsrSegmentEvent[];
  statuses: AsrSessionStatus[];
  errors: Error[];
}> {
  const server = await startMockServer();
  cleanups.push(server.close);
  const provider = new SonioxProvider({
    apiKey: 'soniox-key',
    baseUrl: server.url,
    backoffBaseMs: 10,
    backoffCapMs: 20,
    stopFlushTimeoutMs: 300,
  });
  const session = await provider.start({
    langMode: 'mixed',
    ...(glossaryTerms ? { glossaryTerms } : {}),
  });
  cleanups.push(() => session.stop());
  const segments: AsrSegmentEvent[] = [];
  const statuses: AsrSessionStatus[] = [];
  const errors: Error[] = [];
  session.on('segment', (s) => segments.push(s));
  session.on('status', (s) => statuses.push(s));
  session.on('error', (e) => errors.push(e));
  return { server, session, segments, statuses, errors };
}

function token(
  text: string,
  startMs: number,
  endMs: number,
  isFinal: boolean,
): Record<string, unknown> {
  return { text, start_ms: startMs, end_ms: endMs, is_final: isFinal, confidence: 0.95 };
}

describe('SonioxProvider', () => {
  it('routes mixed only (candidate pending D1)', async () => {
    const provider = new SonioxProvider({ apiKey: 'k' });
    expect(provider.supports('mixed')).toBe(true);
    expect(provider.supports('ko')).toBe(false);
    await expect(provider.start({ langMode: 'en' })).rejects.toThrow(/routed for 'mixed'/);
  });

  it('sends auth + config as the first message on each channel socket', async () => {
    const { server } = await startSession(['Kakao', '카카오']);
    await waitUntil(() => server.connections.length === 2, 'both channel sockets');
    await waitUntil(() => server.connections.every((c) => c.texts.length >= 1), 'config frames');

    for (const conn of server.connections) {
      const config = JSON.parse(conn.texts[0] ?? '{}') as Record<string, unknown>;
      expect(config['api_key']).toBe('soniox-key');
      expect(config['model']).toBe('stt-rt-v5');
      expect(config['audio_format']).toBe('pcm_s16le');
      expect(config['sample_rate']).toBe(16000);
      expect(config['num_channels']).toBe(1);
      expect(config['language_hints']).toEqual(['ko', 'en']);
      expect(config['context']).toEqual({ terms: ['Kakao', '카카오'] });
    }
  });

  it('aggregates token batches: finals once (trailing word carried), rolling interims', async () => {
    const { server, session, segments } = await startSession();
    await waitUntil(() => server.connections.length === 2, 'both channel sockets');

    session.sendAudio('mic', pcmMs(100));
    await waitUntil(() => server.connections.some((c) => c.binary.length > 0), 'mic audio');
    const mic = server.connections.find((c) => c.binary.length > 0);
    if (mic === undefined) throw new Error('unreachable');

    mic.ws.send(
      JSON.stringify({
        tokens: [
          token('카카오', 100, 400, true),
          token(' 미팅은', 400, 700, true), // may continue mid-word → held back
          token(' on', 700, 850, false),
          token('boarding', 850, 950, false),
        ],
        final_audio_proc_ms: 700,
      }),
    );
    await waitUntil(() => segments.length === 2, 'final + interim segments');
    expect(segments[0]).toEqual({
      channel: 'mic',
      text: '카카오',
      isFinal: true,
      tStartMs: 100,
      tEndMs: 700,
    });
    expect(segments[1]).toEqual({
      channel: 'mic',
      text: 'onboarding',
      isFinal: false,
      tStartMs: 700,
      tEndMs: 950,
    });

    // A later batch completing the word joins seamlessly: 미팅은 + 요 → 미팅은요.
    mic.ws.send(
      JSON.stringify({ tokens: [token('요 시작', 700, 1200, true)], final_audio_proc_ms: 1200 }),
    );
    await waitUntil(() => segments.length === 3, 'carried word completed');
    expect(segments[2]).toMatchObject({ text: '미팅은요', isFinal: true });

    mic.ws.send(JSON.stringify({ finished: true })); // flushes the held '시작'
    await waitUntil(() => segments.length === 4, 'carry flushed on finished');
    expect(segments[3]).toMatchObject({ text: '시작', isFinal: true });
  });

  it('treats in-stream auth errors as fatal, reported once', async () => {
    const { server, errors, statuses } = await startSession();
    await waitUntil(() => server.connections.length === 2, 'both channel sockets');
    server.connections[0]?.ws.send(
      JSON.stringify({ error_code: 401, error_message: 'invalid api key' }),
    );
    await waitUntil(() => errors.length > 0, 'fatal error');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toMatch(/401: invalid api key/);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(statuses.filter((s) => s.state === 'reconnecting' && s.channel === 'mic')).toHaveLength(
      0,
    );
  });

  it('rolls the socket over on the 300-min session cap (413), no fatal, audio buffered', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { server, session, errors } = await startSession();
    await waitUntil(() => server.connections.length === 2, 'both channel sockets');

    session.sendAudio('mic', pcmMs(1000));
    await waitUntil(() => server.connections.some((c) => c.binary.length > 0), 'mic audio');
    const mic = server.connections.find((c) => c.binary.length > 0);
    if (mic === undefined) throw new Error('unreachable');

    mic.ws.send(JSON.stringify({ error_code: 413, error_message: 'session too long' }));
    await waitUntil(() => server.connections.length === 3, 'rollover socket');
    session.sendAudio('mic', pcmMs(200, 9));
    const rollover = server.connections[2];
    if (rollover === undefined) throw new Error('unreachable');
    await waitUntil(() => rollover.binary.length > 0, 'audio on rollover socket');
    expect(errors).toHaveLength(0);
    expect(session.gaps).toEqual([]);
    // Fresh socket got the config frame again before audio.
    expect((JSON.parse(rollover.texts[0] ?? '{}') as Record<string, unknown>)['model']).toBe(
      'stt-rt-v5',
    );
  });

  it('stop() sends the empty flush frame and still delivers the flushed final', async () => {
    const { server, session, segments } = await startSession();
    await waitUntil(() => server.connections.length === 2, 'both channel sockets');

    for (const conn of server.connections) {
      conn.ws.on('message', (data, isBinary) => {
        if (isBinary || String(data).length > 0) return; // only the empty flush frame
        conn.ws.send(JSON.stringify({ tokens: [token('마지막 final bit', 0, 300, true)] }));
        conn.ws.send(JSON.stringify({ finished: true }));
        conn.ws.close();
      });
    }
    session.sendAudio('mic', pcmMs(100));
    await session.stop();
    // Each channel: '마지막 final' emitted from the batch, 'bit' flushed by finished.
    for (const channel of ['mic', 'system'] as const) {
      const finals = segments.filter((s) => s.channel === channel && s.isFinal);
      expect(finals.map((s) => s.text).join(' ')).toBe('마지막 final bit');
    }
  });
});
