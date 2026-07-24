import { afterEach, describe, expect, it, vi } from 'vitest';

import { RtzrAuth, RtzrProvider, sanitizeRtzrKeywords } from '../src/main/asr/rtzr.js';
import type { AsrSegmentEvent, AsrSession } from '../src/main/asr/provider.js';
import {
  pcmMs,
  startMockAuthServer,
  startMockServer,
  waitUntil,
  type MockAuthServer,
  type MockServer,
} from './helpers/mock-ws.js';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(cleanups.splice(0).map((fn) => fn()));
});

function freshToken(): { access_token: string; expire_at: number } {
  return { access_token: 'jwt-token', expire_at: Math.floor(Date.now() / 1000) + 6 * 3600 };
}

async function startBackends(): Promise<{ ws: MockServer; auth: MockAuthServer }> {
  const [ws, auth] = await Promise.all([startMockServer(), startMockAuthServer(freshToken())]);
  cleanups.push(ws.close, auth.close);
  return { ws, auth };
}

async function startSession(
  ws: MockServer,
  auth: MockAuthServer,
  glossaryTerms?: string[],
): Promise<{ session: AsrSession; segments: AsrSegmentEvent[]; errors: Error[] }> {
  const provider = new RtzrProvider({
    clientId: 'cid',
    clientSecret: 'secret',
    authUrl: auth.url,
    baseUrl: ws.url,
    backoffBaseMs: 10,
    backoffCapMs: 20,
    stopFlushTimeoutMs: 300,
  });
  const session = await provider.start({
    langMode: 'ko',
    ...(glossaryTerms ? { glossaryTerms } : {}),
  });
  cleanups.push(() => session.stop());
  const segments: AsrSegmentEvent[] = [];
  const errors: Error[] = [];
  session.on('segment', (s) => segments.push(s));
  session.on('error', (e) => errors.push(e));
  return { session, segments, errors };
}

describe('sanitizeRtzrKeywords', () => {
  it('keeps valid Korean terms and drops unusable ones with a warning', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = sanitizeRtzrKeywords([
      '카카오',
      ' 스캐폴드 ',
      'Kakao', // no Hangul — RTZR needs Korean phonetics
      '콜론:점수', // ':' is wire syntax
      '아', // fine
      '아주아주아주아주아주아주아주긴키워드입니다', // >20 chars
      '',
    ]);
    expect(result).toEqual(['카카오', '스캐폴드', '아']);
    expect(warn).toHaveBeenCalledTimes(3);
  });

  it('caps at 100 keywords', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const terms = Array.from({ length: 120 }, (_, i) => `키워드${i}`);
    expect(sanitizeRtzrKeywords(terms)).toHaveLength(100);
  });
});

describe('RtzrAuth', () => {
  it('form-encodes credentials and caches the token across calls', async () => {
    const auth = await startMockAuthServer(freshToken());
    cleanups.push(auth.close);
    const client = new RtzrAuth('cid', 'secret', auth.url);
    expect(await client.getToken()).toBe('jwt-token');
    expect(await client.getToken()).toBe('jwt-token');
    expect(auth.requests).toHaveLength(1);
    expect(auth.requests[0]?.contentType).toBe('application/x-www-form-urlencoded');
    expect(auth.requests[0]?.body).toBe('client_id=cid&client_secret=secret');
  });

  it('refreshes when the token is near expiry', async () => {
    const auth = await startMockAuthServer({
      access_token: 'stale',
      expire_at: Math.floor(Date.now() / 1000) + 30, // inside the 60s refresh window
    });
    cleanups.push(auth.close);
    const client = new RtzrAuth('cid', 'secret', auth.url);
    await client.getToken();
    auth.respondWith.json = freshToken();
    expect(await client.getToken()).toBe('jwt-token');
    expect(auth.requests).toHaveLength(2);
  });

  it('deduplicates concurrent fetches (two channel sockets, one token call)', async () => {
    const auth = await startMockAuthServer(freshToken());
    cleanups.push(auth.close);
    const client = new RtzrAuth('cid', 'secret', auth.url);
    await Promise.all([client.getToken(), client.getToken()]);
    expect(auth.requests).toHaveLength(1);
  });
});

