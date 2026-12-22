/**
 * Local WebSocket transport for the Codex app-server (M5 C6).
 *
 * The app-server's socket transports (unix AND tcp) frame JSON-RPC as
 * WebSocket; only stdio:// is NDJSON (CODEX-SURFACE-FINDINGS §8). For the
 * desktop host we run one private app-server and connect a controller over it.
 * It listens on an ephemeral loopback port, where Codex can ask who connects;
 * its unix listener never does (findings C13), so one that a host asks for is
 * open to every program of this user. The same small RFC-6455 client handles
 * both byte transports and is exposed as a `Transport`, so `createCodexSession`
 * stays endpoint-agnostic.
 *
 * Any program of the same user can reach a loopback port, so each connection
 * brings the app-server's word (`app-server-token.ts`). Codex's own TUI cannot
 * be handed it unseen, so the TUI comes in through the relay below, which adds it.
 */

import net from 'node:net';
import crypto from 'node:crypto';
import { realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Transport } from './app-server-client.js';
import type { AppServerToken } from './app-server-token.js';

// ─── RFC 6455 framing ──────────────────────────────────────────────────────

const OP_TEXT = 0x1;
const OP_BINARY = 0x2;
const OP_CONTINUATION = 0x0;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;
const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;

/** Encode a client frame (client → server frames MUST be masked). */
function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  const mask = crypto.randomBytes(4);
  let header: Buffer;
  if (len < 126) header = Buffer.from([0x80 | opcode, 0x80 | len]);
  else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i++) masked[i] = payload[i]! ^ mask[i % 4]!;
  return Buffer.concat([header, mask, masked]);
}

interface DecodedFrame {
  opcode: number;
  payload: Buffer;
  /** The bytes it came in: its frame, or all the frames of a message sent in fragments. */
  raw: Buffer;
}

/**
 * Incremental RFC-6455 decoder. Data frames are returned as complete logical
 * messages: fragmented text/binary frames are buffered across continuation
 * frames, while interleaved control frames are delivered immediately.
 */
class FrameDecoder {
  private buf = Buffer.alloc(0);
  private fragmentedOpcode: number | undefined;
  private fragments: { payload: Buffer; raw: Buffer }[] = [];
  private fragmentedBytes = 0;

  /** The frames `chunk` completes, each as it is read. A framing error throws and leaves what is unread in `rest`. */
  *feed(chunk: Buffer): Generator<DecodedFrame, void> {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      if (this.buf.length < 2) return;
      const first = this.buf[0]!;
      const b1 = this.buf[1]!;
      const fin = (first & 0x80) !== 0;
      const opcode = first & 0x0f;
      if ((first & 0x70) !== 0) throw new Error('unsupported WebSocket extension bits');
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        const wideLength = this.buf.readBigUInt64BE(2);
        if (wideLength > BigInt(MAX_MESSAGE_BYTES)) throw new Error('WebSocket frame exceeds message limit');
        len = Number(wideLength);
        off = 10;
      }
      if (len > MAX_MESSAGE_BYTES) throw new Error('WebSocket frame exceeds message limit');
      if (opcode >= OP_CLOSE) {
        if (!fin || len > 125) throw new Error('invalid fragmented WebSocket control frame');
        if (opcode !== OP_CLOSE && opcode !== OP_PING && opcode !== OP_PONG) {
          throw new Error(`unsupported WebSocket control opcode ${opcode}`);
        }
      } else if (opcode === OP_CONTINUATION) {
        if (this.fragmentedOpcode === undefined) throw new Error('unexpected WebSocket continuation frame');
        if (this.fragmentedBytes + len > MAX_MESSAGE_BYTES) throw new Error('WebSocket message exceeds message limit');
      } else {
        if (opcode !== OP_TEXT && opcode !== OP_BINARY) throw new Error(`unsupported WebSocket opcode ${opcode}`);
        if (this.fragmentedOpcode !== undefined) throw new Error('new WebSocket data frame during fragmented message');
      }
      let maskKey: Buffer | undefined;
      if (masked) {
        if (this.buf.length < off + 4) return;
        maskKey = this.buf.subarray(off, off + 4);
        off += 4;
      }
      if (this.buf.length < off + len) return;
      let payload = this.buf.subarray(off, off + len);
      if (maskKey) {
        const u = Buffer.alloc(len);
        for (let i = 0; i < len; i++) u[i] = payload[i]! ^ maskKey[i % 4]!;
        payload = u;
      }
      const raw = this.buf.subarray(0, off + len);
      this.buf = this.buf.subarray(off + len);

