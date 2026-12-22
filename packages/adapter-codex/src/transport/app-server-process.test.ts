import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A taskkill mock that never answers would hang dispose; the default answers at once.
const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  execFile: vi.fn((_file: string, _args: string[], _options: object, callback?: () => void) => callback?.()),
}));

vi.mock('node:child_process', () => ({ spawn: mocks.spawn, execFile: mocks.execFile }));

import { spawnAppServer } from './app-server-process.js';

class FakeChildProcess extends EventEmitter {
  readonly stderr = new PassThrough();
  readonly pid = 4242;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly kill = vi.fn((signal: NodeJS.Signals = 'SIGTERM') => {
    queueMicrotask(() => {
      this.signalCode = signal;
      this.emit('exit', null, signal);
    });
    return true;
  });

  asChildProcess(): ChildProcess {
    return this as unknown as ChildProcess;
  }
}

// Dispose ends a POSIX child with signals and a Windows tree with taskkill, so each test names the platform
// it exercises and the suite behaves the same on every host (the Windows CI job included).
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
function runAs(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { ...realPlatform, value: platform });
}

// A real Unix listener, for the readiness tests: readiness is a connection the server accepts. Windows has no
// filesystem Unix listener for node to open, so those tests run where the Unix transport does.
const unixHost = process.platform !== 'win32';
function listen(listener: Server, socketPath: string): Promise<void> {
  return new Promise((resolve) => listener.listen(socketPath, resolve));
}
function close(listener: Server): Promise<void> {
  return new Promise((resolve) => (listener.listening ? listener.close(() => resolve()) : resolve()));
}