describe('RtzrProvider', () => {
  it('routes ko and mixed (fallback pending D1), rejects en', async () => {
    const provider = new RtzrProvider({ clientId: 'c', clientSecret: 's' });
    expect(provider.supports('ko')).toBe(true);
    expect(provider.supports('mixed')).toBe(true);
    await expect(provider.start({ langMode: 'en' })).rejects.toThrow(/routed for 'ko'\/'mixed'/);
  });

  it('opens one Bearer-authed socket per channel with sommers_ko verbatim params', async () => {
    const { ws, auth } = await startBackends();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await startSession(ws, auth, ['카카오', 'Kakao']);
    await waitUntil(() => ws.connections.length === 2, 'both channel sockets');

    expect(auth.requests).toHaveLength(1); // shared RtzrAuth: one token for two sockets
    for (const conn of ws.connections) {
      expect(conn.headers.authorization).toBe('Bearer jwt-token');
      const q = conn.url.searchParams;
      expect(q.get('sample_rate')).toBe('16000');
      expect(q.get('encoding')).toBe('LINEAR16');
      expect(q.get('model_name')).toBe('sommers_ko');
      expect(q.get('use_itn')).toBe('true'); // digits everywhere (Dylan's call, 2026-07-23)
      expect(q.get('use_punctuation')).toBe('true');
      expect(q.get('keywords')).toBe('카카오'); // non-Hangul term filtered out
    }
  });

  it('maps results to channel-tagged segments in meeting-ms', async () => {
    const { ws, auth } = await startBackends();
    const { session, segments } = await startSession(ws, auth);
    await waitUntil(() => ws.connections.length === 2, 'both channel sockets');

    session.sendAudio('system', pcmMs(100));
    await waitUntil(() => ws.connections.some((c) => c.binary.length > 0), 'system audio');
    const system = ws.connections.find((c) => c.binary.length > 0);
    if (system === undefined) throw new Error('unreachable');

    system.ws.send(
      JSON.stringify({
        seq: 0,
        start_at: 500,
        duration: 1200,
        final: false,
        alternatives: [{ text: '카카오 미팅 시작하겠습니다' }],
      }),
    );
    system.ws.send(
      JSON.stringify({
        seq: 1,
        start_at: 500,
        duration: 1300,
        final: true,
        alternatives: [{ text: '카카오 미팅 시작하겠습니다.' }],
      }),
    );
    await waitUntil(() => segments.length === 2, 'two segments');
    expect(segments[0]).toEqual({
      channel: 'system',
      text: '카카오 미팅 시작하겠습니다',
      isFinal: false,
      tStartMs: 500,
      tEndMs: 1700,
    });
    expect(segments[1]?.isFinal).toBe(true);
  });

  it('fails fatally when credentials are rejected (HTTP 401 on authenticate)', async () => {
    const ws = await startMockServer();
    const auth = await startMockAuthServer({ error: 'unauthorized' });
    auth.respondWith.status = 401;
    cleanups.push(ws.close, auth.close);
    const { errors } = await startSession(ws, auth);
    await waitUntil(() => errors.length > 0, 'fatal auth error');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toMatch(/rejected credentials: HTTP 401/);
    expect(ws.connections).toHaveLength(0); // never got past auth
  });

  it('retries (not fatal) on transient authenticate failures, then connects', async () => {
    const ws = await startMockServer();
    const auth = await startMockAuthServer({ error: 'flaky' });
    auth.respondWith.status = 503;
    cleanups.push(ws.close, auth.close);
    await startSession(ws, auth);
    await waitUntil(() => auth.requests.length >= 2, 'auth retry');
    auth.respondWith.status = 200;
    auth.respondWith.json = freshToken();
    await waitUntil(() => ws.connections.length === 2, 'sockets after recovery');
  });

  it('stop() sends EOS and still delivers the flushed final', async () => {
    const { ws, auth } = await startBackends();
    const { session, segments } = await startSession(ws, auth);
    await waitUntil(() => ws.connections.length === 2, 'both channel sockets');

    for (const conn of ws.connections) {
      conn.ws.on('message', (data, isBinary) => {
        if (isBinary || String(data) !== 'EOS') return;
        conn.ws.send(
          JSON.stringify({
            seq: 9,
            start_at: 0,
            duration: 300,
            final: true,
            alternatives: [{ text: '마지막 문장' }],
          }),
        );
        conn.ws.close();
      });
    }
    session.sendAudio('mic', pcmMs(100));
    await session.stop();
    expect(segments.filter((s) => s.text === '마지막 문장')).toHaveLength(2);
    expect(ws.connections.every((c) => c.texts.includes('EOS'))).toBe(true);
  });
});
