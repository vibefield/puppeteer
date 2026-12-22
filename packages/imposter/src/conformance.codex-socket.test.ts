/**
 * The codex imposter on a socket — the transport every REAL codex session
 * uses (docs/archive/IMPOSTER.md §9.3, CODEX-SURFACE-FINDINGS §8).
 *
 * `conformance.codex.test.ts` drives the same persona over stdio NDJSON, which
 * is the path almost nothing takes: `adapter-codex` runs `codex app-server` on
 * a loopback port, tells it to ask for a word, and speaks WebSocket to it for
 * every session it owns. Until this file existed, the imposter's coverage was
 * inverted — thorough on the rare transport, absent on the load-bearing one —
 * and that hole is why godview refused to let `ai --codex` into a pane at all.
 *
 * Nothing here is reimplemented. The suite calls the ADAPTER's own
 * `spawnAppServer` and `connectAppServerEndpoint`, so what is under test is the
 * pair as the adapter actually uses it, down to the argv and readiness probe.
 * Persona selection comes from argv0 through a symlink named `codex`, because
 * `spawnAppServer` passes no environment to the child it spawns — which is the
 * same reason an app has to reach the imposter this way (§11.2).
 */
import { chmodSync, existsSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { AdapterEventCandidate } from '@vibefield/puppeteer-core';
import {
  connectAppServerEndpoint,
  createCodexSession,
  spawnAppServer,
  type CodexSession,
} from '@vibefield/puppeteer-adapter-codex';

const AI = join(dirname(dirname(fileURLToPath(import.meta.url))), 'bin', 'ai.mjs');

const temporaries = new Set<string>();
const disposers = new Set<() => Promise<void>>();
let session: CodexSession | undefined;

afterEach(async () => {
  await session?.dispose().catch(() => undefined);
  session = undefined;
  for (const dispose of disposers) await dispose();
  disposers.clear();
  for (const path of temporaries) rmSync(path, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  temporaries.clear();
});

// Kept under the suite's 20 s testTimeout so this deadline fires first and
// names the milestone that was missed, rather than leaving vitest to report a
// bare timeout.
async function waitFor(predicate: () => boolean, label: string, timeoutMs = 15000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for ${label}`);
}

/** A `codex`-named symlink to `ai`, which is all an app has to do to reach it. */
function codexShim(): string {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'puppeteer-codex-shim-')));
  temporaries.add(directory);
  chmodSync(AI, 0o755);
  const shim = join(directory, 'codex');
  symlinkSync(AI, shim);
  return shim;
}

// Symlinks need privileges on Windows. The stdio conformance suite covers both platforms.
describe.skipIf(process.platform === 'win32')('the codex imposter, served over a socket', () => {
  it('answers the adapter’s own transport, spawned exactly as it spawns the vendor', async () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'puppeteer-codex-socket-')));
    temporaries.add(cwd);

    // The adapter's spawn helper, unmodified: it appends the listener and the
    // digest of the word to ask for, and reads the port the start line says.
    const server = spawnAppServer({ executable: codexShim() });
    disposers.add(() => server.dispose());
    await server.ready();
    const endpoint = server.endpoint();
    expect(endpoint).toMatchObject({ kind: 'websocket', token: expect.anything() });

    const events: AdapterEventCandidate[] = [];
    session = await createCodexSession({ cwd, transport: connectAppServerEndpoint(endpoint) });
    session.events.onCandidate((envelope) => events.push(envelope));

    // A thread exists, which means the handshake completed, `initialize` was
    // answered through the gate, and `thread/start` minted an id — the whole
    // chain the pane path needs, over the wire the pane path uses.
    expect(session.sessionId).toMatch(/^[0-9a-f-]{36}$/);

    await session.services.prompt.submit({ text: 'summarise the repo' });
    await waitFor(() => events.some((envelope) => envelope.event.type === 'turn:completed'), 'a completed turn');

    const assistant = events.find((envelope) => envelope.event.type === 'conversation:assistant-message');
    expect(assistant).toBeDefined();
    // Frames are not lines: an assistant reply that arrived intact proves the
    // WS framing round-tripped, not merely that something connected.
    if (assistant?.event.type === 'conversation:assistant-message')
      expect(assistant.event.text.length).toBeGreaterThan(0);
  });

  it('serves several clients at once, because the TUI joins beside the controller', async () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'puppeteer-codex-socket-')));
    temporaries.add(cwd);
    const server = spawnAppServer({ executable: codexShim() });
    disposers.add(() => server.dispose());
    await server.ready();
    const endpoint = server.endpoint();

    session = await createCodexSession({ cwd, transport: connectAppServerEndpoint(endpoint) });
    const owned = session.sessionId;

    // A second connection to the same server, exactly as the relay makes one
    // for `codex resume <id> --remote`. It must not disturb the first: a server
    // that could only hold one client would drop the controller the moment the
    // pane attached.
    const second = connectAppServerEndpoint(endpoint);
    const replies: unknown[] = [];
    second.onMessage((message) => replies.push(message));
    second.send({ id: 1, method: 'initialize', params: {} });
    await waitFor(() => replies.length > 0, 'the second client’s initialize reply');
    second.close();

    expect(session.sessionId).toBe(owned);
  });

  it('serves a unix socket too, and removes it on the way out, so a stale file cannot report ready', async () => {
    const server = spawnAppServer({ executable: codexShim(), transport: 'unix' });
    disposers.add(() => server.dispose());
    await server.ready();
    const endpoint = server.endpoint();
    if (endpoint.kind !== 'unix') throw new Error(`expected a unix endpoint, received ${endpoint.kind}`);
    const { path } = endpoint;
    expect(existsSync(path)).toBe(true);
    await server.dispose();
    // A file left behind by a dead imposter would stay at the path and refuse
    // every connection, so a closed server must not leave its socket behind.
    await waitFor(() => !existsSync(path), 'the socket file to be removed');
  });
});
