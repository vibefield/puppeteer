import { rm } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  createUnixWebSocketTapProxy,
  createWebSocketTapProxy,
  wsOverTcpTransport,
  wsOverUnixTransport,
} from './ws-transport.js';
import { defaultAppServerTransportKind } from './app-server-process.js';

function frame(opcode: number, payload: Buffer, options: { fin?: boolean; masked?: boolean } = {}): Buffer {
  const fin = options.fin ?? true;
  const maskedFrame = options.masked ?? false;
  const mask = Buffer.from([1, 2, 3, 4]);
  if (payload.length >= 126) throw new Error('test frame is too large');
  const first = (fin ? 0x80 : 0) | opcode;
  if (!maskedFrame) return Buffer.concat([Buffer.from([first, payload.length]), payload]);
  const masked = Buffer.alloc(payload.length);
  for (let index = 0; index < payload.length; index++) masked[index] = payload[index]! ^ mask[index % 4]!;
  return Buffer.concat([Buffer.from([first, 0x80 | payload.length]), mask, masked]);
}

// Node maps filesystem socket paths to named pipes on Windows, while Codex uses
// loopback WebSocket there. Keep the POSIX-specific checks and exercise the
// endpoint-neutral TCP path on every platform below.
const posix = process.platform !== 'win32';

describe('Codex app-server endpoint selection', () => {
  it('uses UDS on POSIX and loopback WebSocket on Windows', () => {
    expect(defaultAppServerTransportKind('darwin')).toBe('unix');
    expect(defaultAppServerTransportKind('linux')).toBe('unix');
    expect(defaultAppServerTransportKind('win32')).toBe('websocket');
  });
});

describe.skipIf(!posix)('createUnixWebSocketTapProxy', () => {
  it('forwards bytes unchanged while observing a masked TUI thread/resume request', async () => {
    const upstreamPath = join(realpathSync(tmpdir()), `cx-up-${process.pid}.sock`);
    const upstreamBytes: Buffer[] = [];
    const upstream = createServer((socket) => socket.on('data', (chunk) => upstreamBytes.push(chunk)));
    await new Promise<void>((resolve, reject) => {
      upstream.once('error', reject);
      upstream.listen(upstreamPath, resolve);
    });
    const observed: unknown[] = [];
    const tap = createUnixWebSocketTapProxy(upstreamPath, (message) => observed.push(message));
    await tap.ready();
    const client = createConnection(tap.socketPath);
    await new Promise<void>((resolve, reject) => {
      client.once('connect', resolve);
      client.once('error', reject);
    });
    const message = JSON.stringify({ method: 'thread/resume', params: { threadId: 'thread-from-picker' } });
    const midpoint = Math.floor(message.length / 2);
    const sent = Buffer.concat([
      Buffer.from('GET / HTTP/1.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'),
      frame(0x1, Buffer.from(message.slice(0, midpoint)), { fin: false, masked: true }),
      frame(0x0, Buffer.from(message.slice(midpoint)), { masked: true }),
    ]);
    client.write(sent);

    await vi.waitFor(() => expect(observed).toEqual([JSON.parse(message)]));
    await vi.waitFor(() => expect(Buffer.concat(upstreamBytes)).toEqual(sent));

    client.destroy();
    await tap.dispose();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(upstreamPath, { force: true });
  });
});

describe('createWebSocketTapProxy over TCP', () => {
  it('forwards bytes unchanged while observing a native resume request', async () => {
    const upstreamBytes: Buffer[] = [];
    const upstream = createServer((socket) => socket.on('data', (chunk) => upstreamBytes.push(chunk)));
    await new Promise<void>((resolve, reject) => {
      upstream.once('error', reject);
      upstream.listen(0, '127.0.0.1', resolve);
    });
    const upstreamAddress = upstream.address();
    if (!upstreamAddress || typeof upstreamAddress === 'string') throw new Error('upstream did not bind TCP');
    const observed: unknown[] = [];
    const tap = createWebSocketTapProxy(
      { kind: 'websocket', url: `ws://127.0.0.1:${upstreamAddress.port}` },
      (message) => observed.push(message),
    );
    await tap.ready();
    const tapEndpoint = tap.endpoint();
    expect(tapEndpoint.kind).toBe('websocket');
    if (tapEndpoint.kind !== 'websocket') throw new Error('tap did not bind TCP');
    const tapAddress = new URL(tapEndpoint.url);
    const client = createConnection({ host: tapAddress.hostname, port: Number(tapAddress.port) });
    await new Promise<void>((resolve, reject) => {
      client.once('connect', resolve);
      client.once('error', reject);
    });
    const message = JSON.stringify({ method: 'thread/resume', params: { threadId: 'thread-from-windows-picker' } });
    const sent = Buffer.concat([
      Buffer.from('GET / HTTP/1.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'),
      frame(0x1, Buffer.from(message), { masked: true }),
    ]);
    client.write(sent);

    await vi.waitFor(() => expect(observed).toEqual([JSON.parse(message)]));
    await vi.waitFor(() => expect(Buffer.concat(upstreamBytes)).toEqual(sent));

    client.destroy();
    await tap.dispose();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });
});

