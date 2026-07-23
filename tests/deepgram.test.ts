import { Buffer } from 'node:buffer';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket as ServerSocket } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';

import { DeepgramProvider } from '../src/main/asr/deepgram.js';
import type {
  AsrSegmentEvent,
  AsrSession,
  AsrSessionStatus,
} from '../src/main/asr/provider.js';

interface MockConnection {
  ws: ServerSocket;
  url: URL;
  headers: IncomingMessage['headers'];
  binary: Buffer[];
  texts: string[];
}

interface MockServer {
  url: string;
  connections: MockConnection[];
  close(): Promise<void>;
}

const servers: MockServer[] = [];
const sessions: AsrSession[] = [];

async function startMockServer(): Promise<MockServer> {
  const httpServer: Server = createServer();
  const wss = new WebSocketServer({ server: httpServer });
  const connections: MockConnection[] = [];
  wss.on('connection', (ws, req) => {
    const conn: MockConnection = {
      ws,
      url: new URL(req.url ?? '/', 'http://localhost'),
      headers: req.headers,
      binary: [],
      texts: [],
    };
    ws.on('message', (data, isBinary) => {
      if (isBinary) conn.binary.push(Buffer.from(data as Buffer));
      else conn.texts.push(String(data));
    });
    connections.push(conn);
  });
  await new Promise<void>((resolve) => httpServer.listen(0, resolve));
  const { port } = httpServer.address() as AddressInfo;
  const server: MockServer = {
    url: `ws://127.0.0.1:${port}`,
    connections,
    close: () =>
      new Promise((resolve) => {
        for (const conn of connections) conn.ws.terminate();
        wss.close(() => httpServer.close(() => resolve()));
      }),
  };
  servers.push(server);
  return server;
}

async function start401Server(): Promise<MockServer> {
  const httpServer: Server = createServer();
  httpServer.on('upgrade', (_req, socket) => {
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    socket.destroy();
  });
  await new Promise<void>((resolve) => httpServer.listen(0, resolve));
  const { port } = httpServer.address() as AddressInfo;
  const server: MockServer = {
    url: `ws://127.0.0.1:${port}`,
    connections: [],
    close: () => new Promise((resolve) => httpServer.close(() => resolve())),
  };
  servers.push(server);
  return server;
}

async function waitUntil(check: () => boolean, what: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function makeProvider(url: string): DeepgramProvider {
  return new DeepgramProvider({
    apiKey: 'test-key',
    baseUrl: url,
    backoffBaseMs: 10,
    backoffCapMs: 20,
    stopFlushTimeoutMs: 300,
  });
}

async function startSession(url: string, glossaryTerms?: string[]): Promise<{
  session: AsrSession;
  segments: AsrSegmentEvent[];
  statuses: AsrSessionStatus[];
  errors: Error[];
}> {
  const session = await makeProvider(url).start({
    langMode: 'en',
    ...(glossaryTerms ? { glossaryTerms } : {}),
  });
  sessions.push(session);
  const segments: AsrSegmentEvent[] = [];
  const statuses: AsrSessionStatus[] = [];
  const errors: Error[] = [];
  session.on('segment', (s) => segments.push(s));
  session.on('status', (s) => statuses.push(s));
  session.on('error', (e) => errors.push(e));
  return { session, segments, statuses, errors };
}

function pcmMs(ms: number, fill = 7): Buffer {
  return Buffer.alloc(32 * ms, fill);
}

function results(transcript: string, startS: number, durationS: number, isFinal: boolean): string {
  return JSON.stringify({
    type: 'Results',
    channel_index: [0, 1],
    start: startS,
    duration: durationS,
    is_final: isFinal,
    speech_final: isFinal,
    channel: { alternatives: [{ transcript, confidence: 0.99, words: [] }] },
  });
}

afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.stop()));
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

