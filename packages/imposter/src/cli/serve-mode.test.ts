/**
 * Which fork `ai` takes comes from argv, not from the persona owning a serve
 * table (docs/archive/IMPOSTER.md §6, §9.3).
 *
 * The real vendor works this way — `codex` opens a screen, `codex app-server`
 * speaks the protocol — and an imposter that always served would fail the most
 * visible faithfulness test there is: you could not run it by hand.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const AI = join(dirname(dirname(dirname(fileURLToPath(import.meta.url)))), 'bin', 'ai.mjs');

const children = new Set<ChildProcess>();
const temporaries = new Set<string>();

/**
 * Windows refuses to remove a directory that is a live process's cwd, and
 * `kill()` returns before the process is actually gone — so tearing down a
 * spawned `ai` and deleting its cwd in the same tick raced, and CI reported
 * `EBUSY: rmdir` (2026-08-09). Wait for the exit, then retry the removal.
 */
async function reap(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGKILL');
  await new Promise<void>((resolve) => {
    const done = (): void => resolve();
    child.once('exit', done);
    setTimeout(done, 2000).unref?.();
  });
}

const removeDirectory = (path: string): void => {
  try {
    rmSync(path, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  } catch (error) {
    // Windows can hold a directory handle open after the process that owned it
    // is gone, and the adapter spawns processes this file never sees. A leaked
    // temp directory is the OS's problem; failing a test that already made its
    // assertions, over cleanup, would be reporting the wrong thing.
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EBUSY' && code !== 'ENOTEMPTY' && code !== 'EPERM') throw error;
  }
};

afterEach(async () => {
  await Promise.all([...children].map(reap));
  children.clear();
  for (const path of temporaries) removeDirectory(path);
  temporaries.clear();
});

interface Run {
  child: ChildProcess;
  stdout: () => string;
  stderr: () => string;
}

function start(args: string[]): Run {
  const cwd = mkdtempSync(join(tmpdir(), 'puppeteer-serve-mode-'));
  temporaries.add(cwd);
  const child = spawn(process.execPath, [AI, ...args], {
    cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    // No control plane, no token: this is the standalone mode CI runs.
    env: { ...process.env, PUPPETEER_IMPOSTER_HOME: cwd, PUPPETEER_IMPOSTER_TOKEN_FILE: join(cwd, 'absent.token') },
  });
  children.add(child);
  let out = '';
  let err = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => void (out += chunk));
  child.stderr.on('data', (chunk: string) => void (err += chunk));
  return { child, stdout: () => out, stderr: () => err };
}

// 15 s, not 5 or 8: what these wait for is a spawned `ai` reaching a milestone
// through a real adapter, and a CI runner executing several package suites at
// once is far slower than a laptop doing one. Kept UNDER the suite's 20 s
// testTimeout on purpose, so this deadline fires first and says which milestone
// was missed rather than leaving vitest to report a bare timeout (2026-08-09).
async function waitFor(predicate: () => boolean, label: string, timeoutMs = 15000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for ${label}`);
}

describe('ai --codex', () => {
  it('runs interactively with no subcommand, and puts nothing protocol-shaped on stdout', async () => {
    const run = start(['--codex']);
    await waitFor(() => run.stdout().includes('IMPOSTER'), 'banner');

    // A prompt still drives the shared op timeline — the ops run, they simply
    // reach no wire, which is what makes this a preview rather than a session.
    run.child.stdin!.write('\x1b[200~summarise the repo\x1b[201~\r');
    // Wait for the LAST op, not the first. `turn.start` and `turn.end` are
    // separate writes; asserting the second the moment the first appears is a
    // race that only loses under load — it passed alone and failed in a full
    // parallel run (2026-08-08).
    await waitFor(() => run.stdout().includes('turn.end'), 'the whole turn');
    expect(run.stdout()).toContain('turn.start');

    // The decisive assertion: not one line of this is JSON-RPC. If serving were
    // still keyed off the persona, every line here would be protocol.
    for (const line of run.stdout().split('\n')) {
      expect(line.trimStart().startsWith('{')).toBe(false);
    }
  });

  it('reports the app-server channel as detached, because nothing is attached to it', async () => {
    const run = start(['--codex']);
    await waitFor(() => run.stdout().includes('IMPOSTER'), 'banner');
    const banner = run.stdout().split('\n')[0]!;
    expect(banner).toContain('codex');
    // The ASM calls this channel `appserver`, one word. Asserting on
    // "app-server" — the SUBCOMMAND's spelling — could never fail, which is
    // how this test passed while proving nothing (found in review).
    expect(banner).not.toContain('appserver');
    // Positive half, so the absence above means "dropped" and not "no channels
    // were ever listed": the other two are still there.
    expect(banner).toContain('argv');
    expect(banner).toContain('terminal');
  });

  it('serves the protocol when argv asks for the server subcommand', async () => {
    const run = start(['--codex', 'app-server']);
    run.child.stdin!.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { clientInfo: { name: 'serve-mode-test', version: '0.0.0' }, capabilities: {} },
      })}\n`,
    );
    await waitFor(() => run.stdout().includes('"id":1'), 'initialize reply');
    const reply = JSON.parse(
      run
        .stdout()
        .split('\n')
        .find((line) => line.includes('"id":1'))!,
    ) as {
      result: { userAgent: string };
    };
    expect(reply.result.userAgent).toMatch(/\d+\.\d+/);
    // Presentation moved to stderr so it cannot land in the middle of NDJSON.
    expect(run.stderr()).toContain('IMPOSTER');
  });
});