describe('spawnAppServer process contract', () => {
  beforeEach(() => runAs('linux'));
  afterEach(() => {
    Object.defineProperty(process, 'platform', realPlatform);
    vi.clearAllMocks();
  });

  it.skipIf(!unixHost)('observes a listening Unix socket on a native wakeup without waiting for the poll', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const root = mkdtempSync(join(tmpdir(), 'codex-ready-'));
    const socketPath = join(root, 'server.sock');
    const child = new FakeChildProcess();
    mocks.spawn.mockReturnValue(child.asChildProcess());
    const server = spawnAppServer({ executable: 'codex-test', transport: 'unix', socketPath });
    const listener = createServer();
    try {
      child.stderr.write('before bind');
      expect(() => server.endpoint()).toThrow('before ready');
      await listen(listener, socketPath);
      child.stderr.write('after bind');
      await server.ready();
      expect(server.endpoint()).toEqual({ kind: 'unix', path: socketPath });
    } finally {
      await server.dispose();
      await close(listener);
      vi.useRealTimers();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(!unixHost)('retains polling readiness when the native Unix server is silent', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const root = mkdtempSync(join(tmpdir(), 'codex-ready-quiet-'));
    const socketPath = join(root, 'server.sock');
    const child = new FakeChildProcess();
    mocks.spawn.mockReturnValue(child.asChildProcess());
    const server = spawnAppServer({ executable: 'codex-test', transport: 'unix', socketPath });
    const listener = createServer();
    try {
      await listen(listener, socketPath);
      await vi.advanceTimersByTimeAsync(50);
      await server.ready();
      expect(server.endpoint()).toEqual({ kind: 'unix', path: socketPath });
    } finally {
      await server.dispose();
      await close(listener);
      vi.useRealTimers();
      rmSync(root, { recursive: true, force: true });
    }
  });

  // The socket file exists from a server's bind(), before its listen(); a connect in between is refused
  // (ECONNREFUSED), and a client that took the file for readiness saw "app-server transport closed" on its first
  // request. A regular file at the path fails the connect too (ENOTSOCK), so it stands in for a bound socket here.
  it.skipIf(!unixHost)('is not ready while the socket path exists but nothing accepts on it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'codex-ready-bound-'));
    const socketPath = join(root, 'server.sock');
    const child = new FakeChildProcess();
    mocks.spawn.mockReturnValue(child.asChildProcess());
    const server = spawnAppServer({ executable: 'codex-test', transport: 'unix', socketPath });
    const listener = createServer();
    try {
      writeFileSync(socketPath, 'bound, not yet listening');
      child.stderr.write('after bind');
      let ready = false;
      void server.ready().then(
        () => void (ready = true),
        () => undefined,
      );
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(ready).toBe(false);

      rmSync(socketPath);
      await listen(listener, socketPath);
      await server.ready();
      expect(server.endpoint()).toEqual({ kind: 'unix', path: socketPath });
    } finally {
      await server.dispose();
      await close(listener);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('discovers an ephemeral loopback endpoint from a split startup banner', async () => {
    const child = new FakeChildProcess();
    mocks.spawn.mockReturnValue(child.asChildProcess());
    const server = spawnAppServer({
      executable: 'codex-test.exe',
      transport: 'websocket',
      cwd: 'C:\\work',
      env: { CODEX_HOME: 'C:\\isolated-codex' },
    });

    expect(() => server.endpoint()).toThrow('before ready');
    expect(mocks.spawn).toHaveBeenCalledWith(
      'codex-test.exe',
      expect.arrayContaining(['app-server', '--listen', 'ws://127.0.0.1:0']),
      expect.objectContaining({
        stdio: ['ignore', 'ignore', 'pipe'],
        cwd: 'C:\\work',
        env: expect.objectContaining({ CODEX_HOME: 'C:\\isolated-codex' }),
      }),
    );

    child.stderr.write('codex app-server (WebSockets)\n  listen');
    child.stderr.write('ing on: ws://127.0.0.1:60421\n');
    await server.ready();
    expect(server.endpoint()).toMatchObject({ kind: 'websocket', url: 'ws://127.0.0.1:60421' });

    await Promise.all([server.dispose(), server.dispose()]);
    expect(child.kill).toHaveBeenCalledOnce();
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('reads the loopback endpoint from a start line written in colour', async () => {
    // What codex-cli 0.179.0 writes when its environment forces colours (FORCE_COLOR): the label and the address are
    // styled apart, so escape codes stand between them, and here a chunk ends inside one.
    const child = new FakeChildProcess();
    mocks.spawn.mockReturnValue(child.asChildProcess());
    const server = spawnAppServer({ executable: 'codex-test', transport: 'websocket' });

    child.stderr.write('\x1b[36;1mcodex app-server (WebSockets)\x1b[0m\n  \x1b[2mlistening on:\x1b[0m \x1b[3');
    child.stderr.write(
      '2mws://127.0.0.1:60421\x1b[0m\n  \x1b[2mreadyz:\x1b[0m \x1b[32mhttp://127.0.0.1:60421/readyz\x1b[0m\n',
    );
    await server.ready(250);
    expect(server.endpoint()).toMatchObject({ kind: 'websocket', url: 'ws://127.0.0.1:60421' });
    await server.dispose();
  });

  it('asks who connects, and shows its command line no more than the digest of the answer', async () => {
    const start = async () => {
      const child = new FakeChildProcess();
      mocks.spawn.mockReturnValue(child.asChildProcess());
      const server = spawnAppServer({ executable: 'codex-test', env: { CODEX_HOME: '/isolated-codex' } });
      child.stderr.write('listening on: ws://127.0.0.1:4500\n');
      await server.ready();
      const endpoint = server.endpoint();
      if (endpoint.kind !== 'websocket') throw new Error('the app-server did not listen on loopback');
      const word = endpoint.token!.bearer().replace(/^Bearer /, '');
      const [, args, options] = mocks.spawn.mock.calls.at(-1) as [string, string[], object];
      return { server, endpoint, word, args, options };
    };
    const { server, endpoint, word, args, options } = await start();
    const digest = createHash('sha256').update(word).digest('hex');
    expect(args).toEqual([
      ...['app-server', '--listen', 'ws://127.0.0.1:0'],
      ...['--ws-auth', 'capability-token', '--ws-token-sha256', digest],
    ]);
    expect(word.length).toBeGreaterThanOrEqual(43); // 32 random bytes
    // Whatever is printed or written down of the server, the word is not in it.
    for (const shown of [args.join(' '), JSON.stringify(options), JSON.stringify(endpoint)])
      expect(shown).not.toContain(word);
    expect(inspect([server, endpoint], { depth: 8, showHidden: true })).not.toContain(word);

    const other = await start();
    expect(other.word).not.toBe(word);
    await Promise.all([server.dispose(), other.server.dispose()]);
  });

  it('says what a failed start printed without its colours', async () => {
    const child = new FakeChildProcess();
    mocks.spawn.mockReturnValue(child.asChildProcess());
    const server = spawnAppServer({ executable: 'codex-test', transport: 'websocket' });
    const ready = server.ready();
    child.stderr.write('\x1b[1m\x1b[31merror:\x1b[0m the configuration could not be loaded\n');
    child.exitCode = 2;
    child.emit('exit', 2, null);
    await expect(ready).rejects.toThrow(/signal none\)\nerror: the configuration could not be loaded$/);
    await server.dispose();
  });

  it('runs under exactly the environment it is handed when told not to inherit this process’s own', async () => {
    vi.stubEnv('PUPPETEER_HOST_ONLY_SECRET', 'host-secret');
    const child = new FakeChildProcess();
    mocks.spawn.mockReturnValue(child.asChildProcess());
    const server = spawnAppServer({
      executable: 'codex-test',
      transport: 'websocket',
      env: { PATH: '/agent/bin', CODEX_HOME: '/isolated-codex' },
      inheritEnvironment: false,
    });
    try {
      const spawnOptions = mocks.spawn.mock.calls[0]![2] as { env?: NodeJS.ProcessEnv };
      expect(spawnOptions.env).toEqual({ PATH: '/agent/bin', CODEX_HOME: '/isolated-codex' });
      expect(spawnOptions.env).not.toHaveProperty('PUPPETEER_HOST_ONLY_SECRET');
    } finally {
      await server.dispose();
      vi.unstubAllEnvs();
    }
  });

  it('includes app-server diagnostics when the process exits before readiness', async () => {
    const child = new FakeChildProcess();
    mocks.spawn.mockReturnValue(child.asChildProcess());
    const server = spawnAppServer({ executable: 'codex-test', transport: 'websocket' });
    const ready = server.ready();

    child.stderr.write('configuration could not be loaded');
    child.exitCode = 2;
    child.emit('exit', 2, null);

    await expect(ready).rejects.toThrow(/exited before ready.*configuration could not be loaded/s);
    await server.dispose();
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('says how the process went, by itself or because it was stopped', async () => {
    const start = async () => {
      const child = new FakeChildProcess();
      mocks.spawn.mockReturnValue(child.asChildProcess());
      const server = spawnAppServer({ executable: 'codex-test', transport: 'websocket' });
      child.stderr.write('listening on: ws://127.0.0.1:4500\n');
      await server.ready();
      return { child, server };
    };
    const crashed = await start();
    crashed.child.exitCode = 101;
    crashed.child.emit('exit', 101, null);
    await expect(crashed.server.exited).resolves.toEqual({ code: 101, signal: null });

    const stopped = await start();
    await stopped.server.dispose();
    await expect(stopped.server.exited).resolves.toEqual({ code: null, signal: 'SIGTERM' });
  });

  it('ends the whole process tree on Windows, where kill() would leave the app-server helpers running', async () => {
    runAs('win32');
    const child = new FakeChildProcess();
    mocks.spawn.mockReturnValue(child.asChildProcess());
    mocks.execFile.mockImplementationOnce((_file: string, _args: string[], _options: object, callback?: () => void) => {
      queueMicrotask(() => {
        child.exitCode = 1;
        child.emit('exit', 1, null);
        callback?.();
      });
    });
    const server = spawnAppServer({ executable: 'codex-test', transport: 'websocket' });
    await server.dispose();
    expect(mocks.execFile).toHaveBeenCalledOnce();
    expect(mocks.execFile).toHaveBeenCalledWith(
      'taskkill',
      ['/PID', '4242', '/T', '/F'],
      { windowsHide: true },
      expect.any(Function),
    );
    expect(child.kill).not.toHaveBeenCalled();
  });
});
