/**
 * What goes through the session mod, through a whole session: the launch stages the mod, the mod runs from its own
 * folder against the session's real bridge, and the test is the Claude Code around it (`test-support/claude-mod.ts`).
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  AgentAttachRecord,
  BoundIngress,
  TerminalAutomationOperation,
  TerminalAutomationResult,
} from '@vibefield/puppeteer-core';
import { projectAgentEvents } from '@vibefield/puppeteer-testing';
import type { ClaudeExec } from './detection.js';
import {
  attachClaudeTuiSession,
  createClaudeSession,
  type ClaudeSession,
  type CreateClaudeSessionOptions,
} from './driver.js';
import { cleanupClaudeSession, type PreparedClaudeSession } from './launch/prepare.js';
import recorded from './test-support/claude-context-2.1.354.json' with { type: 'json' };
import { FakeClaudeSession, stagedSessionMod, ULTRACODE_PRINTS } from './test-support/claude-mod.js';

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

async function launch(
  options: Partial<CreateClaudeSessionOptions> = {},
  terminal: (operation: TerminalAutomationOperation) => Promise<TerminalAutomationResult> = async () => ({
    accepted: true,
  }),
) {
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
        return terminal(operation);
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
async function run(
  prepared: PreparedClaudeSession,
  change: Partial<Pick<FakeClaudeSession, 'usage' | 'settings'>> = {},
): Promise<FakeClaudeSession> {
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
  Object.assign(claude, change);
  await claude.start(await stagedSessionMod(prepared.sessionMod!));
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
    expect(modelSwitch.offer).toEqual({ model: true, controls: ['effort', 'mode'], persistence: 'default' });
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

  it('says whether Ultracode is on, as the launch began with it and at each change, whoever makes it', async () => {
    const { session, prepared } = await launch({ ultracode: true });
    const { envelopes } = projectAgentEvents(session);
    const { context } = recorded.usage;
    const settings = JSON.parse(readFileSync(prepared.settingsPath, 'utf8')) as { ultracode?: boolean };
    const claude = await run(prepared, { usage: { context }, settings });
    const modelSwitch = await offered(session);
    expect(modelSwitch.offer.now).toEqual({ mode: 'on' });
    const batches = () => envelopes.filter(({ event }) => event.type === 'monitor:batch').length;

    // A host reads the offer again when the monitor moves.
    let said = batches();
    const off = { kind: 'control', controlId: 'ultracode', value: 'off' } as const;
    await expect(modelSwitch.submit(off)).resolves.toEqual({ status: 'sent' });
    expect(modelSwitch.offer.now).toEqual({ mode: 'off' });
    expect(batches()).toBe(said + 1);

    said = batches();
    await claude.effort('ultracode on', ULTRACODE_PRINTS.on);
    await vi.waitFor(() => expect(modelSwitch.offer.now).toEqual({ mode: 'on' }));
    expect(batches()).toBe(said + 1);
    expect(claude.did).toEqual([{ effort: 'ultracode off' }]);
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
    expect(existsSync(prepared.sessionMod!)).toBe(true);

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
      expect(prepared.sessionMod).toBeUndefined();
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

describe('what the window of a session holds', () => {
  it('is read from Claude Code by its mod while the mod is heard, with a draft in the prompt and in a turn', async () => {
    const { session, prepared, automations, configDir } = await launch();
    expect(session.services.context).toBeUndefined();
    const claude = await run(prepared);
    claude.status = 'busy';
    claude.prompt = { text: 'half a draft', cursor: 6 };
    await offered(session);
    const receipt = await session.services.context!.read();
    expect(receipt).toMatchObject({ status: 'read', reading: { usedTokens: 25_038, windowTokens: 400_000 } });
    // A skill's file is under the config folder and the project of this launch.
    const skills = receipt.status === 'read' ? receipt.reading.parts[2]!.entries : [];
    expect(skills.slice(0, 2).map(({ holds }) => holds![0]!.path)).toEqual([
      join(configDir, 'skills', 'my-own', 'SKILL.md'),
      join('/tmp', '.claude', 'skills', 'of-project', 'SKILL.md'),
    ]);
    expect(claude.fills).toEqual([]);
    expect(automations).toEqual([]);

    await session.dispose();
    expect(session.services.context).toBeUndefined();
  });

  it('is read with more tools than the bridge keeps the names of', async () => {
    const { session, prepared } = await launch();
    const claude = await run(prepared);
    const mcpTools = Array.from({ length: 5_000 }, (_, index) => ({
      name: `mcp__eager__a_tool_with_a_rather_long_name_${index}`,
      tokens: 100,
      isLoaded: true,
    }));
    const { context, promptCache } = claude.usage;
    claude.usage = { promptCache, context: { ...context, breakdown: { ...context.breakdown!, mcpTools } } };
    await offered(session);
    const receipt = await session.services.context!.read();
    if (receipt.status !== 'read') throw new Error(receipt.reason);
    const [system, mcp, ...rest] = receipt.reading.parts;
    expect([system, ...rest].map((part) => part!.tokens)).toEqual([15_465, 2_206, 1_514, 4_799]);
    expect(mcp!.tokens).toBe(1_054);
    const named = mcp!.entries.find(({ name }) => name === 'eager')!.holds!.length;
    expect(named).toBeGreaterThan(1_000);
    expect(named).toBeLessThan(5_000);
  });
});

describe('the ring of a session', () => {
  /** A session, and what its two rails say of its window: the state's, and the monitor's. */
  async function ringed(options?: Partial<CreateClaudeSessionOptions>) {
    const launched = await launch(options);
    const projection = projectAgentEvents(launched.session);
    return {
      ...launched,
      projection,
      statusLine: post(launched.prepared, launched.bound, 'statusline'),
      rings: () =>
        [
          projection.state.contextWindow,
          projection.monitorBatches
            .flatMap(({ updates }) => updates)
            .flatMap((update) => (update.family === 'context' && 'values' in update ? [update.values] : []))
            .at(-1)?.[0]?.value,
        ].map((ring) => ring && ['usedPercent' in ring ? ring.usedPercent : ring.usedPercentage, ring.capacityTokens]),
    };
  }

  it('is of the window Claude Code compacts in once the mod has said it, and of the status line until then', async () => {
    const { session, prepared, statusLine, rings } = await ringed();
    const unanswered = { context_window_size: 1_000_000, total_input_tokens: 0, current_usage: null };
    await statusLine({ context_window: unanswered });
    expect(rings()).toMatchObject([
      [0, 1_000_000],
      [undefined, 1_000_000],
    ]);

    await run(prepared);
    await offered(session);
    await statusLine({ context_window: unanswered });
    expect(rings()).toMatchObject([
      [0, 400_000],
      [undefined, 400_000],
    ]);
  });

  /** Stop a session and resume its conversation: the new process says as little of its window to the mod as here. */
  async function resume({ session, prepared, configDir }: Awaited<ReturnType<typeof ringed>>) {
    await session.dispose();
    mkdirSync(join(configDir, 'projects', 'work'), { recursive: true });
    writeFileSync(join(configDir, 'projects', 'work', `${prepared.sessionId}.jsonl`), '');
    const resumed = await ringed({ configDir, resume: prepared.sessionId });
    const { context } = recorded.usage;
    const breakdown = { ...context.breakdown, rawMaxTokens: 1_000_000, autoCompactThreshold: 967_000 };
    await run(resumed.prepared, { usage: { context: { ...context, breakdown } } });
    await offered(resumed.session);
    return resumed;
  }

  /** The status line of a conversation of 210,000 tokens. */
  const says = (used_percentage: number, model = 'claude-opus-5-6') => ({
    version: '2.1.355',
    model: { id: model },
    context_window: {
      context_window_size: 1_000_000,
      current_usage: { input_tokens: 210_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      used_percentage,
    },
  });
  const answered = { prompt_cache: { warm: true } };

  it('is of another window as soon as there is one: with the first answer, and on a model picked by hand', async () => {
    const { session, prepared, projection, statusLine, rings } = await ringed();
    const { context } = recorded.usage;
    const claude = await run(prepared, { usage: { context } });
    await offered(session);
    await statusLine(says(53));
    await session.services.context!.read();
    const requests = vi.spyOn(claude.$.http, 'fetch');

    claude.usage = recorded.usage;
    await statusLine({ ...says(53), ...answered });
    await vi.waitFor(() => {
      expect(rings()).toEqual([
        [53, 400_000],
        [53, 400_000],
      ]);
    });

    claude.usage = {
      ...recorded.usage,
      context: { ...context, breakdown: { ...context.breakdown, rawMaxTokens: 800_000 } },
    };
    await statusLine({ ...says(26, 'claude-sonnet-5-6'), ...answered });
    await vi.waitFor(() => {
      expect(rings()).toEqual([
        [26, 800_000],
        [26, 800_000],
      ]);
    });

    // The mod is asked at those two moments, and not with every status line.
    await statusLine({ ...says(27, 'claude-sonnet-5-6'), ...answered });
    await session.services.context!.read();
    expect(requests).toHaveBeenCalledTimes(3);

    // It has no figures now, so nothing is told again.
    claude.usage = { context: {} };
    const told = projection.monitorBatches.length;
    await statusLine({ ...says(27, 'claude-haiku-5-5'), ...answered });
    await session.services.context!.read();
    expect(projection.monitorBatches).toHaveLength(told + 1);
  });

  it('stands as it was after a Stop and a Resume, where Claude Code itself says less until it has answered', async () => {
    const before = await ringed();
    await run(before.prepared);
    await offered(before.session);
    await before.statusLine({ ...says(53), ...answered });
    const ring = [
      [53, 400_000],
      [53, 400_000],
    ];
    expect(before.rings()).toEqual(ring);
    // Its model was changed meanwhile. A host resumes it with the one it was launched with.
    await before.statusLine({ ...says(53, 'claude-sonnet-5-6'), ...answered });

    const resumed = await resume(before);
    await resumed.statusLine(says(21));
    expect(resumed.rings()).toEqual(ring);
    await expect(resumed.session.services.context!.read()).resolves.toMatchObject({
      reading: { windowTokens: 400_000, compactsAtTokens: 367_000 },
    });

    // On another model it was never measured, and a window that nobody knows is not made up.
    await resumed.statusLine(says(21, 'claude-haiku-5-5'));
    expect(resumed.rings()).toEqual([undefined, undefined]);
    await resumed.statusLine({ ...says(53, 'claude-haiku-5-5'), ...answered });
    expect(resumed.rings()).toEqual([
      [53, 1_000_000],
      [53, 1_000_000],
    ]);
  });

  it('is of a window the mod said after the last status line before the Stop', async () => {
    const before = await ringed();
    await before.statusLine({ ...says(53), ...answered });
    expect(before.rings()[0]).toEqual([53, 1_000_000]);
    await run(before.prepared);
    await offered(before.session);

    const resumed = await resume(before);
    await resumed.statusLine(says(21));
    expect(resumed.rings()[0]).toEqual([53, 400_000]);
  });

  it('is of no other conversation, also before the first status line', async () => {
    const other = await launch();
    await run(other.prepared);
    await offered(other.session);
    await other.session.dispose();

    const { session, prepared } = await launch();
    await run(prepared, { usage: { context: recorded.usage.context } });
    await offered(session);
    await expect(session.services.context!.read()).resolves.toMatchObject({ status: 'unavailable' });
  });
});

