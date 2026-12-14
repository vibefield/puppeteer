import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { AgentHost, TerminalSpec } from '@vibefield/puppeteer-core';
import { piCwdKey } from '@vibefield/puppeteer-adapter-pi';
import { createAgentRuntime, type ProfileRegistrySnapshot } from '@vibefield/puppeteer-runtime';
import { createBuiltinProviders } from './providers.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

it('binds a typed Pi launch, its account and its continuation to the effective --agent-dir', async () => {
  vi.stubEnv('PI_CODING_AGENT_SESSION_DIR', undefined);
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'builtin-pi-continuation-')));
  const launches: TerminalSpec[] = [];
  const host: AgentHost = {
    async spawnTerminal(spec) {
      launches.push(spec);
      return { runtimeSessionId: 'resumed' };
    },
    async automateTerminal() {
      return { accepted: true };
    },
  };
  let snapshot: ProfileRegistrySnapshot | undefined;
  const runtime = createAgentRuntime({
    host,
    defaultCwd: cwd,
    providers: createBuiltinProviders().filter(({ descriptor }) => descriptor.id === 'pi'),
    profiles: {
      rootsDirectory: join(cwd, 'profiles'),
      store: {
        async load() {
          return snapshot;
        },
        async save(next) {
          snapshot = next;
        },
      },
    },
  });
  try {
    const shell = await runtime.createProfile({ providerId: 'pi', label: 'Shell' });
    const selected = await runtime.createProfile({ providerId: 'pi', label: 'Selected' });
    if ('status' in shell || 'status' in selected) throw new Error('expected two managed accounts');

    const agentDir = join(selected.dataRoot, 'agent');
    const sessionDir = join(agentDir, 'sessions', piCwdKey(cwd));
    const expected = { PI_CODING_AGENT_DIR: agentDir, PI_CODING_AGENT_SESSION_DIR: sessionDir };

    const named = await runtime.prepareSession({ agent: 'pi', cwd, profile: selected.id });
    if ('error' in named) throw new Error(named.error.message);
    expect(named.launch.env).toMatchObject(expected);
    expect(JSON.parse(named.continuation.state!)).toMatchObject({ agentDir, sessionDir });
    await runtime.cancelPrepared(named.preparationId);

    const prepared = await runtime.prepareInvocation({
      providerId: 'pi',
      cwd,
      argv: ['--agent-dir', '~/agent'],
      environment: { HOME: selected.dataRoot, PI_CODING_AGENT_DIR: join(shell.dataRoot, 'agent') },
      implementation: { kind: 'native' },
    });
    if ('error' in prepared) throw new Error(prepared.error.message);
    const id = prepared.nativeSession.id;
    expect(prepared.launch.env).toMatchObject(expected);
    expect(prepared.launch.args).toEqual(['--session-dir', sessionDir, '--session-id', id]);
    expect(JSON.parse(prepared.continuation.state!)).toMatchObject({ agentDir, sessionDir });

    // Model the journal header Pi persists in the prepared session directory.
    await mkdir(sessionDir, { recursive: true });
    const header = { type: 'session', version: 3, id, timestamp: '2026-12-12T00:00:00Z', cwd };
    await writeFile(join(sessionDir, `${id}.jsonl`), `${JSON.stringify(header)}\n`);
    const adopted = await runtime.adoptPrepared(prepared.preparationId, { terminalSessionId: 'initial' });
    if ('error' in adopted) throw new Error(adopted.error.message);
    expect(adopted.profileId).toBe(selected.id);
    await runtime.handleProcessExit('initial', { exitCode: 0, signal: null, reason: 'process-exit' });

    // Without a profile hint the continuation alone must still find the right journal.
    const resumed = await runtime.resume({ continuation: adopted.continuation, cwd });
    if ('error' in resumed) throw new Error(resumed.error.message);
    expect(launches).toMatchObject([{ env: expected, args: ['--session-dir', sessionDir, '--session', id] }]);
  } finally {
    await runtime.dispose();
    await rm(cwd, { recursive: true, force: true });
  }
});