describe('createWebSocketTapProxy reading the answers', () => {
  it('reads the server frames only while a request waits, and forwards every byte unchanged both ways', async () => {
    let serverSide: import('node:net').Socket | undefined;
    const upstreamBytes: Buffer[] = [];
    const upstream = createServer((socket) => {
      serverSide = socket;
      socket.on('data', (chunk) => upstreamBytes.push(chunk));
    });
    await new Promise<void>((resolve, reject) => {
      upstream.once('error', reject);
      upstream.listen(0, '127.0.0.1', resolve);
    });
    const upstreamAddress = upstream.address();
    if (!upstreamAddress || typeof upstreamAddress === 'string') throw new Error('upstream did not bind TCP');
    let waiting = false;
    const answers: unknown[] = [];
    const tap = createWebSocketTapProxy(
      { kind: 'websocket', url: `ws://127.0.0.1:${upstreamAddress.port}` },
      () => undefined,
      { waiting: () => waiting, message: (message) => answers.push(message) },
    );
    await tap.ready();
    const tapEndpoint = tap.endpoint();
    if (tapEndpoint.kind !== 'websocket') throw new Error('tap did not bind TCP');
    const tapAddress = new URL(tapEndpoint.url);
    const client = createConnection({ host: tapAddress.hostname, port: Number(tapAddress.port) });
    const clientBytes: Buffer[] = [];
    client.on('data', (chunk) => clientBytes.push(chunk));
    await new Promise<void>((resolve, reject) => {
      client.once('connect', resolve);
      client.once('error', reject);
    });
    const request = Buffer.concat([
      Buffer.from('GET / HTTP/1.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'),
      frame(0x1, Buffer.from(JSON.stringify({ id: 1, method: 'thread/start', params: {} })), { masked: true }),
    ]);
    client.write(request);
    await vi.waitFor(() => expect(serverSide).toBeDefined());
    await vi.waitFor(() => expect(Buffer.concat(upstreamBytes)).toEqual(request));

    // the upgrade's answer and a frame that arrives while nothing waits: framed, never parsed
    const quiet = Buffer.concat([
      Buffer.from('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'),
      frame(0x1, Buffer.from(JSON.stringify({ method: 'turn/started', params: { threadId: 't-1' } }))),
    ]);
    serverSide!.write(quiet);
    await vi.waitFor(() => expect(Buffer.concat(clientBytes)).toEqual(quiet));
    expect(answers).toEqual([]);

    // a request waits: the next answer is parsed and handed over, split across two frames as the server may send it
    waiting = true;
    const answer = JSON.stringify({ id: 1, result: { thread: { id: 't-new' } } });
    const midpoint = Math.floor(answer.length / 2);
    const loud = Buffer.concat([
      frame(0x1, Buffer.from(answer.slice(0, midpoint)), { fin: false }),
      frame(0x0, Buffer.from(answer.slice(midpoint))),
    ]);
    serverSide!.write(loud);
    await vi.waitFor(() => expect(answers).toEqual([JSON.parse(answer)]));
    await vi.waitFor(() => expect(Buffer.concat(clientBytes)).toEqual(Buffer.concat([quiet, loud])));

    client.destroy();
    await tap.dispose();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });
});