      if (fin && opcode !== OP_CONTINUATION) {
        yield { opcode, payload, raw };
        continue;
      }
      if (opcode !== OP_CONTINUATION) this.fragmentedOpcode = opcode;
      this.fragments.push({ payload, raw });
      this.fragmentedBytes += len;
      if (!fin) continue;
      const message: DecodedFrame = {
        opcode: this.fragmentedOpcode!,
        payload: Buffer.concat(this.fragments.map((fragment) => fragment.payload)),
        raw: Buffer.concat(this.fragments.map((fragment) => fragment.raw)),
      };
      this.fragmentedOpcode = undefined;
      this.fragments = [];
      this.fragmentedBytes = 0;
      yield message;
    }
  }

  /** What has come and belongs to no message handed out. */
  rest(): Buffer {
    return Buffer.concat([...this.fragments.map((fragment) => fragment.raw), this.buf]);
  }
}

// ─── Transport ─────────────────────────────────────────────────────────────

export interface WsUnixTransportOptions {
  /** Host header value for the upgrade request (cosmetic for UDS). */
  host?: string;
}

interface RawWebSocketTransportOptions {
  host: string;
  requestTarget?: string;
  token?: AppServerToken | undefined;
}

/**
 * Connect to a listening `codex app-server` over a unix socket and expose it as
 * a `Transport`. Messages are delivered/sent as already-parsed JSON objects
 * (same contract as the stdio transport). Sends before the handshake completes
 * are queued and flushed on open.
 */
export function wsOverUnixTransport(socketPath: string, opts: WsUnixTransportOptions = {}): Transport {
  return websocketTransport(net.connect(socketPath), { host: opts.host ?? 'localhost' });
}

/** Connect to a TCP WebSocket endpoint exposed by a loopback app-server, with the word it asks for. */
export function wsOverTcpTransport(remoteAddress: string, token?: AppServerToken): Transport {
  const endpoint = new URL(remoteAddress);
  if (endpoint.protocol !== 'ws:') throw new Error(`expected a ws:// app-server endpoint, got ${remoteAddress}`);
  if (endpoint.username || endpoint.password)
    throw new Error('app-server WebSocket endpoint must not contain credentials');
  const port = endpoint.port ? Number(endpoint.port) : 80;
  const hostname = endpoint.hostname.startsWith('[') ? endpoint.hostname.slice(1, -1) : endpoint.hostname;
  return websocketTransport(net.connect({ host: hostname, port }), {
    host: endpoint.host,
    requestTarget: `${endpoint.pathname}${endpoint.search}`,
    token,
  });
}