/** One upgrade request at a loopback listener, and the status line it is answered with. */
function knock(url: string, bearer?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const { hostname, port } = new URL(url);
    const socket = connect({ host: hostname, port: Number(port) });
    socket.setTimeout(5000, () => socket.destroy(new Error('no answer to the upgrade')));
    socket.once('error', reject);
    socket.once('data', (answer: Buffer) => {
      socket.destroy();
      resolve(answer.toString('latin1').split('\r\n')[0]!);
    });
    socket.write(
      `GET / HTTP/1.1\r\nHost: ${hostname}:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n` +
        `${bearer === undefined ? '' : `Authorization: Bearer ${bearer}\r\n`}\r\n`,
    );
  });
}

describe('ai --codex app-server on a loopback port', () => {
  const listening = async (run: Run): Promise<string> => {
    await waitFor(() => /listening on: ws:\/\/127\.0\.0\.1:\d+/.test(run.stderr()), 'the start line');
    return /listening on: (ws:\S+)/.exec(run.stderr())![1]!;
  };

  it('says where it listens, as the vendor does, and serves who comes', async () => {
    const url = await listening(start(['--codex', 'app-server', '--listen', 'ws://127.0.0.1:0']));
    await expect(knock(url)).resolves.toBe('HTTP/1.1 101 Switching Protocols');
  });

  it('lets in only who brings the token its command line shows the digest of', async () => {
    const token = randomBytes(32).toString('base64url');
    const digest = createHash('sha256').update(token).digest('hex');
    const url = await listening(
      start([
        ...['--codex', 'app-server', '--listen', 'ws://127.0.0.1:0'],
        ...['--ws-auth', 'capability-token', '--ws-token-sha256', digest],
      ]),
    );
    await expect(knock(url)).resolves.toBe('HTTP/1.1 401 Unauthorized');
    await expect(knock(url, digest)).resolves.toBe('HTTP/1.1 401 Unauthorized');
    await expect(knock(url, token)).resolves.toBe('HTTP/1.1 101 Switching Protocols');
  });

  it('refuses a digest it cannot use, rather than serving everybody', async () => {
    const run = start([
      ...['--codex', 'app-server', '--listen', 'ws://127.0.0.1:0'],
      ...['--ws-auth', 'capability-token', '--ws-token-sha256', 'not-a-digest'],
    ]);
    await waitFor(() => run.child.exitCode !== null, 'the refusal');
    expect(run.child.exitCode).toBe(2);
    expect(run.stderr()).toContain('--ws-token-sha256');
  });
});

describe('ai --hermes', () => {
  it('serves the owned-gateway double only when argv asks for tui-gateway', async () => {
    const run = start(['--hermes', 'tui-gateway']);
    run.child.stdin!.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'session.create',
        params: { cwd: process.cwd(), source: 'tui' },
      })}\n`,
    );
    await waitFor(() => run.stdout().includes('"id":1'), 'session.create reply');
    await waitFor(() => run.stdout().includes('"type":"session.info"'), 'session.info');
    const frames = run
      .stdout()
      .split('\n')
      .filter((line) => line.startsWith('{'))
      .map((line) => JSON.parse(line) as { method?: string; params?: { type?: string } });
    expect(frames.some((frame) => frame.method === 'event' && frame.params?.type === 'gateway.ready')).toBe(true);
    expect(frames.some((frame) => frame.method === 'event' && frame.params?.type === 'session.info')).toBe(true);
    expect(run.stderr()).toContain('IMPOSTER');
  });
});

describe('ai --claude', () => {
  it('is interactive with no subcommand at all, because it has no serve table', async () => {
    const run = start(['--claude']);
    await waitFor(() => run.stdout().includes('IMPOSTER'), 'banner');
    expect(run.stdout()).toContain('claude');
    // Boot ops reached the screen even with no hook settings to deliver them to.
    await waitFor(() => run.stdout().includes('session.start'), 'boot ops');
  });

  it('submits a paste whose Enter arrives late, rather than staging it forever', async () => {
    // Terminal automation commonly writes the paste and the newline separately,
    // and the decoder holds a completed paste for only 15 ms. Before the prompt
    // line kept staged text across operations, `ai --claude` in a Godview pane
    // took a prompt, showed it staged, and never ran a turn.
    const run = start(['--claude']);
    await waitFor(() => run.stdout().includes('session.start'), 'boot ops');

    run.child.stdin!.write('\x1b[200~a late prompt\x1b[201~');
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(run.stdout(), 'nothing should run before Enter').not.toContain('turn.start');

    run.child.stdin!.write('\r');
    await waitFor(() => run.stdout().includes('turn.start'), 'turn from the late Enter');
    expect(run.stdout()).toContain('"a late prompt"');
  });

  it('ignores a stray Enter when nothing is staged', async () => {
    const run = start(['--claude']);
    await waitFor(() => run.stdout().includes('session.start'), 'boot ops');
    run.child.stdin!.write('\r\n\r');
    await new Promise((resolve) => setTimeout(resolve, 250));
    // An empty prompt is not a turn; a vendor would not run one either.
    expect(run.stdout()).not.toContain('turn.start');
  });
});