describe('DeepgramProvider', () => {
  it('routes en only', async () => {
    const provider = makeProvider('ws://127.0.0.1:1');
    await expect(provider.start({ langMode: 'ko' })).rejects.toThrow(/routed for 'en'/);
    expect(provider.supports('en')).toBe(true);
    expect(provider.supports('mixed')).toBe(false);
  });

  it('opens one socket per channel with auth header, nova-3 params, and keyterms', async () => {
    const server = await startMockServer();
    await startSession(server.url, ['Kakao', 'Scafold']);
    await waitUntil(() => server.connections.length === 2, 'both channel sockets');

    for (const conn of server.connections) {
      expect(conn.headers.authorization).toBe('Token test-key');
      const q = conn.url.searchParams;
      expect(q.get('model')).toBe('nova-3');
      expect(q.get('language')).toBe('en');
      expect(q.get('encoding')).toBe('linear16');
      expect(q.get('sample_rate')).toBe('16000');
      expect(q.get('interim_results')).toBe('true');
      expect(q.get('punctuate')).toBe('true');
      expect(q.get('smart_format')).toBeNull(); // verbatim: numbers stay as spoken
      expect(q.getAll('keyterm')).toEqual(['Kakao', 'Scafold']);
    }
  });

  it('maps Results to channel-tagged segments in meeting-ms, skipping empty interims', async () => {
    const server = await startMockServer();
    const { session, segments } = await startSession(server.url);
    await waitUntil(() => server.connections.length === 2, 'both channel sockets');

    // Label the mic connection by the audio it receives.
    session.sendAudio('mic', pcmMs(100));
    await waitUntil(() => server.connections.some((c) => c.binary.length > 0), 'mic audio');
    const mic = server.connections.find((c) => c.binary.length > 0);
    if (mic === undefined) throw new Error('unreachable');

    mic.ws.send(results('', 0, 0.2, false)); // silence interim → skipped
    mic.ws.send(results('hello there', 0.5, 1.0, false));
    mic.ws.send(results('hello there.', 0.5, 1.2, true));
    await waitUntil(() => segments.length === 2, 'two segments');

    expect(segments[0]).toEqual({
      channel: 'mic',
      text: 'hello there',
      isFinal: false,
      tStartMs: 500,
      tEndMs: 1500,
    });
    expect(segments[1]?.isFinal).toBe(true);
    expect(segments[1]?.tEndMs).toBe(1700);
  });

  it('reconnects after a server-side drop, drains buffered audio, and offsets timestamps', async () => {
    const server = await startMockServer();
    const { session, segments, statuses } = await startSession(server.url);
    await waitUntil(() => server.connections.length === 2, 'both channel sockets');

    session.sendAudio('mic', pcmMs(1000));
    await waitUntil(() => server.connections.some((c) => c.binary.length > 0), 'mic audio');
    const mic = server.connections.find((c) => c.binary.length > 0);
    if (mic === undefined) throw new Error('unreachable');

    mic.ws.close(); // provider-side drop
    await waitUntil(
      () => statuses.some((s) => s.state === 'reconnecting' && s.channel === 'mic'),
      'reconnecting status',
    );
    session.sendAudio('mic', pcmMs(500, 9)); // streamed while down — must NOT be lost

    await waitUntil(() => server.connections.length === 3, 'mic reconnect');
    const micRetry = server.connections[2];
    if (micRetry === undefined) throw new Error('unreachable');
    await waitUntil(() => micRetry.binary.length > 0, 'buffered audio drained');
    expect(Buffer.concat(micRetry.binary).length).toBe(32 * 500);

    // New socket's time 0 = first byte it heard = meeting-ms 1000.
    micRetry.ws.send(results('after the drop', 0, 0.5, true));
    await waitUntil(() => segments.length === 1, 'post-reconnect segment');
    expect(segments[0]).toMatchObject({ tStartMs: 1000, tEndMs: 1500, text: 'after the drop' });
    expect(session.gaps).toEqual([]);
  });

  it('records coalesced gaps when the buffer bound overflows and on unflushed stop', async () => {
    const provider = new DeepgramProvider({
      apiKey: 'test-key',
      baseUrl: 'ws://127.0.0.1:1', // nothing listening: permanently reconnecting
      backoffBaseMs: 10,
      backoffCapMs: 20,
      maxBufferedMs: 100,
    });
    const session = await provider.start({ langMode: 'en' });
    sessions.push(session);

    session.sendAudio('mic', pcmMs(100));
    session.sendAudio('mic', pcmMs(100));
    session.sendAudio('mic', pcmMs(100));
    await session.stop(); // remaining buffer can't be flushed anywhere
    expect(session.gaps).toEqual([{ channel: 'mic', tStartMs: 0, tEndMs: 300 }]);
  });

  it('treats HTTP 401 as fatal (no retry storm) and reports it once', async () => {
    const server = await start401Server();
    const { statuses, errors } = await startSession(server.url);
    await waitUntil(() => errors.length > 0, 'fatal error');

    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toMatch(/HTTP 401/);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(statuses.filter((s) => s.state === 'reconnecting')).toHaveLength(0);
  });

  it('stop() sends CloseStream and still delivers the flushed final', async () => {
    const server = await startMockServer();
    const { session, segments } = await startSession(server.url);
    await waitUntil(() => server.connections.length === 2, 'both channel sockets');

    for (const conn of server.connections) {
      conn.ws.on('message', (data, isBinary) => {
        if (isBinary) return;
        const message = JSON.parse(String(data)) as { type?: string };
        if (message.type === 'CloseStream') {
          conn.ws.send(results('final flush', 0, 0.3, true));
          conn.ws.close();
        }
      });
    }
    session.sendAudio('mic', pcmMs(100));
    await session.stop();
    expect(segments.filter((s) => s.text === 'final flush')).toHaveLength(2);
    expect(server.connections.every((c) => c.texts.some((t) => t.includes('CloseStream')))).toBe(
      true,
    );
  });
});