function websocketTransport(sock: net.Socket, opts: RawWebSocketTransportOptions): Transport {
  let onMsg: ((m: unknown) => void) | undefined;
  let onCls: ((info: { code: number | null; signal: string | null }) => void) | undefined;
  let closedEmitted = false;

  const decoder = new FrameDecoder();
  let handshakeDone = false;
  let headerBuf = Buffer.alloc(0);
  let open = false;
  const sendQueue: string[] = [];

  sock.setNoDelay(true);

  const emitClose = (info: { code: number | null; signal: string | null }): void => {
    if (closedEmitted) return;
    closedEmitted = true;
    onCls?.(info);
  };

  const deliverText = (text: string): void => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    onMsg?.(parsed);
  };

  const handleFrames = (chunk: Buffer): void => {
    try {
      for (const f of decoder.feed(chunk)) {
        if (f.opcode === OP_TEXT || f.opcode === OP_BINARY) deliverText(f.payload.toString('utf8'));
        else if (f.opcode === OP_PING) sock.write(encodeFrame(OP_PONG, f.payload));
        else if (f.opcode === OP_CLOSE) sock.destroy();
      }
    } catch (error) {
      sock.destroy(error instanceof Error ? error : new Error(String(error)));
    }
  };

  sock.on('connect', () => {
    const key = crypto.randomBytes(16).toString('base64');
    sock.write(
      `GET ${opts.requestTarget ?? '/'} HTTP/1.1\r\n` +
        `Host: ${opts.host}\r\n` +
        `Upgrade: websocket\r\n` +
        `Connection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${key}\r\n` +
        (opts.token ? `Authorization: ${opts.token.bearer()}\r\n` : '') +
        `Sec-WebSocket-Version: 13\r\n\r\n`,
    );
  });

  sock.on('data', (chunk) => {
    if (!handshakeDone) {
      headerBuf = Buffer.concat([headerBuf, chunk]);
      const idx = headerBuf.indexOf('\r\n\r\n');
      if (idx === -1) return;
      const statusLine = headerBuf.subarray(0, headerBuf.indexOf('\r\n')).toString();
      if (!statusLine.includes('101')) {
        sock.destroy(new Error(`app-server WS handshake failed: ${statusLine}`));
        return;
      }
      handshakeDone = true;
      open = true;
      const rest = headerBuf.subarray(idx + 4);
      headerBuf = Buffer.alloc(0);
      for (const q of sendQueue) sock.write(encodeFrame(OP_TEXT, Buffer.from(q, 'utf8')));
      sendQueue.length = 0;
      if (rest.length) handleFrames(rest);
      return;
    }
    handleFrames(chunk);
  });

  sock.on('close', () => emitClose({ code: null, signal: null }));
  sock.on('error', () => emitClose({ code: null, signal: null }));

  return {
    send: (message) => {
      const s = JSON.stringify(message);
      if (open) sock.write(encodeFrame(OP_TEXT, Buffer.from(s, 'utf8')));
      else sendQueue.push(s);
    },
    onMessage: (h) => {
      onMsg = h;
    },
    onClose: (h) => {
      onCls = h;
    },
    close: () => {
      try {
        sock.destroy();
      } catch {
        /* already gone */
      }
    },
  };
}

export type AppServerEndpoint =
  | { readonly kind: 'unix'; readonly path: string }
  | {
      readonly kind: 'websocket';
      readonly url: string;
      /** The word the app-server there asks for. Who holds the endpoint holds the word, so no connection goes without. */
      readonly token?: AppServerToken | undefined;
    };

export function appServerRemoteAddress(endpoint: AppServerEndpoint): string {
  return endpoint.kind === 'unix' ? `unix://${endpoint.path}` : endpoint.url;
}

export function connectAppServerEndpoint(endpoint: AppServerEndpoint): Transport {
  return endpoint.kind === 'unix'
    ? wsOverUnixTransport(endpoint.path)
    : wsOverTcpTransport(endpoint.url, endpoint.token);
}

function connectEndpoint(endpoint: AppServerEndpoint): net.Socket {
  if (endpoint.kind === 'unix') return net.connect(endpoint.path);
  const parsed = new URL(endpoint.url);
  if (parsed.protocol !== 'ws:' || !parsed.port)
    throw new Error(`invalid app-server WebSocket endpoint: ${endpoint.url}`);
  const hostname = parsed.hostname.startsWith('[') ? parsed.hostname.slice(1, -1) : parsed.hostname;
  return net.connect({ host: hostname, port: Number(parsed.port) });
}

export interface WebSocketTapProxy {
  /** Available after `ready()`; the native TUI connects to this endpoint. */
  endpoint(): AppServerEndpoint;
  ready(): Promise<void>;
  /**
   * Let nobody in any more, and keep the address: once the app-server is gone, another program could listen where it
   * was, or where the relay is, and answer the TUI that comes back in its name.
   */
  shut(): void;
  dispose(): Promise<void>;
}

/** Whom the relay lets in. */
export interface WebSocketTapDoor {
  /** Hears of each guest that is let in, by its number. Every one but the first came after another had left. */
  onGuest?: ((nth: number) => void) | undefined;
  /** Hears that somebody was turned away, once until the next guest is let in. */
  onTurnedAway?: (() => void) | undefined;
  /** The bearer token that a client must bring to be let in. */
  word?: string | undefined;
  /**
   * Let in every client that comes, beside those that are in. The address is then a unix socket where there is one,
   * which only this user's programs reach.
   */
  open?: boolean | undefined;
}

