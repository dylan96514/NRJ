// Shared mock infrastructure for provider tests: a local WebSocket server
// that records connections/messages, an upgrade-rejecting server for auth
// failures, and a fake HTTP token endpoint (RTZR-style auth).
import { Buffer } from 'node:buffer';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket as ServerSocket } from 'ws';

export interface MockConnection {
  ws: ServerSocket;
  url: URL;
  headers: IncomingMessage['headers'];
  binary: Buffer[];
  texts: string[];
}

export interface MockServer {
  url: string;
  connections: MockConnection[];
  close(): Promise<void>;
}

export async function startMockServer(): Promise<MockServer> {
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
  return {
    url: `ws://127.0.0.1:${port}`,
    connections,
    close: () =>
      new Promise((resolve) => {
        for (const conn of connections) conn.ws.terminate();
        wss.close(() => httpServer.close(() => resolve()));
      }),
  };
}

export async function startRejectingServer(statusLine: string): Promise<MockServer> {
  const httpServer: Server = createServer();
  httpServer.on('upgrade', (_req, socket) => {
    socket.write(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  });
  await new Promise<void>((resolve) => httpServer.listen(0, resolve));
  const { port } = httpServer.address() as AddressInfo;
  return {
    url: `ws://127.0.0.1:${port}`,
    connections: [],
    close: () => new Promise((resolve) => httpServer.close(() => resolve())),
  };
}

export interface MockAuthServer {
  url: string;
  requests: Array<{ body: string; contentType: string | undefined }>;
  /** Change what the next responses return. */
  respondWith: { status: number; json: unknown };
  close(): Promise<void>;
}

export async function startMockAuthServer(initialJson: unknown): Promise<MockAuthServer> {
  const requests: MockAuthServer['requests'] = [];
  const state: MockAuthServer['respondWith'] = { status: 200, json: initialJson };
  const httpServer: Server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8');
    });
    req.on('end', () => {
      requests.push({ body, contentType: req.headers['content-type'] });
      res.writeHead(state.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(state.json));
    });
  });
  await new Promise<void>((resolve) => httpServer.listen(0, resolve));
  const { port } = httpServer.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/v1/authenticate`,
    requests,
    respondWith: state,
    close: () => new Promise((resolve) => httpServer.close(() => resolve())),
  };
}

export async function waitUntil(
  check: () => boolean,
  what: string,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** PCM buffer covering `ms` milliseconds at 16kHz mono s16le. */
export function pcmMs(ms: number, fill = 7): Buffer {
  return Buffer.alloc(32 * ms, fill);
}
