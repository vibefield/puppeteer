import { rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createConnection, createServer, type Socket } from 'node:net';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  connectAppServerEndpoint,
  createUnixWebSocketTapProxy,
  createWebSocketTapProxy,
  wsOverTcpTransport,
  wsOverUnixTransport,
  type AppServerEndpoint,
} from './ws-transport.js';
import { AppServerToken } from './app-server-token.js';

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
      {
        waiting: (frame) => waiting || frame.includes('settings/updated'),
        message: (message) => answers.push(message),
      },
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

    // nothing waits, and one is looked for by what its bytes say
    const settings = { method: 'thread/settings/updated', params: { threadId: 't-1' } };
    const wanted = frame(0x1, Buffer.from(JSON.stringify(settings)));
    serverSide!.write(wanted);
    await vi.waitFor(() => expect(answers.splice(0)).toEqual([settings]));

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
    await vi.waitFor(() => expect(Buffer.concat(clientBytes)).toEqual(Buffer.concat([quiet, wanted, loud])));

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

describe("the door of a run's app-server", () => {
  const UPGRADED = 'HTTP/1.1 101 Switching Protocols';
  const TURNED_AWAY = 'HTTP/1.1 409 Conflict';
  const ASKED_WHO = 'HTTP/1.1 401 Unauthorized';
  const closers: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
  });

  /** A listener in the app-server's manner: it lets in who brings the word its command line shows the digest of. */
  async function appServer(token: AppServerToken) {
    const requests: string[] = [];
    const inside = new Set<Socket>();
    const server = createServer((socket) => {
      socket.on('error', () => undefined);
      let request = '';
      socket.on('data', (chunk) => {
        if (inside.has(socket)) return void socket.write(frame(0x1, Buffer.from('{"id":1,"result":"served"}')));
        request += chunk.toString('latin1');
        const end = request.indexOf('\r\n\r\n');
        if (end < 0) return;
        requests.push(request.slice(0, end));
        const word = /^authorization: Bearer (.+)$/im.exec(requests.at(-1)!)?.[1] ?? '';
        if (createHash('sha256').update(word).digest('hex') !== token.digest)
          return void socket.end(`${ASKED_WHO}\r\nContent-Length: 0\r\n\r\n`);
        inside.add(socket);
        socket.once('close', () => inside.delete(socket));
        socket.write(`${UPGRADED}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const close = (): Promise<unknown> => {
      for (const socket of inside) socket.destroy();
      return new Promise((resolve) => server.close(resolve));
    };
    closers.push(close);
    const { port } = server.address() as { port: number };
    const endpoint: AppServerEndpoint = { kind: 'websocket', url: `ws://127.0.0.1:${port}`, token };
    return { endpoint, requests, inside, close };
  }

  /** A bare connection to a door, which says nothing yet. */
  function dial(door: AppServerEndpoint): Socket {
    const { hostname, port } = new URL(door.kind === 'unix' ? 'ws://localhost:1' : door.url);
    const socket = createConnection(
      door.kind === 'unix' ? { path: door.path } : { host: hostname, port: Number(port) },
    );
    socket.on('error', () => undefined);
    closers.push(async () => socket.destroy());
    return socket;
  }

  /** Someone who asks at a door as a WebSocket client does: how they are answered, and what they get if they are in. */
  async function arrive(door: AppServerEndpoint, headers: readonly string[] = []) {
    const socket = dial(door);
    let heard = '';
    const gone = new Promise<void>((resolve) => socket.once('close', () => resolve()));
    const status = new Promise<string>((resolve) => {
      socket.on('data', (chunk) => {
        heard += chunk.toString('latin1');
        if (heard.includes('\r\n\r\n')) resolve(heard.split('\r\n')[0]!);
      });
      void gone.then(() => resolve('hung up'));
    });
    const request = ['GET / HTTP/1.1', 'Host: localhost', 'Connection: Upgrade', 'Upgrade: websocket', ...headers];
    socket.write(`${request.join('\r\n')}\r\n\r\n`);
    return {
      status: await status,
      socket,
      gone,
      heard: () => heard,
      /** Whether the app-server answers a message sent now. */
      async served(): Promise<boolean> {
        const before = heard.length;
        socket.write(frame(0x1, Buffer.from('{"id":1}'), { masked: true }));
        await vi.waitFor(() => expect(heard.slice(before)).toContain('served'));
        return true;
      },
    };
  }
  const answered = (door: AppServerEndpoint, headers?: readonly string[]): Promise<string> =>
    arrive(door, headers).then(({ status }) => status);

  /** A run's app-server and the relay in front of it. */
  async function run(options: { open?: boolean; word?: string } = {}) {
    const token = new AppServerToken();
    const server = await appServer(token);
    const onGuest = vi.fn();
    const onTurnedAway = vi.fn();
    const relay = createWebSocketTapProxy(server.endpoint, () => undefined, undefined, undefined, {
      onGuest,
      onTurnedAway,
      ...options,
    });
    await relay.ready();
    closers.push(() => relay.dispose());
    return { token, server, relay, door: relay.endpoint(), onGuest, onTurnedAway };
  }

  it('is opened by the word alone, which every connection of ours brings', async () => {
    const { token, server } = await run();
    await expect(answered(server.endpoint)).resolves.toBe(ASKED_WHO);
    await expect(answered(server.endpoint, [`Authorization: Bearer ${token.digest}`])).resolves.toBe(ASKED_WHO);

    const ours = connectAppServerEndpoint(server.endpoint);
    const answers: unknown[] = [];
    ours.onMessage((message) => answers.push(message));
    ours.send({ id: 1 });
    await vi.waitFor(() => expect(answers).toEqual([{ id: 1, result: 'served' }]));
    await ours.close();
  });

  it('is opened for the TUI by the relay, and the TUI never learns the word', async () => {
    const { token, server, door } = await run();
    const word = token.bearer().replace('Bearer ', '');
    const tui = await arrive(door, ['Authorization: Bearer its-own', 'X-Codex-App-Server-Compression: zstd-stream-v1']);
    expect(tui.status).toBe(UPGRADED);
    await expect(tui.served()).resolves.toBe(true);
    expect(tui.heard()).not.toContain(word);
    // One word, ours. And no offer of a compression, under which the relay could read nothing.
    expect(server.requests[0]!.match(/^authorization:.*$/gim)).toEqual([`Authorization: ${token.bearer()}`]);
    expect(server.requests[0]).not.toMatch(/compression/i);
  });

  it('turns away whoever comes while the TUI is in, and says so once', async () => {
    const { server, door, onTurnedAway } = await run();
    const tui = await arrive(door);
    for (let knock = 0; knock < 3; knock += 1) await expect(answered(door)).resolves.toBe(TURNED_AWAY);
    expect(server.requests).toHaveLength(1);
    expect(onTurnedAway).toHaveBeenCalledOnce();
    await expect(tui.served()).resolves.toBe(true);
  });

  it('is opened by the word the TUI was given alone, where it was given one, and says once who had none', async () => {
    const { server, door, onGuest, onTurnedAway } = await run({ word: 'the-screen' });
    for (const headers of [
      [],
      ['Authorization: Bearer the-scree'],
      ['Authorization: Bearer the-screens'],
      ['Authorization: the-screen'],
      ['X: Bearer the-screen'],
    ])
      await expect(answered(door, headers)).resolves.toBe(TURNED_AWAY);
    expect(server.requests).toEqual([]);
    expect(onGuest).not.toHaveBeenCalled();
    expect(onTurnedAway).toHaveBeenCalledOnce();

    const tui = await arrive(door, ['authorization: Bearer the-screen']);
    await expect(tui.served()).resolves.toBe(true);
    expect(server.requests[0]).not.toContain('the-screen');
    // Another program can have read it, and still comes to a door with somebody in.
    await expect(answered(door, ['Authorization: Bearer the-screen'])).resolves.toBe(TURNED_AWAY);
    expect(onTurnedAway).toHaveBeenCalledTimes(2);
  });

  it('turns the TUI away when a stranger came before it, and says so', async () => {
    const { server, door, onTurnedAway } = await run();
    await expect(answered(door, ['User-Agent: a-stranger'])).resolves.toBe(UPGRADED);
    expect(onTurnedAway).not.toHaveBeenCalled();
    await expect(answered(door)).resolves.toBe(TURNED_AWAY);
    expect(onTurnedAway).toHaveBeenCalledOnce();
    expect(server.requests).toHaveLength(1);
  });

  it('lets the TUI in again after its connection dropped, counted, and nobody beside it', async () => {
    const { server, door, onGuest, onTurnedAway } = await run();
    for (let time = 1; time <= 3; time += 1) {
      const tui = await arrive(door);
      expect(tui.status).toBe(UPGRADED);
      await expect(answered(door)).resolves.toBe(TURNED_AWAY);
      expect(onGuest.mock.lastCall).toEqual([time]);
      expect(onTurnedAway).toHaveBeenCalledTimes(time);
      // From either end: the TUI leaves, or the app-server lets go of it.
      if (time === 1) tui.socket.end();
      else for (const socket of server.inside) socket.destroy();
      await tui.gone;
      await vi.waitFor(() => expect(server.inside.size).toBe(0));
    }
    await expect(answered(door)).resolves.toBe(UPGRADED);
  });

  it('gives the place of a guest that hung up to the next, whatever was still on its way to it', async () => {
    const { server, door } = await run();
    const { socket } = await arrive(door);
    socket.pause();
    for (const upstream of server.inside) upstream.write(Buffer.alloc(16 * 1024 * 1024));
    await new Promise((resolve) => setTimeout(resolve, 50));
    socket.end();
    await vi.waitFor(async () => expect(await answered(door)).toBe(UPGRADED));
  });

  it('lets go of a guest it cannot bring to the app-server', async () => {
    const { server, door } = await run();
    await server.close();
    for (let time = 1; time <= 2; time += 1) await expect(answered(door)).resolves.toBe('hung up');
  });

  it.each([[{}], [{ open: true }]])(
    'takes neither a web page, a plain request nor a caller who says nothing for the TUI (%j)',
    async (options) => {
      const { server, door, onTurnedAway } = await run(options);
      dial(door).write('GET / HTTP/1.1\r\n');
      await expect(answered(door, ['Origin: https://example.com'])).resolves.toBe(TURNED_AWAY);
      const plain = dial(door);
      const answer = new Promise<string>((resolve) => plain.once('data', (chunk) => resolve(chunk.toString('latin1'))));
      plain.write('GET /readyz HTTP/1.1\r\nHost: localhost\r\n\r\n');
      expect((await answer).split('\r\n')[0]).toBe(TURNED_AWAY);
      expect(server.requests).toEqual([]);
      await expect(answered(door)).resolves.toBe(UPGRADED);
      expect(onTurnedAway).not.toHaveBeenCalled();
    },
  );

  it('hangs up on a request that does not end', async () => {
    const { door } = await run();
    const endless = dial(door);
    const gone = new Promise<void>((resolve) => endless.once('close', () => resolve()));
    endless.write(`GET / HTTP/1.1\r\nX: ${'x'.repeat(70 * 1024)}`);
    await gone;
    await expect(answered(door)).resolves.toBe(UPGRADED);
  });

  it('lets nobody in once it is shut, and keeps its address, so that no other program can answer there', async () => {
    const { server, relay, door } = await run();
    const tui = await arrive(door);
    relay.shut();
    for (const socket of server.inside) socket.destroy();
    await tui.gone;
    await expect(answered(door)).resolves.toBe(TURNED_AWAY);
    expect(server.requests).toHaveLength(1);
    const other = createServer();
    const taken = new Promise<string | undefined>((resolve) => {
      other.once('error', (error: NodeJS.ErrnoException) => resolve(error.code));
      const port = Number(new URL(door.kind === 'unix' ? 'ws://localhost' : door.url).port);
      other.listen(port, '127.0.0.1', () => other.close(() => resolve('bound')));
    });
    await expect(taken).resolves.toBe('EADDRINUSE');
  });

  it('stays open where it is told to, on an address only this user reaches', async () => {
    const { door, onTurnedAway } = await run({ open: true });
    expect(door.kind).toBe(process.platform === 'win32' ? 'websocket' : 'unix');
    const tui = await arrive(door);
    const list = await arrive(door);
    for (const guest of [list, tui]) await expect(guest.served()).resolves.toBe(true);
    expect(onTurnedAway).not.toHaveBeenCalled();
  });
});