/**
 * What a tap reads of the app-server's answers to the TUI. Every server frame is framed (a message is only found by
 * reading the frames before it), but its JSON is parsed and handed over only when `waiting` says so: a request the
 * tap cares about is unanswered, or the frame's bytes name a notification it cares about. The replies and
 * notifications of an ordinary turn cost no parse.
 */
export interface WebSocketTapServerReader {
  waiting(frame: Buffer): boolean;
  message(message: unknown): void;
}

/** What of each chunk comes after the upgrade's headers, and undefined until those are whole. */
function pastUpgrade(): (chunk: Buffer) => Buffer | undefined {
  let headers: Buffer | undefined = Buffer.alloc(0);
  return (chunk) => {
    if (headers === undefined) return chunk;
    headers = Buffer.concat([headers, chunk]);
    const end = headers.indexOf('\r\n\r\n');
    if (end < 0) return undefined;
    const framed = headers.subarray(end + 4);
    headers = undefined;
    return framed;
  };
}

/** Text frames of one direction, decoded past the upgrade's headers; a framing error resets it and forwarding goes on. */
function createTapReader(
  onMessage: (message: unknown) => void,
  parse: (frame: Buffer) => boolean = () => true,
): (chunk: Buffer) => void {
  let decoder = new FrameDecoder();
  const framedOf = pastUpgrade();
  return (chunk) => {
    const framed = framedOf(chunk);
    if (framed === undefined) return;
    try {
      for (const frame of decoder.feed(framed)) {
        if (frame.opcode !== OP_TEXT && frame.opcode !== OP_BINARY) continue;
        if (!parse(frame.payload)) continue;
        try {
          onMessage(JSON.parse(frame.payload.toString('utf8')));
        } catch {
          // Non-JSON frames remain transparently forwarded.
        }
      }
    } catch {
      // Observation must never disturb the transparent byte stream. Reset
      // after malformed/unsupported framing and keep forwarding untouched.
      decoder = new FrameDecoder();
    }
  };
}

/**
 * The client's bytes with one of its messages changed on the way. A frame waits here until it is whole, and goes on as
 * the bytes it came in unless `amend` answers another message for it. A framing this reader does not know ends the
 * reading: what waited, and all that follows, goes on as it came.
 */
function createTapAmender(
  onMessage: (message: unknown) => void,
  amend: (message: unknown) => unknown,
): (chunk: Buffer) => Buffer {
  const decoder = new FrameDecoder();
  const framedOf = pastUpgrade();
  let unreadable = false;
  const passing = ({ opcode, payload, raw }: DecodedFrame): Buffer => {
    if (opcode !== OP_TEXT && opcode !== OP_BINARY) return raw;
    try {
      const message: unknown = JSON.parse(payload.toString('utf8'));
      onMessage(message);
      const amended = amend(message);
      if (amended !== undefined) return encodeFrame(OP_TEXT, Buffer.from(JSON.stringify(amended), 'utf8'));
    } catch {
      // Non-JSON frames remain transparently forwarded.
    }
    return raw;
  };
  return (chunk) => {
    const framed = unreadable ? undefined : framedOf(chunk);
    if (framed === undefined) return chunk;
    const going = [chunk.subarray(0, chunk.length - framed.length)];
    try {
      for (const frame of decoder.feed(framed)) going.push(passing(frame));
    } catch {
      unreadable = true;
      going.push(decoder.rest());
    }
    return Buffer.concat(going);
  };
}

const MAX_UPGRADE_BYTES = 16 * 1024;
/** The answer to whoever is not let in. Codex's TUI prints the status and ends, or tries again if it was in before. */
const TURNED_AWAY = 'HTTP/1.1 409 Conflict\r\nContent-Length: 0\r\nConnection: close\r\n\r\n';

