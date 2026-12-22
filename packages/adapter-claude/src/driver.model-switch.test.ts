/**
 * The model switch through a whole session: the launch stages the mod, the mod runs from its own folder against the
 * session's real bridge, and the test is the Claude Code around it (`test-support/claude-mod.ts`).
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentAttachRecord, BoundIngress, TerminalAutomationOperation } from '@vibefield/puppeteer-core';
import { projectAgentEvents } from '@vibefield/puppeteer-testing';
import type { ClaudeExec } from './detection.js';
import {
  attachClaudeTuiSession,
  createClaudeSession,
  type ClaudeSession,
  type CreateClaudeSessionOptions,
} from './driver.js';
import { cleanupClaudeSession, type PreparedClaudeSession } from './launch/prepare.js';
import { FakeClaudeSession, stagedModelSwitchMod } from './test-support/claude-mod.js';

const VERSION = '2.1.354';
const starts: ClaudeExec = async () => ({ stdout: 'Validation passed' });
const doesNotStart: ClaudeExec = async () => {
  throw new Error('--plugin-dir has been disabled by your administrator');
};

const ends: Array<() => unknown> = [];
afterEach(async () => {
  for (const end of ends.splice(0).reverse()) await end();
});

function configRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'driver-model-switch-'));
  ends.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

async function launch(options: Partial<CreateClaudeSessionOptions> = {}) {
  let prepared: PreparedClaudeSession | undefined;
  let bound: BoundIngress | undefined;
  const records: AgentAttachRecord[] = [];
  const automations: TerminalAutomationOperation[] = [];
  const configDir = configRoot();
  const session = await createClaudeSession({
    cwd: '/tmp',
    configDir,
    providerVersion: VERSION,
    exec: starts,
    observeOtlpUsage: false,
    ingress: { onBound: (value) => void (bound = value), onAttachRecord: (record) => void records.push(record) },
    ...options,
    ports: {
      spawn: async (launched) => {
        prepared = launched;
        return { runtimeSessionId: 'terminal' };
      },
      automate: async (_id, operation) => {
        automations.push(operation);
        return { accepted: true };
      },
    },
  });
  ends.push(async () => {
    await session.dispose();
    await cleanupClaudeSession(prepared!);
  });
  return { session, prepared: prepared!, bound: bound!, record: records[0], automations, configDir };
}

/** Claude Code running the mod its launch staged, until the test ends. */
async function run(prepared: PreparedClaudeSession): Promise<FakeClaudeSession> {
  const ended = new AbortController();
  ends.push(() => ended.abort());
  const claude = new FakeClaudeSession({
    env: prepared.env,
    after: (ms, next) => {
      if (!ended.signal.aborted) setTimeout(next, ms);
    },
    fetch: async (url, { method, headers, body, redirect }) => {
      const response = await fetch(url, { method, headers, body, redirect, signal: ended.signal });
      return { status: response.status, text: await response.text() };
    },
  });
  claude.sessionId = prepared.sessionId;
  await claude.start(await stagedModelSwitchMod(prepared.modelSwitchMod!));
  return claude;
}

async function offered(session: ClaudeSession) {
  await vi.waitFor(() => expect(session.services.modelSwitch).toBeDefined(), { timeout: 5_000 });
  return session.services.modelSwitch!;
}

/** What Claude Code posts by itself: a hook, or a refresh of its status line. */
function post(prepared: PreparedClaudeSession, bound: BoundIngress, route: 'hooks' | 'statusline') {
  return async (body: Record<string, unknown>): Promise<void> => {
    const response = await fetch(`http://127.0.0.1:${bound.port}/${route}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${bound.token}` },
      body: JSON.stringify({ session_id: prepared.sessionId, cwd: '/tmp', ...body }),
    });
    expect(response.status).toBe(200);
  };
}