describe('a message to a session with something half written in its prompt', () => {
  const DRAFT = { text: 'half a draft', cursor: 6 };

  /** A session whose terminal types into the fake Claude Code; `before` runs as the host's words arrive there. */
  async function drafting(
    before: (claude: FakeClaudeSession) => TerminalAutomationResult | undefined = () => undefined,
  ) {
    let claude: FakeClaudeSession | undefined;
    const launched = await launch({}, async (operation) => {
      const refused = before(claude!);
      if (refused !== undefined) return refused;
      if (operation.kind !== 'paste') throw new Error(`the terminal was asked to ${operation.kind}`);
      claude!.type(operation.text);
      const prompt = claude!.prompt.text;
      void claude!.enter();
      void post(
        launched.prepared,
        launched.bound,
        'hooks',
      )({ hook_event_name: 'UserPromptSubmit', prompt, prompt_id: 'p' });
      return { accepted: true };
    });
    projectAgentEvents(launched.session);
    claude = await run(launched.prepared);
    await offered(launched.session);
    claude.prompt = { ...DRAFT };
    return { ...launched, claude };
  }

  it('goes out alone, as the person’s own words, and the draft is back', async () => {
    const { session, claude, automations } = await drafting();
    await expect(session.services.prompt.submit({ text: 'from the host' })).resolves.toEqual({
      status: 'confirmed',
      turnId: 'p',
    });
    expect(automations).toEqual([{ kind: 'paste', text: 'from the host', submit: true }]);
    expect(claude.sent).toEqual(['from the host']);
    await vi.waitFor(() => expect(claude.prompt).toEqual(DRAFT));
  });

  it('goes out at once also right after a model switch, when the mod is asked for its window', async () => {
    const { session, prepared, bound, claude } = await drafting();
    await session.services.modelSwitch!.submit({ kind: 'model', modelId: 'sonnet' });
    await post(prepared, bound, 'statusline')({ model: { id: 'claude-sonnet-5-6' }, prompt_cache: { warm: true } });
    void session.services.prompt.submit({ text: 'from the host' });
    await vi.waitFor(() => expect(claude.sent).toEqual(['from the host']), { timeout: 500 });
  });

  it('is refused, and nothing typed, while a draft stands there that could not be put back', async () => {
    const { session, claude, automations } = await drafting();
    claude.prompt = { text: '[Image #1] what is it', cursor: 21 };
    await expect(session.services.prompt.submit({ text: 'from the host' })).resolves.toEqual({
      status: 'rejected',
      reason: 'the prompt holds a paste or a picture, which would be lost',
    });
    expect(automations).toEqual([]);
    expect(claude.prompt).toEqual({ text: '[Image #1] what is it', cursor: 21 });
  });

  it('is refused in the terminal’s own words when a key comes between, and the draft and the key are both there', async () => {
    const { session, claude } = await drafting((there) => {
      there.type('x');
      return { accepted: false, reason: 'human-input-conflict' };
    });
    await expect(session.services.prompt.submit({ text: 'from the host' })).resolves.toEqual({
      status: 'rejected',
      reason: 'human-input-conflict',
    });
    await vi.waitFor(() => expect(claude.prompt).toEqual({ text: 'half ax draft', cursor: 7 }));
    expect(claude.sent).toEqual([]);
  });

  it('leaves no draft behind when the host goes in between', async () => {
    const { session, claude } = await drafting((there) => {
      expect(there.prompt.text).toBe('');
      void session.dispose({ release: true });
      return { accepted: false, reason: 'the host is going' };
    });
    await session.services.prompt.submit({ text: 'from the host' });
    expect(claude.prompt.text).toBe('');
    await vi.waitFor(() => expect(claude.prompt).toEqual(DRAFT), { timeout: 5_000 });
  });
});