/** Hands over an arrival's upgrade request once it is whole, with what came after it. One that grows too long is cut. */
function readUpgrade(arrival: net.Socket, whole: (request: string, rest: Buffer) => void): void {
  let came = Buffer.alloc(0);
  const read = (chunk: Buffer): void => {
    came = Buffer.concat([came, chunk]);
    const end = came.indexOf('\r\n\r\n');
    if (end < 0) {
      if (came.length > MAX_UPGRADE_BYTES) arrival.destroy();
      return;
    }
    arrival.off('data', read);
    whole(came.subarray(0, end).toString('latin1'), came.subarray(end + 4));
  };
  arrival.on('data', read);
}

/** Whether a request can be the TUI's. A web page names its origin, and what asks for no WebSocket is no client. */
const asksAsTui = (request: string): boolean =>
  /^upgrade:[ \t]*websocket[ \t]*$/im.test(request) && !/^origin:/im.test(request);

/**
 * The TUI's request as it goes on: with the app-server's word in the place of any it brought, and without its offer to
 * compress, under which a tap could read no message.
 */
function admitted(request: string, token: AppServerToken | undefined): string {
  const [line, ...headers] = request
    .split('\r\n')
    .filter((header) => !/^(?:authorization|x-codex-app-server-compression):/i.test(header));
  return [line, ...headers, ...(token ? [`Authorization: ${token.bearer()}`] : []), '', ''].join('\r\n');
}

/** Whether a request brings the word, where one is asked for. */
const brings = (request: string, word: string | undefined): boolean =>
  word === undefined || /^authorization:[ \t]*bearer[ \t]+(\S+)[ \t]*$/im.exec(request)?.[1] === word;

let tapCounter = 0;

/**
 * The relay a native Codex TUI connects to, and the door of the app-server
 * behind it: the TUI cannot be handed the app-server's word unseen, so the
 * relay adds it. It lets in one guest at a time. Whoever else comes is turned
 * away before a byte of theirs reaches the app-server, and once the guest has
 * left, one more is let in: the TUI comes back by itself when its connection
 * breaks, and one started with its list of conversations closes a first
 * connection before it opens the next. The TUI is told by the word it was
 * given (`WebSocketTapDoor`). Another program that has read it can still be in
 * before the TUI. While that one is in, the TUI is turned away and ends, which
 * ends the run, and `onTurnedAway` is what says why. Once it has left, the TUI
 * is let in after it, and `onGuest` counts them.
 *
 * Everything after the upgrade is untouched both ways; client WebSocket text
 * frames are decoded to learn what the TUI asks for (the thread a native resume
 * picker selected, a thread it starts, resumes or forks), and server frames,
 * when a reader is given, to hear the answer that names the thread. The relay
 * mirrors the upstream endpoint's kind, but for an open door (`WebSocketTapDoor`).
 *
 * `amendClientMessage`, when it is given, is asked about every client message
 * before it goes on. What it answers goes in the message's place; undefined
 * leaves the message as the bytes it came in.
 */