describe('the model switch of a session', () => {
  it('is offered once the mod asks, makes the change in Claude Code, and types nothing', async () => {
    const { session, prepared, bound, automations } = await launch();
    const { envelopes } = projectAgentEvents(session);
    expect(session.services.modelSwitch).toBeUndefined();
    const batches = () => envelopes.flatMap(({ event }) => (event.type === 'monitor:batch' ? [event.batch] : []));
    // The session's own two: what its hooks can say, then what its transcript adds.
    await vi.waitFor(() => expect(batches()).toHaveLength(2));
    const before = batches();

    const claude = await run(prepared);
    const modelSwitch = await offered(session);
    expect(modelSwitch.offer).toEqual({ model: true, controls: ['effort'], persistence: 'default' });
    // The monitor hears of it, so a host that reads the offer with each state reads it again: the same capabilities,
    // said anew.
    const [said, ...more] = batches().slice(before.length);
    expect(more).toEqual([]);
    expect(said?.capabilities).toEqual(before.at(-1)!.capabilities);

    // In the middle of a turn, and at a dialog.
    const hook = post(prepared, bound, 'hooks');
    await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'go', prompt_id: 'p1' });
    await hook({ hook_event_name: 'PermissionRequest', prompt_id: 'p1', tool_name: 'Bash', tool_input: {} });
    claude.status = 'waiting';
    await expect(modelSwitch.submit({ kind: 'model', modelId: 'sonnet' })).resolves.toEqual({ status: 'sent' });
    await expect(modelSwitch.submit({ kind: 'control', controlId: 'effort', value: 'low' })).resolves.toEqual({
      status: 'rejected',
      reason: 'native permission dialog pending',
    });
    await hook({ hook_event_name: 'Stop', prompt_id: 'p1' });

    // Claude Code knows better than the hooks whether it is idle.
    await expect(modelSwitch.submit({ kind: 'control', controlId: 'effort', value: 'low' })).resolves.toEqual({
      status: 'rejected',
      reason: 'blocked',
    });
    claude.status = 'idle';
    const effort = modelSwitch.submit({ kind: 'control', controlId: 'effort', value: 'low' });
    await vi.waitFor(() => expect(claude.did).toContainEqual({ effort: 'low' }));
    await post(prepared, bound, 'statusline')({ model: { id: 'claude-sonnet-5-6' }, effort: { level: 'low' } });
    await expect(effort).resolves.toEqual({ status: 'sent' });
    expect(claude.did).toEqual([{ model: 'sonnet' }, { effort: 'low' }]);
    expect(automations).toEqual([]);
  });

  it('is offered again once the same running mod has found a host that restarted', async () => {
    const { session, prepared, bound, record, configDir } = await launch();
    const claude = await run(prepared);
    await offered(session);
    const released = performance.now();
    await session.dispose({ release: true });
    // The mod's open request is answered, never waited out.
    expect(performance.now() - released).toBeLessThan(400);
    expect(session.services.modelSwitch).toBeUndefined();
    expect(existsSync(prepared.modelSwitchMod!)).toBe(true);

    const attached = await attachClaudeTuiSession({
      sessionId: prepared.sessionId,
      runtimeSessionId: 'terminal',
      cwd: '/tmp',
      configDir,
      ingress: bound,
      attachRecord: record,
      automate: async () => ({ accepted: true }),
    });
    ends.push(() => attached.dispose());
    expect(attached.services.modelSwitch).toBeUndefined();
    const modelSwitch = await offered(attached);
    await expect(modelSwitch.submit({ kind: 'model', modelId: 'opus' })).resolves.toEqual({ status: 'sent' });
    expect(claude.did).toEqual([{ model: 'opus' }]);
  });

  it('is never offered by a launch this Claude Code would not start with the mod, or by an older one', async () => {
    const exec = vi.fn(starts);
    for (const options of [
      { exec: doesNotStart },
      { exec, providerVersion: '2.1.345' },
      { exec, providerVersion: undefined },
    ]) {
      const { session, prepared } = await launch(options);
      expect(prepared.args).not.toContain('--plugin-dir');
      expect(prepared.modelSwitchMod).toBeUndefined();
      expect(session.services.modelSwitch).toBeUndefined();
    }
    expect(exec).not.toHaveBeenCalled();
  });

  it('checks with the environment a host’s services run with when it names one, else with this process’s', async () => {
    vi.stubEnv('PUPPETEER_TEST_OF_THIS_PROCESS', 'yes');
    ends.push(() => vi.unstubAllEnvs());
    const environments: Array<NodeJS.ProcessEnv | undefined> = [];
    const exec: ClaudeExec = async (_file, _args, options) => {
      environments.push(options?.env);
      return { stdout: '' };
    };
    const named = await launch({ exec, serviceEnvironment: { PATH: '/service' }, env: { FROM: 'the launch' } });
    const plain = await launch({ exec });
    expect(environments[0]).toEqual({ PATH: '/service', FROM: 'the launch', CLAUDE_CONFIG_DIR: named.configDir });
    expect(environments[1]).toMatchObject({
      PUPPETEER_TEST_OF_THIS_PROCESS: 'yes',
      CLAUDE_CONFIG_DIR: plain.configDir,
    });
    expect(environments[1]).not.toHaveProperty('PUPPETEER_HOOK_TOKEN');
  });

  it('goes with the hook rail it is asked over', async () => {
    const { session, prepared, bound } = await launch({ hookRailFaultInjection: { afterHookEvent: 'Stop' } });
    await run(prepared);
    await offered(session);
    await post(prepared, bound, 'hooks')({ hook_event_name: 'Stop' });
    await vi.waitFor(() => expect(session.services.modelSwitch).toBeUndefined());
  });
});