describe('createWebSocketTapProxy changing a client message on its way', () => {
  const UPGRADE = Buffer.from('GET / HTTP/1.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
  const request = (id: number, method: string, params: object = {}) => ({ id, method, params });
  const text = (message: unknown) => frame(0x1, Buffer.from(JSON.stringify(message)), { masked: true });
  const PING = frame(0x9, Buffer.from('still here'), { masked: true });
  const START = request(2, 'thread/start', { config: null });
  // Longer than one frame length field, one socket read and one byte a letter.
  const ANSWERED = { ...START, params: { config: { a: 1 }, developerInstructions: 'é'.repeat(70_000) } };

  /** What reaches the server when the client writes `sent` in pieces that respect no frame's edges. */
  async function arrivesAs(sent: Buffer, bytes: number): Promise<Buffer> {
    const arrived: Buffer[] = [];
    const upstream = createServer((socket) => socket.on('data', (chunk) => arrived.push(chunk)));
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const { port } = upstream.address() as { port: number };
    const tap = createWebSocketTapProxy(
      { kind: 'websocket', url: `ws://127.0.0.1:${port}` },
      () => undefined,
      undefined,
      (message) => ((message as { method: string }).method === 'thread/start' ? ANSWERED : undefined),
    );
    await tap.ready();
    const endpoint = tap.endpoint();
    if (endpoint.kind !== 'websocket') throw new Error('tap did not bind TCP');
    const client = createConnection({ host: '127.0.0.1', port: Number(new URL(endpoint.url).port) });
    client.setNoDelay(true);
    await new Promise<void>((resolve) => client.once('connect', resolve));
    for (let at = 0; at < sent.length; at += 7) {
      client.write(sent.subarray(at, at + 7));
      await new Promise((resolve) => setImmediate(resolve));
    }
    try {
      await vi.waitFor(() => expect(Buffer.concat(arrived).length).toBe(bytes));
    } finally {
      client.destroy();
      await tap.dispose();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
    return Buffer.concat(arrived);
  }

  /** The bytes of one masked text frame that needs the 64-bit length, and the message in it. */
  const LONG_FRAME = 14 + Buffer.byteLength(JSON.stringify(ANSWERED));
  function longFrame(bytes: Buffer): unknown {
    expect([bytes[0], bytes[1]]).toEqual([0x81, 0xff]);
    expect(Number(bytes.readBigUInt64BE(2))).toBe(bytes.length - 14);
    const mask = bytes.subarray(10, 14);
    const payload = Buffer.from(bytes.subarray(14).map((byte, index) => byte ^ mask[index % 4]!));
    return JSON.parse(payload.toString('utf8'));
  }

  it("sends what it is given in the message's place, and every other byte as it came", async () => {
    const before = Buffer.concat([UPGRADE, text(request(1, 'thread/read')), PING]);
    const after = Buffer.concat([text(request(3, 'turn/start')), PING]);
    const arrived = await arrivesAs(
      Buffer.concat([before, text(START), after]),
      before.length + LONG_FRAME + after.length,
    );
    expect(arrived.subarray(0, before.length)).toEqual(before);
    expect(longFrame(arrived.subarray(before.length, before.length + LONG_FRAME))).toEqual(ANSWERED);
    expect(arrived.subarray(before.length + LONG_FRAME)).toEqual(after);
  });

  it('reads a message in fragments whole, and lets a control frame inside it go first', async () => {
    const inTwo = (message: unknown): [Buffer, Buffer] => {
      const whole = Buffer.from(JSON.stringify(message));
      return [
        frame(0x1, whole.subarray(0, 9), { fin: false, masked: true }),
        frame(0x0, whole.subarray(9), { masked: true }),
      ];
    };
    const [first, last] = inTwo(request(1, 'thread/read'));
    const [begun, ended] = inTwo(START);
    const before = Buffer.concat([UPGRADE, PING, first, last, PING]);
    const arrived = await arrivesAs(
      Buffer.concat([UPGRADE, first, PING, last, begun, PING, ended]),
      before.length + LONG_FRAME,
    );
    expect(arrived.subarray(0, before.length)).toEqual(before);
    expect(longFrame(arrived.subarray(before.length))).toEqual(ANSWERED);
  });

  it('passes everything on as it came once the framing is one it does not know', async () => {
    const compressed = Buffer.from([0xc1, 0x82, 1, 2, 3, 4, 5, 6]);
    const sent = Buffer.concat([UPGRADE, text(request(1, 'thread/read')), compressed, text(START), PING]);
    expect(await arrivesAs(sent, sent.length)).toEqual(sent);
  });
});

describe.skipIf(!posix)('wsOverUnixTransport', () => {
  it('reassembles fragmented app-server responses before parsing JSON', async () => {
    const socketPath = join(realpathSync(tmpdir()), `cx-fragmented-${process.pid}.sock`);
    const message = JSON.stringify({ jsonrpc: '2.0', id: 7, result: { ok: true } });
    const midpoint = Math.floor(message.length / 2);
    const server = createServer((socket) => {
      let request = Buffer.alloc(0);
      socket.on('data', (chunk) => {
        request = Buffer.concat([request, chunk]);
        if (!request.includes('\r\n\r\n')) return;
        socket.write(
          Buffer.concat([
            Buffer.from('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'),
            frame(0x1, Buffer.from(message.slice(0, midpoint)), { fin: false }),
            frame(0x0, Buffer.from(message.slice(midpoint))),
          ]),
        );
        request = Buffer.alloc(0);
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, resolve);
    });

    const transport = wsOverUnixTransport(socketPath);
    const observed: unknown[] = [];
    transport.onMessage((value) => observed.push(value));
    await vi.waitFor(() => expect(observed).toEqual([JSON.parse(message)]));

    transport.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(socketPath, { force: true });
  });
});

describe('wsOverTcpTransport', () => {
  it('reassembles fragmented app-server responses before parsing JSON', async () => {
    const message = JSON.stringify({ jsonrpc: '2.0', id: 9, result: { windows: true } });
    const midpoint = Math.floor(message.length / 2);
    const server = createServer((socket) => {
      let request = Buffer.alloc(0);
      socket.on('data', (chunk) => {
        request = Buffer.concat([request, chunk]);
        if (!request.includes('\r\n\r\n')) return;
        socket.write(
          Buffer.concat([
            Buffer.from('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'),
            frame(0x1, Buffer.from(message.slice(0, midpoint)), { fin: false }),
            frame(0x0, Buffer.from(message.slice(midpoint))),
          ]),
        );
        request = Buffer.alloc(0);
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test app-server did not bind TCP');

    const transport = wsOverTcpTransport(`ws://127.0.0.1:${address.port}`);
    const observed: unknown[] = [];
    transport.onMessage((value) => observed.push(value));
    await vi.waitFor(() => expect(observed).toEqual([JSON.parse(message)]));

    await transport.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
});