export function createWebSocketTapProxy(
  upstreamEndpoint: AppServerEndpoint,
  onClientMessage: (message: unknown) => void,
  onServerMessage?: WebSocketTapServerReader,
  amendClientMessage?: (message: unknown) => unknown,
  door: WebSocketTapDoor = {},
): WebSocketTapProxy {
  const socketPath =
    upstreamEndpoint.kind === 'unix' || (door.open && process.platform !== 'win32')
      ? join(realpathSync(tmpdir()), `cx-tap-${process.pid}-${tapCounter++}.sock`)
      : undefined;
  let localEndpoint: AppServerEndpoint | undefined = socketPath ? { kind: 'unix', path: socketPath } : undefined;
  let disposal: Promise<void> | undefined;
  let resolveReady!: () => void;
  let rejectReady!: (error: Error) => void;
  let readySettled = false;
  let readySucceeded = false;
  const readyPromise = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  void readyPromise.catch(() => undefined);
  const sockets = new Set<net.Socket>();
  const track = (socket: net.Socket): void => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  };
  const relay = (downstream: net.Socket, request: string, rest: Buffer): void => {
    const upstream = connectEndpoint(upstreamEndpoint);
    track(upstream);
    const amendClient = amendClientMessage && createTapAmender(onClientMessage, amendClientMessage);
    const readClient = createTapReader(onClientMessage);
    const readServer =
      onServerMessage === undefined
        ? undefined
        : createTapReader(
            (message) => onServerMessage.message(message),
            (frame) => onServerMessage.waiting(frame),
          );

    upstream.on('data', (chunk) => {
      downstream.write(chunk);
      readServer?.(chunk);
    });
    const fromClient = (chunk: Buffer): void => {
      if (amendClient) {
        upstream.write(amendClient(chunk));
        return;
      }
      upstream.write(chunk);
      readClient(chunk);
    };
    const token = upstreamEndpoint.kind === 'websocket' ? upstreamEndpoint.token : undefined;
    fromClient(Buffer.concat([Buffer.from(admitted(request, token), 'latin1'), rest]));
    downstream.on('data', fromClient);
    downstream.on('close', () => upstream.destroy());
    upstream.on('close', () => downstream.destroy());
    upstream.on('error', () => downstream.destroy());
  };

  let shut = false;
  let guest: net.Socket | undefined;
  let guests = 0;
  let toldOfOthers = false;
  const admit = (arrival: net.Socket, request: string): boolean => {
    if (shut || !asksAsTui(request)) return false;
    if (door.open) return true;
    if (!brings(request, door.word) || (guest && !guest.destroyed)) {
      if (!toldOfOthers) door.onTurnedAway?.();
      toldOfOthers = true;
      return false;
    }
    guest = arrival;
    guests += 1;
    toldOfOthers = false;
    door.onGuest?.(guests);
    return true;
  };
  const server = net.createServer((arrival) => {
    track(arrival);
    arrival.on('error', () => arrival.destroy());
    // Whoever hangs up is gone at once, and a guest's place is free.
    arrival.on('end', () => arrival.destroy());
    readUpgrade(arrival, (request, rest) => {
      if (admit(arrival, request)) relay(arrival, request, rest);
      else arrival.end(TURNED_AWAY);
    });
  });
  server.on('error', (error) => {
    if (readySettled) return;
    readySettled = true;
    rejectReady(error);
  });
  const listening = (): void => {
    if (!localEndpoint) {
      const address = server.address();
      if (!address || typeof address === 'string') {
        readySettled = true;
        rejectReady(new Error('Codex WebSocket tap did not bind a TCP port'));
        return;
      }
      localEndpoint = { kind: 'websocket', url: `ws://127.0.0.1:${address.port}` };
    }
    readySucceeded = true;
    readySettled = true;
    resolveReady();
  };
  if (socketPath) server.listen(socketPath, listening);
  else server.listen(0, '127.0.0.1', listening);

  return {
    endpoint() {
      if (!localEndpoint || !readySucceeded) throw new Error('Codex WebSocket tap endpoint requested before ready');
      return localEndpoint;
    },
    ready: () => readyPromise,
    shut() {
      shut = true;
    },
    dispose() {
      if (disposal) return disposal;
      for (const socket of sockets) socket.destroy();
      disposal = new Promise<void>((resolve) => {
        const finish = (): void => {
          if (socketPath) rmSync(socketPath, { force: true });
          resolve();
        };
        if (!server.listening) finish();
        else server.close(finish);
      });
      if (!readySettled) {
        readySettled = true;
        rejectReady(new Error('Codex WebSocket tap disposed before ready'));
      }
      return disposal;
    },
  };
}

/** @deprecated Prefer the endpoint-neutral `createWebSocketTapProxy`. */
export interface UnixWebSocketTapProxy {
  readonly socketPath: string;
  ready(): Promise<void>;
  dispose(): Promise<void>;
}

/** @deprecated Prefer the endpoint-neutral `createWebSocketTapProxy`. */
export function createUnixWebSocketTapProxy(
  upstreamPath: string,
  onClientMessage: (message: unknown) => void,
): UnixWebSocketTapProxy {
  const proxy = createWebSocketTapProxy({ kind: 'unix', path: upstreamPath }, onClientMessage);
  return {
    get socketPath() {
      const endpoint = proxy.endpoint();
      if (endpoint.kind !== 'unix') throw new Error('Codex Unix tap unexpectedly selected a TCP endpoint');
      return endpoint.path;
    },
    ready: () => proxy.ready(),
    dispose: () => proxy.dispose(),
  };
}
