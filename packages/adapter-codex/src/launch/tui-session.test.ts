import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AdapterEventCandidateSchema,
  type AdapterEventCandidate,
  type AgentHost,
  type AgentRunBriefing,
  type AgentTurnStopService,
} from '@vibefield/puppeteer-core';

type TapDoor = { onGuest?: (nth: number) => void; onTurnedAway?: () => void; open?: boolean; word?: string };

const fakes = vi.hoisted(() => {
  const observerListeners = new Set<(candidate: AdapterEventCandidate) => void>();
  return {
    createObserver: vi.fn(),
    observerListeners,
    observerOnCandidate: vi.fn((listener: (candidate: AdapterEventCandidate) => void) => {
      observerListeners.add(listener);
      return () => {
        observerListeners.delete(listener);
      };
    }),
    observerDispose: vi.fn(),
    observerOnThread: vi.fn((_listener: (info: { threadId: string }) => void) => () => true),
    observerOnThreadLeft: vi.fn((_listener: () => void) => () => true),
    observerSettingsUpdated: vi.fn(),
    observerServerGone: vi.fn(),
    /** Ends the app-server's process, as `AppServerHandle.exited` says it. */
    serverExits: undefined as unknown as (exit: { code: number | null; signal: string | null }) => void,
    serverDispose: vi.fn(),
    serverReady: vi.fn(),
    spawnServer: vi.fn(),
    transport: {},
    connect: vi.fn(),
    tapReady: vi.fn(),
    tapShut: vi.fn(),
    tapDispose: vi.fn(),
    tapClientMessage: undefined as ((message: unknown) => void) | undefined,
    tapServerReader: undefined as { waiting(frame: Buffer): boolean; message(message: unknown): void } | undefined,
    tapAmends: undefined as ((message: unknown) => unknown) | undefined,
    tapDoor: undefined as TapDoor | undefined,
    tapEndpoint: vi.fn(),
  };
});

vi.mock('../observation/observer.js', () => ({
  createCodexObserver: fakes.createObserver,
}));

vi.mock('../transport/app-server-process.js', () => ({
  spawnAppServer: fakes.spawnServer,
}));

vi.mock('../transport/ws-transport.js', () => ({
  connectAppServerEndpoint: fakes.connect,
  appServerRemoteAddress: vi.fn((endpoint: { kind: string; path?: string; url?: string }) =>
    endpoint.kind === 'unix' ? `unix://${endpoint.path}` : endpoint.url,
  ),
  createWebSocketTapProxy: vi.fn(
    (
      _upstream: { kind: string; path?: string; url?: string },
      onClientMessage: (message: unknown) => void,
      onServerMessage?: { waiting(frame: Buffer): boolean; message(message: unknown): void },
      amendClientMessage?: (message: unknown) => unknown,
      door?: TapDoor,
    ) => {
      fakes.tapClientMessage = onClientMessage;
      fakes.tapServerReader = onServerMessage;
      fakes.tapAmends = amendClientMessage;
      fakes.tapDoor = door;
      return {
        endpoint: fakes.tapEndpoint,
        ready: fakes.tapReady,
        shut: fakes.tapShut,
        dispose: fakes.tapDispose,
      };
    },
  ),
}));

import { createCodexTuiSession, prepareCodexTuiSession, type CreateCodexTuiSessionOptions } from './tui-session.js';

function host(): AgentHost {
  return {
    spawnTerminal: vi.fn(async () => ({ runtimeSessionId: 'spawned-pane' })),
    automateTerminal: vi.fn(async () => ({ accepted: true as const })),
  };
}

/** The observer publishes the thread's record of a submitted input as `turn:started` with its text. */
function threadRecords(prompt: string, turnId: string): void {
  const candidate: AdapterEventCandidate = {
    type: 'turn:started',
    sessionId: 'thread-1',
    timestamp: '2026-11-19T00:00:00.000Z',
    monotonicTime: 0,
    source: 'native-hook',
    confidence: 'authoritative',
    event: { type: 'turn:started', turnId, prompt },
  };
  for (const listener of [...fakes.observerListeners]) listener(candidate);
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

/** A frame of the server's that names nothing the relay looks for. */
const QUIET = Buffer.from('{"method":"turn/started"}');

describe('Codex TUI preparation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fakes.observerListeners.clear();
    fakes.serverReady.mockResolvedValue(undefined);
    fakes.serverDispose.mockResolvedValue(undefined);
    fakes.tapReady.mockResolvedValue(undefined);
    fakes.tapDispose.mockResolvedValue(undefined);
    fakes.observerDispose.mockResolvedValue(undefined);
    fakes.connect.mockImplementation(() => fakes.transport);
    fakes.tapEndpoint.mockReturnValue({ kind: 'unix', path: '/tmp/codex-tap.sock' });
    const exited = new Promise((resolve) => (fakes.serverExits = resolve));
    fakes.spawnServer.mockReturnValue({
      exited,
      process: { pid: 4242 },
      endpoint: () => ({ kind: 'unix', path: '/tmp/codex.sock' }),
      ready: fakes.serverReady,
      dispose: fakes.serverDispose,
    });
    fakes.createObserver.mockResolvedValue({
      sessionId: 'thread-1',
      observationLevel: () => 'structured',
      threadPath: () => '/tmp/thread.jsonl',
      events: { onCandidate: fakes.observerOnCandidate },
      attachThread: vi.fn(),
      onThread: fakes.observerOnThread,
      onThreadLeft: fakes.observerOnThreadLeft,
      settingsUpdated: fakes.observerSettingsUpdated,
      serverGone: fakes.observerServerGone,
      dispose: fakes.observerDispose,
    });
  });

  it.each([false, true])('forwards briefing into the observer, never TUI argv (resume=%s)', async (resume) => {
    const briefing = {
      mcpServers: { field: { command: 'door', env: { TOKEN: 'secret' } } },
      allowTools: ['field/*'],
      instructions: 'role',
    };
    const prepared = await prepareCodexTuiSession({
      cwd: '/work',
      host: host(),
      ...(resume ? { resume: 'thread-old' } : {}),
      ...briefing,
    });
    expect(fakes.createObserver).toHaveBeenCalledWith(
      expect.objectContaining({ [resume ? 'resumeOverrides' : 'start']: expect.objectContaining(briefing) }),
    );
    expect(JSON.stringify(prepared.launch)).not.toContain('secret');
    expect(JSON.stringify(prepared.launch)).not.toContain('role');
    await prepared.dispose();
  });

  describe('naming the app-server to the host', () => {
    const paths = {
      fresh: {},
      resume: { resume: 'thread-old' },
      picker: { resumeInvocation: ['resume'] },
      imposter: { appServerEnv: { AI_PERSONA: 'codex' } },
    };

    it.each(Object.entries(paths))('names it before the thread opens (%s)', async (_path, launch) => {
      let answer!: () => void;
      const onHelperProcess = vi.fn(() => new Promise<void>((resolve) => (answer = resolve)));
      const before = Date.now();
      const preparing = prepareCodexTuiSession({ cwd: '/work', host: host(), ingress: { onHelperProcess }, ...launch });
      await vi.waitFor(() => expect(onHelperProcess).toHaveBeenCalledOnce());
      expect(onHelperProcess).toHaveBeenCalledWith({ pid: 4242, startedAtMs: expect.any(Number) });
      const { startedAtMs } = (onHelperProcess.mock.calls[0] as unknown as [{ startedAtMs: number }])[0];
      expect(startedAtMs).toBeGreaterThanOrEqual(before);
      expect(fakes.serverReady.mock.invocationCallOrder[0]).toBeLessThan(onHelperProcess.mock.invocationCallOrder[0]!);
      // Held until the host answers: nothing that can start an MCP server has gone yet.
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(fakes.createObserver).not.toHaveBeenCalled();
      answer();
      const prepared = await preparing;
      expect(fakes.createObserver).toHaveBeenCalledOnce();
      await prepared.dispose();
    });

    it('refuses the launch honestly when the hook throws, and stops the helper', async () => {
      const onHelperProcess = vi.fn(() => Promise.reject(new Error('the floor said no')));
      await expect(
        prepareCodexTuiSession({ cwd: '/work', host: host(), ingress: { onHelperProcess } }),
      ).rejects.toMatchObject({ code: 'RUN_HELPER_UNNAMED' });
      expect(fakes.createObserver).not.toHaveBeenCalled();
      expect(fakes.serverDispose).toHaveBeenCalledOnce();
    });

    it('prepares as before under a host that has no hook', async () => {
      const prepared = await prepareCodexTuiSession({ cwd: '/work', host: host(), ingress: { port: 1 } });
      expect(fakes.createObserver).toHaveBeenCalledOnce();
      await prepared.dispose();
    });
  });

  describe('the directory a briefed resume names', () => {
    const lastObserver = (): Record<string, unknown> =>
      fakes.createObserver.mock.lastCall?.[0] as Record<string, unknown>;

    it("leaves a typed resume where its thread ran, and hands the preflight the pane's directory apart", async () => {
      const prepared = await prepareCodexTuiSession({
        cwd: '/pane',
        host: host(),
        resume: 'thread-old',
        instructions: 'role',
        keepThreadCwd: true,
      });
      expect(lastObserver().resumeOverrides).toEqual(expect.objectContaining({ instructions: 'role' }));
      expect(lastObserver().resumeOverrides).not.toHaveProperty('cwd');
      expect(lastObserver().configCwd).toBe('/pane');
      await prepared.dispose();
    });

    it("moves a host's resume to the launch directory, as it always has", async () => {
      const prepared = await prepareCodexTuiSession({
        cwd: '/pane',
        host: host(),
        resume: 'thread-old',
        instructions: 'role',
      });
      expect(lastObserver().resumeOverrides).toEqual(expect.objectContaining({ cwd: '/pane' }));
      await prepared.dispose();
    });
  });

  describe('under withhold', () => {
    const conflict = { field: 'mcpServers', code: 'CONFLICTING_LAUNCH_FIELD' };

    it('takes the picker bare, and says so, where it would have refused', async () => {
      const prepared = await prepareCodexTuiSession({
        cwd: '/work',
        host: host(),
        resumeInvocation: ['resume'],
        instructions: 'role',
        briefingRefusal: 'withhold',
      });
      expect(prepared.briefingWithheld).toEqual([{ field: 'instructions', code: 'UNSUPPORTED_LAUNCH_FIELD' }]);
      expect(fakes.spawnServer).toHaveBeenCalledOnce();
      await prepared.dispose();
    });

    it('takes the imposter bare too', async () => {
      const prepared = await prepareCodexTuiSession({
        cwd: '/work',
        host: host(),
        appServerEnv: { AI_PERSONA: 'codex' },
        mcpServers: { field: { command: 'door' } },
        briefingRefusal: 'withhold',
      });
      expect(prepared.briefingWithheld).toEqual([{ field: 'mcpServers', code: 'UNSUPPORTED_LAUNCH_FIELD' }]);
      expect(fakes.createObserver.mock.lastCall?.[0]).toMatchObject({ start: { cwd: '/work' } });
      expect(fakes.createObserver.mock.lastCall?.[0].start).not.toHaveProperty('mcpServers');
      await prepared.dispose();
    });

    it('adds what the live connection withheld, on one app-server', async () => {
      fakes.createObserver.mockResolvedValue({
        sessionId: 'thread-1',
        briefingWithheld: [conflict],
        observationLevel: () => 'structured',
        threadPath: () => undefined,
        events: { onCandidate: fakes.observerOnCandidate },
        attachThread: vi.fn(),
        onThread: fakes.observerOnThread,
        onThreadLeft: fakes.observerOnThreadLeft,
        settingsUpdated: fakes.observerSettingsUpdated,
        dispose: fakes.observerDispose,
      });
      const prepared = await prepareCodexTuiSession({
        cwd: '/work',
        host: host(),
        mcpServers: { field: { command: 'door' } },
        briefingRefusal: 'withhold',
      });
      expect(fakes.createObserver).toHaveBeenCalledWith(expect.objectContaining({ briefingRefusal: 'withhold' }));
      expect(prepared.briefingWithheld).toEqual([conflict]);
      expect(fakes.spawnServer).toHaveBeenCalledOnce();
      await prepared.dispose();
    });

    it('reports nothing when nothing went unapplied', async () => {
      const prepared = await prepareCodexTuiSession({ cwd: '/work', host: host(), briefingRefusal: 'withhold' });
      expect(prepared).not.toHaveProperty('briefingWithheld');
      await prepared.dispose();
    });
  });

  it('refuses a briefed resume picker before starting a helper', async () => {
    await expect(
      prepareCodexTuiSession({ cwd: '/work', host: host(), resumeInvocation: ['resume'], instructions: 'role' }),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_LAUNCH_FIELD' });
    expect(fakes.spawnServer).not.toHaveBeenCalled();
  });

  it.each(
    Object.entries({
      fresh: {},
      resumed: { resume: 'thread-old' },
      typed: { resume: 'thread-old', keepThreadCwd: true, tuiArguments: ['--search'] },
      picker: { resumeInvocation: ['resume'] },
    }),
  )("offers the observer's turn stop while it has one, and types nothing to use it (%s)", async (_path, launch) => {
    const terminalHost = host();
    const observer = {
      ...(await fakes.createObserver()),
      turnStop: undefined as AgentTurnStopService | undefined,
    };
    fakes.createObserver.mockResolvedValue(observer);
    const prepared = await prepareCodexTuiSession({ cwd: '/work', host: terminalHost, ...launch });
    const session = await prepared.adopt('existing-pane');
    // Nothing to stop yet: the picker has not chosen, or this Codex is too old.
    expect(session.services.turnStop).toBeUndefined();
    observer.turnStop = { stop: { kind: 'native' }, submit: vi.fn(async () => ({ accepted: true as const })) };
    expect(session.services.turnStop?.stop).toEqual({ kind: 'native' });
    await expect(session.services.turnStop!.submit()).resolves.toEqual({ accepted: true });
    expect(terminalHost.automateTerminal).not.toHaveBeenCalled();
    await prepared.dispose();
  });

  describe('the voice of a run', () => {
    const offer = { offer: 'offer', items: [] };

    /** A session on an app-server that holds calls, and what each connection to it is asked, as it is asked. */
    async function speaking(holdsCalls = true) {
      const observer = { ...(await fakes.createObserver()), holdsCalls };
      fakes.createObserver.mockResolvedValue(observer);
      const asked: string[] = [];
      let connections = 0;
      const told: Record<string, [string, object]> = {
        'thread/realtime/start': ['thread/realtime/sdp', { sdp: 'answer' }],
        'thread/realtime/stop': ['thread/realtime/closed', { reason: 'requested' }],
      };
      fakes.connect.mockImplementation(() => {
        const on = ++connections;
        let hear: (message: unknown) => void = () => undefined;
        return {
          send({ id, method }: { id?: number; method: string }) {
            asked.push(`${on} ${method}`);
            if (id === undefined) return;
            setImmediate(() => {
              hear({ jsonrpc: '2.0', id, result: { account: { type: 'chatgpt' } } });
              const [name, params] = told[method] ?? [];
              if (name) hear({ jsonrpc: '2.0', method: name, params: { threadId: 'thread-1', ...params } });
            });
          },
          onMessage: (handler: (message: unknown) => void) => void (hear = handler),
          onClose: () => undefined,
          close: () => void asked.push(`${on} closes`),
        };
      });
      const prepared = await prepareCodexTuiSession({ cwd: '/work', host: host() });
      const session = await prepared.adopt('pane');
      return { observer, session, asked, connections: () => connections };
    }

    it('is offered while the thread can hold a call, and connects to the app-server for the first', async () => {
      const { observer, session, connections } = await speaking(false);
      expect(session.services.voice).toBeUndefined();
      observer.holdsCalls = true;
      // The observer's and the model switch's.
      expect(connections()).toBe(2);
      await expect(session.services.voice!.start(offer)).resolves.toEqual({ status: 'answered', answer: 'answer' });
      expect(connections()).toBe(3);
      expect(fakes.connect).toHaveBeenLastCalledWith({ kind: 'unix', path: '/tmp/codex.sock' });
      await session.dispose();
    });

    it('goes on with the call it was offered for, and ends it as the terminal leaves the thread', async () => {
      const { observer, session, asked } = await speaking();
      const voice = session.services.voice!;
      const heard = vi.fn();
      voice.subscribe(heard);
      await voice.start(offer);
      observer.holdsCalls = false;
      expect(session.services.voice).toBeUndefined();
      await expect(voice.tell('news')).resolves.toEqual({ status: 'sent' });
      fakes.observerOnThreadLeft.mock.lastCall![0]();
      expect(heard).toHaveBeenCalledExactlyOnceWith({ type: 'ended', reason: 'lost' });
      // Between two threads there is none to place a call on.
      await expect(voice.start(offer)).resolves.toMatchObject({ status: 'rejected', code: 'unavailable' });
      await voice.stop();
      expect(asked.slice(-2)).toEqual(['3 thread/realtime/stop', '3 closes']);
      await session.dispose();
    });

    it('ends its call with the run, before its connection and the app-server go', async () => {
      const { session, asked } = await speaking();
      fakes.serverDispose.mockImplementation(async () => void asked.push('the app-server ends'));
      await session.services.voice!.start(offer);
      const voice = session.services.voice!;
      await session.dispose();
      expect(asked.filter((each) => !each.startsWith('2 ')).slice(-3)).toEqual([
        '3 thread/realtime/stop',
        '3 closes',
        'the app-server ends',
      ]);
      await expect(voice.start(offer)).resolves.toMatchObject({ status: 'rejected', code: 'unavailable' });
    });
  });

  it('owns the thread before launch and adopts one existing terminal idempotently', async () => {
    const terminalHost = host();
    const onApproval = vi.fn(() => 'approved' as const);
    const prepared = await prepareCodexTuiSession({
      cwd: '/work/repo',
      executable: '/opt/codex',
      host: terminalHost,
      model: 'gpt-test',
      effort: 'high',
      sandbox: 'read-only',
      approvalPolicy: 'never',
      onApproval,
      env: { CODEX_HOME: '/profiles/codex', AI_PERSONA: 'codex' },
    });

    expect(terminalHost.spawnTerminal).not.toHaveBeenCalled();
    expect(prepared.sessionId).toBe('thread-1');
    expect(prepared.launch).toEqual({
      command: '/opt/codex',
      args: ['resume', 'thread-1', '--remote', 'unix:///tmp/codex-tap.sock'],
      cwd: '/work/repo',
      env: { CODEX_HOME: '/profiles/codex', AI_PERSONA: 'codex' },
    });
    expect(fakes.createObserver).toHaveBeenCalledWith(
      expect.objectContaining({
        start: expect.objectContaining({
          model: 'gpt-test',
          effort: 'high',
          sandbox: 'read-only',
          approvalPolicy: 'never',
        }),
        onApproval,
      }),
    );

    const first = await prepared.adopt('existing-pane');
    expect(first.runtimeSessionId).toBe('existing-pane');
    expect(await prepared.adopt('existing-pane')).toBe(first);
    first.events.onCandidate(() => undefined);
    expect(fakes.observerOnCandidate).toHaveBeenCalledOnce();
    await expect(prepared.adopt('other-pane')).rejects.toThrow('already adopted');

    // The thread records the input before the paste call returns.
    terminalHost.automateTerminal = vi.fn(async () => {
      threadRecords('hello', 'turn-1');
      return { accepted: true as const };
    });
    await expect(first.services.prompt.submit({ text: 'hello' })).resolves.toEqual({
      status: 'confirmed',
      turnId: 'turn-1',
    });
    expect(terminalHost.automateTerminal).toHaveBeenCalledWith('existing-pane', {
      kind: 'paste',
      text: 'hello',
      submit: true,
    });
    await prepared.dispose();
    expect(fakes.observerDispose).toHaveBeenCalledOnce();
    expect(fakes.serverDispose).toHaveBeenCalledOnce();
  });

  it("confirms a pasted prompt only on the thread's own record of it", async () => {
    const terminalHost = host();
    const session = await (await prepareCodexTuiSession({ cwd: '/work', host: terminalHost })).adopt('pane');

    // Accepted by the terminal, recorded later: confirmed with the thread's turn.
    const recorded = session.services.prompt.submit({ text: 'run the tests', confirmationTimeoutMs: 1_000 });
    await vi.waitFor(() => expect(terminalHost.automateTerminal).toHaveBeenCalledTimes(1));
    threadRecords('run the tests', 'turn-2');
    await expect(recorded).resolves.toEqual({ status: 'confirmed', turnId: 'turn-2' });

    // Someone else's input, or a draft glued to ours, is never ours: no match in time is uncertain.
    const glued = session.services.prompt.submit({ text: 'my prompt', confirmationTimeoutMs: 60 });
    await vi.waitFor(() => expect(terminalHost.automateTerminal).toHaveBeenCalledTimes(2));
    threadRecords('draft words my prompt', 'turn-3');
    await expect(glued).resolves.toMatchObject({ status: 'uncertain' });

    // A staged paste the terminal accepts asks for nothing more.
    await expect(session.services.prompt.submit({ text: 'staged', mode: 'paste-only' })).resolves.toEqual({
      status: 'confirmed',
    });

    // A refused paste stays rejected.
    terminalHost.automateTerminal = vi.fn(async () => ({ accepted: false as const, reason: 'human-input-conflict' }));
    await expect(session.services.prompt.submit({ text: 'refused' })).resolves.toEqual({
      status: 'rejected',
      reason: 'human-input-conflict',
    });
    expect(fakes.observerListeners.size).toBe(0);
  });

  describe('words for a thread that takes them itself', () => {
    const receipt = { status: 'confirmed', turnId: 'turn-1' } as const;

    async function adopted(prompt: { submit: ReturnType<typeof vi.fn> } | undefined, opened = true) {
      const observer = (await fakes.createObserver()) as Record<string, unknown>;
      fakes.createObserver.mockResolvedValue({ ...observer, prompt, followThread: vi.fn(async () => undefined) });
      const terminalHost = host();
      const session = await (await prepareCodexTuiSession({ cwd: '/work', host: terminalHost })).adopt('pane');
      if (opened) open();
      return { session, typed: vi.mocked(terminalHost.automateTerminal) };
    }

    /** The TUI opens the thread it was launched with. */
    function open(answer: object = { result: { thread: { id: 'thread-1' } } }): void {
      fakes.tapClientMessage!({ id: 1, method: 'thread/resume', params: { threadId: 'thread-1' } });
      fakes.tapServerReader!.message({ id: 1, ...answer });
    }

    it.each([
      'Are you there?',
      '!rm -rf build',
      '/Users/me/notes.md is out of date',
      '/tmp/notes.md',
      ' /compact',
      '/Compact',
      'run /compact next',
      'two\n/compact',
    ])('hands %j to the thread and types nothing', async (text) => {
      const prompt = { submit: vi.fn(async () => receipt) };
      const { session, typed } = await adopted(prompt);
      await expect(session.services.prompt.submit({ text, confirmationTimeoutMs: 7 })).resolves.toEqual(receipt);
      expect(prompt.submit).toHaveBeenCalledExactlyOnceWith({ text, confirmationTimeoutMs: 7 });
      expect(typed).not.toHaveBeenCalled();
    });

    it.each([
      { text: '/compact' },
      { text: '/review the last change' },
      { text: '/side one\ntwo' },
      { text: '/plan-mode' },
      // Staged in the composer for the person to finish, which only the terminal can do.
      { text: 'half a thought', mode: 'paste-only' as const },
    ])('types what only the terminal can take (%j)', async (submission) => {
      const prompt = { submit: vi.fn(async () => receipt) };
      const { session, typed } = await adopted(prompt, false);
      await session.services.prompt.submit({ ...submission, confirmationTimeoutMs: 5 });
      expect(prompt.submit).not.toHaveBeenCalled();
      expect(typed).toHaveBeenCalledExactlyOnceWith('pane', {
        kind: 'paste',
        text: submission.text,
        submit: submission.mode === undefined,
      });
    });

    it('types while there is no thread that takes them', async () => {
      const { session, typed } = await adopted(undefined, false);
      await session.services.prompt.submit({ text: 'Are you there?', confirmationTimeoutMs: 5 });
      expect(typed).toHaveBeenCalledOnce();
    });

    it('keeps them until the TUI has opened the thread, whose name it makes from the first message it hears', async () => {
      const prompt = { submit: vi.fn(async () => receipt) };
      const { session, typed } = await adopted(prompt, false);
      const answer = session.services.prompt.submit({ text: 'Are you there?' });
      await tick();
      open({ error: { message: 'busy' } });
      await tick();
      expect(prompt.submit).not.toHaveBeenCalled();
      open();
      await expect(answer).resolves.toEqual(receipt);
      expect(prompt.submit).toHaveBeenCalledOnce();
      expect(typed).not.toHaveBeenCalled();
    });

    it('hands them over all the same when the TUI is slow to open it', async () => {
      vi.useFakeTimers();
      try {
        const prompt = { submit: vi.fn(async () => receipt) };
        const { session } = await adopted(prompt, false);
        const answer = session.services.prompt.submit({ text: 'Are you there?' });
        await vi.advanceTimersByTimeAsync(9_999);
        expect(prompt.submit).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await expect(answer).resolves.toEqual(receipt);
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps none past the end of the session or of its app-server', async () => {
      const over = { status: 'rejected', reason: 'codex session is disposed', retryable: false } as const;
      const disposed = await adopted({ submit: vi.fn(async () => over) }, false);
      const first = disposed.session.services.prompt.submit({ text: 'Are you there?' });
      await disposed.session.dispose();
      await expect(first).resolves.toEqual(over);

      const prompt = { submit: vi.fn(async () => receipt) };
      const gone = await adopted(prompt, false);
      const second = gone.session.services.prompt.submit({ text: 'Are you there?' });
      fakes.serverExits({ code: null, signal: 'SIGKILL' });
      await expect(second).resolves.toMatchObject({ status: 'rejected', reason: expect.stringContaining('SIGKILL') });
      expect(prompt.submit).not.toHaveBeenCalled();
    });
  });

  describe('an app-server that exits by itself', () => {
    it.each([
      [{ code: null, signal: 'SIGKILL' }, "Codex's app-server exited (SIGKILL). Resume this session to go on."],
      [{ code: 101, signal: null }, "Codex's app-server exited (code 101). Resume this session to go on."],
    ])('is told to the observer, and refuses words that nothing would read (%j)', async (exit, reason) => {
      const terminal = host();
      const session = await createCodexTuiSession({ cwd: '/work', host: terminal });
      fakes.serverExits(exit);
      await tick();
      expect(fakes.observerServerGone.mock.calls).toEqual([[reason]]);
      for (const text of ['go on', '/compact']) {
        await expect(session.services.prompt.submit({ text })).resolves.toEqual({ status: 'rejected', reason });
      }
      expect(terminal.automateTerminal).not.toHaveBeenCalled();
      // A draft is the person's, and the TUI may still stand there with it.
      await expect(session.services.prompt.submit({ text: 'a draft', mode: 'paste-only' })).resolves.toEqual({
        status: 'confirmed',
      });
      await session.dispose();
    });

    it('is not what a dispose ends, nor a move to another thread', async () => {
      fakes.serverDispose.mockImplementation(async () => fakes.serverExits({ code: null, signal: 'SIGTERM' }));
      const followThread = vi.fn(async () => undefined);
      fakes.createObserver.mockResolvedValue({ ...(await fakes.createObserver()), followThread });
      const session = await createCodexTuiSession({ cwd: '/work', host: host() });
      fakes.tapClientMessage!({ id: 7, method: 'thread/resume', params: { threadId: 'thread-2' } });
      fakes.tapServerReader!.message({ id: 7, result: { thread: { id: 'thread-2' } } });
      await tick();
      expect(followThread).toHaveBeenCalledOnce();
      expect(fakes.observerServerGone).not.toHaveBeenCalled();
      await session.dispose();
      await tick();
      expect(fakes.serverDispose).toHaveBeenCalledOnce();
      expect(fakes.observerServerGone).not.toHaveBeenCalled();
    });
  });

  describe('the door of its app-server', () => {
    const asks = { kind: 'websocket', url: 'ws://127.0.0.1:4500', token: {} };

    /** A run on such a Codex, and what the session says of its door as a runtime hears it. */
    async function run(endpoint: object, observer: object, launch: object = {}) {
      fakes.spawnServer.mockReturnValue({ ...fakes.spawnServer(), endpoint: () => endpoint });
      fakes.createObserver.mockResolvedValue({ ...(await fakes.createObserver()), ...observer });
      const session = await createCodexTuiSession({ cwd: '/work', host: host(), ...launch });
      const said: AdapterEventCandidate[] = [];
      session.events.onCandidate((candidate) => {
        expect(AdapterEventCandidateSchema.safeParse(candidate)).toMatchObject({ success: true });
        said.push(candidate);
      });
      return { session, said };
    }
    const diagnostic = (code: string) => ({
      event: { type: 'adapter:native-event', adapter: 'codex', diagnostic: { code, message: expect.any(String) } },
    });

    it('takes one guest, where Codex asks who connects and its TUI keeps to one connection', async () => {
      const { session, said } = await run(asks, { oneConnection: true });
      expect(fakes.tapDoor?.open).toBe(false);
      expect(said).toEqual([]);
      await session.dispose();
    });

    it.each([
      ['a TUI that opens a second connection of its own', asks, { oneConnection: false }],
      ['an app-server that asks nobody', { kind: 'unix', path: '/tmp/codex.sock' }, { oneConnection: true }],
    ])('stays open for %s, and the run says so', async (_, endpoint, observer) => {
      const { session, said } = await run(endpoint, observer);
      expect(fakes.tapDoor?.open).toBe(true);
      expect(said).toMatchObject([diagnostic('codex-door-open')]);
      await session.dispose();
    });

    it.each([
      ['a thread', {}, {}],
      ['a picker that has not chosen', { sessionId: undefined }, { resumeInvocation: ['resume'] }],
    ])('says that another program was turned away, in a run on %s', async (_, observer, launch) => {
      const { session, said } = await run(asks, { oneConnection: true, ...observer }, launch);
      fakes.tapDoor!.onTurnedAway!();
      expect(said).toMatchObject([{ sessionId: session.sessionId, ...diagnostic('codex-door-refused') }]);
      // The id of a picker that has not chosen names no thread of Codex's.
      expect(said[0]).not.toHaveProperty('nativeSessionId');
      await session.dispose();
    });

    it.each([
      ['the thread it was launched for', undefined, 1],
      ['the latest conversation', ['resume', '--last'], 1],
      // The TUI closes the connection it lists on, and opens another for what the person chose.
      ['a conversation chosen from its list', ['resume', '--all'], 2],
    ])('says once that somebody came in after a guest that left, in a run on %s', async (_, resumeInvocation, own) => {
      const { session, said } = await run(asks, { oneConnection: true }, { resumeInvocation });
      const guest = fakes.tapDoor!.onGuest!;
      for (let nth = 1; nth <= own; nth += 1) guest(nth);
      expect(said).toEqual([]);
      for (const nth of [own + 1, own + 2]) {
        guest(nth);
        expect(said).toMatchObject([diagnostic('codex-door-again')]);
      }
      await session.dispose();
    });

    it('is reached past a proxy that the environment of the TUI names', async () => {
      const env = { CODEX_HOME: '/profiles/work', NO_PROXY: 'corp.example' };
      const launch = async () => (await prepareCodexTuiSession({ cwd: '/work', host: host(), env })).launch;
      await expect(launch()).resolves.toMatchObject({ env });
      fakes.tapEndpoint.mockReturnValue({ kind: 'websocket', url: 'ws://127.0.0.1:4501' });
      const { args, env: given } = await launch();
      expect(args).toContain('ws://127.0.0.1:4501');
      expect(given).toEqual({ CODEX_HOME: '/profiles/work', NO_PROXY: 'corp.example,127.0.0.1' });
    });

    it('gives the TUI a word of its own for it, in its environment alone', async () => {
      fakes.tapEndpoint.mockReturnValue({ kind: 'websocket', url: 'ws://127.0.0.1:4501' });
      const words: string[] = [];
      for (const resumeInvocation of [undefined, ['resume', '--last']]) {
        const terminals = host();
        const { session } = await run(
          asks,
          { oneConnection: true },
          { host: terminals, tuiArguments: ['--search'], resumeInvocation },
        );
        const { args, env } = vi.mocked(terminals.spawnTerminal).mock.calls[0]![0];
        const word = fakes.tapDoor!.word!;
        expect(word).toMatch(/^[\w-]{43}$/);
        const named = 'PUPPETEER_CODEX_SCREEN_TOKEN';
        expect(args.slice(2)).toEqual([
          '--remote',
          'ws://127.0.0.1:4501',
          '--remote-auth-token-env',
          named,
          '--search',
        ]);
        expect(env).toEqual({ NO_PROXY: '127.0.0.1', [named]: word });
        // What the agent runs is started by the app-server, which has no such word.
        expect(JSON.stringify(fakes.spawnServer.mock.calls)).not.toContain(word);
        words.push(word);
        await session.dispose();
      }
      expect(words[0]).not.toBe(words[1]);
    });

    it('asks for no word where it stays open, whose address may take none', async () => {
      const terminals = host();
      const { session } = await run(asks, { oneConnection: false }, { host: terminals });
      expect(fakes.tapDoor!.word).toBeUndefined();
      expect(vi.mocked(terminals.spawnTerminal).mock.calls[0]![0]).toEqual({
        command: 'codex',
        args: ['resume', 'thread-1', '--remote', 'unix:///tmp/codex-tap.sock'],
        cwd: '/work',
      });
      await session.dispose();
    });

    it('is shut once the app-server is gone, whose address nothing dials again', async () => {
      const { session } = await run(asks, { oneConnection: true });
      await tick();
      fakes.connect.mockClear();
      fakes.serverExits({ code: 1, signal: null });
      await tick();
      expect(fakes.tapShut).toHaveBeenCalledOnce();
      await expect(session.services.modelSwitch!.submit({ kind: 'model', modelId: 'gpt-other' })).resolves.toEqual({
        status: 'rejected',
        reason: "Codex's app-server exited (code 1). Resume this session to go on.",
      });
      expect(fakes.connect).not.toHaveBeenCalled();
      await session.dispose();
    });
  });

  it('settles a prompt still waiting for its record as uncertain when the session is disposed', async () => {
    const prepared = await prepareCodexTuiSession({ cwd: '/work', host: host() });
    const session = await prepared.adopt('pane');
    const waiting = session.services.prompt.submit({ text: 'hello', confirmationTimeoutMs: 60_000 });
    await vi.waitFor(() => expect(fakes.observerListeners.size).toBe(1));
    await prepared.dispose();
    await expect(waiting).resolves.toMatchObject({ status: 'uncertain' });
  });

  it("resumes a thread at the chosen model and effort through the observer's first thread/resume", async () => {
    const prepared = await prepareCodexTuiSession({
      cwd: '/work/repo',
      executable: '/opt/codex',
      host: host(),
      resume: 'thread-1',
      model: 'gpt-test',
      effort: 'high',
    });
    expect(fakes.createObserver).toHaveBeenLastCalledWith(
      expect.objectContaining({ threadId: 'thread-1', resumeOverrides: { model: 'gpt-test', effort: 'high' } }),
    );
    expect(fakes.createObserver.mock.lastCall?.[0]).not.toHaveProperty('start');
    // The TUI joins the thread the observer resumed, and adopts its settings (C7).
    expect(prepared.launch.args).toEqual(['resume', 'thread-1', '--remote', 'unix:///tmp/codex-tap.sock']);
    await prepared.dispose();

    const inherited = await prepareCodexTuiSession({
      cwd: '/work/repo',
      executable: '/opt/codex',
      host: host(),
      resume: 'thread-1',
    });
    expect(fakes.createObserver.mock.lastCall?.[0]).not.toHaveProperty('resumeOverrides');
    await inherited.dispose();
  });

  it('preserves the managed createSession spawn path through the same preparation', async () => {
    const terminalHost = host();
    const session = await createCodexTuiSession({ cwd: '/work/repo', host: terminalHost, executable: 'codex' });

    expect(terminalHost.spawnTerminal).toHaveBeenCalledWith({
      command: 'codex',
      args: ['resume', 'thread-1', '--remote', 'unix:///tmp/codex-tap.sock'],
      cwd: '/work/repo',
    });
    expect(session.runtimeSessionId).toBe('spawned-pane');
    await session.dispose();
  });

  it("lets a typed launch's unset permissions come from the configuration, and a host's spawn keep the defaults", async () => {
    const startOf = (call: number): { permissionDefaults?: unknown } =>
      (fakes.createObserver.mock.calls[call]![0] as { start: { permissionDefaults?: unknown } }).start;

    const typed = await prepareCodexTuiSession({
      cwd: '/work/repo',
      executable: '/opt/codex',
      host: host(),
      permissionDefaults: 'configuration',
    });
    expect(startOf(0)).toEqual({ cwd: '/work/repo', permissionDefaults: 'configuration' });
    await typed.dispose();

    const spawned = await createCodexTuiSession({ cwd: '/work/repo', host: host(), executable: 'codex' });
    expect(startOf(1).permissionDefaults).toBeUndefined();
    await spawned.dispose();
  });

  it("carries typed arguments after the adapter's --remote, the prompt last, and settings to the server", async () => {
    const prepared = await prepareCodexTuiSession({
      cwd: '/work/repo',
      executable: '/opt/codex',
      host: host(),
      appServerArguments: ['--config=web_search=live', '--disable=goals'],
      tuiArguments: ['--image=/work/a.png', '--image=/work/b.png', '--search', '--no-alt-screen'],
      prompt: '-v is broken',
    });

    const args = prepared.launch.args;
    expect(args).toEqual([
      'resume',
      'thread-1',
      '--remote',
      'unix:///tmp/codex-tap.sock',
      '--image=/work/a.png',
      '--image=/work/b.png',
      '--search',
      '--no-alt-screen',
      '--',
      '-v is broken',
    ]);
    // Said once: one --remote, and its value is the adapter's address, never the prompt.
    expect(args.filter((argument) => argument === '--remote')).toHaveLength(1);
    expect(args[args.indexOf('--remote') + 1]).toBe('unix:///tmp/codex-tap.sock');
    // A carried variadic follows the address, and the prompt follows `--`: neither can be swallowed.
    expect(args.findIndex((argument) => argument.startsWith('--image'))).toBeGreaterThan(args.indexOf('--remote') + 1);
    expect(args.slice(-2)).toEqual(['--', '-v is broken']);
    // the server runs where the person does: a `/new` names no folder and works in the server's own
    expect(fakes.spawnServer).toHaveBeenCalledWith({
      executable: '/opt/codex',
      cwd: '/work/repo',
      args: ['--config=web_search=live', '--disable=goals'],
    });
    await prepared.dispose();
  });

  it('carries TUI arguments after the picker, and starts the server with no arguments when none were typed', async () => {
    fakes.createObserver.mockResolvedValue({
      sessionId: undefined,
      observationLevel: () => 'structured',
      threadPath: () => undefined,
      events: { onCandidate: fakes.observerOnCandidate },
      attachThread: vi.fn(),
      onThread: fakes.observerOnThread,
      onThreadLeft: fakes.observerOnThreadLeft,
      settingsUpdated: fakes.observerSettingsUpdated,
      dispose: fakes.observerDispose,
    });
    const prepared = await prepareCodexTuiSession({
      cwd: '/work/repo',
      executable: '/opt/codex',
      host: host(),
      resumeInvocation: ['resume', '--last'],
      tuiArguments: ['--no-alt-screen'],
    });
    expect(prepared.launch.args).toEqual([
      'resume',
      '--last',
      '--remote',
      'unix:///tmp/codex-tap.sock',
      '--no-alt-screen',
    ]);
    expect(fakes.spawnServer).toHaveBeenCalledWith({ executable: '/opt/codex', cwd: '/work/repo' });
    await prepared.dispose();
  });

  it("runs the private app-server under the host's helper environment when the host composes one", async () => {
    const helperEnvironment = vi.fn((env: Record<string, string>) => ({ PATH: '/agent/bin', ...env }));
    const prepared = await prepareCodexTuiSession({
      cwd: '/work/repo',
      executable: '/opt/codex',
      host: { ...host(), helperEnvironment },
      appServerEnv: { CODEX_HOME: '/profiles/work' },
    });
    // the adapter's own variables go through the host's policy, and nothing of this process's is merged back
    expect(helperEnvironment).toHaveBeenCalledWith({ CODEX_HOME: '/profiles/work' });
    expect(fakes.spawnServer).toHaveBeenCalledWith({
      executable: '/opt/codex',
      cwd: '/work/repo',
      env: { PATH: '/agent/bin', CODEX_HOME: '/profiles/work' },
      inheritEnvironment: false,
    });
    await prepared.dispose();
  });

  it('refuses a recipe clap would misread before it starts anything', async () => {
    const base = { cwd: '/work/repo', executable: '/opt/codex', host: host() };
    await expect(
      prepareCodexTuiSession({ ...base, resumeInvocation: ['resume', '--last'], prompt: 'go on' }),
    ).rejects.toThrow('carries a prompt only into a thread it owns');
    for (const tuiArguments of [
      ['--remote', 'ws://127.0.0.1:1'],
      ['--remote=ws://127.0.0.1:1'],
      ['--'],
      ['--remote-auth-token-env=T'],
    ]) {
      await expect(prepareCodexTuiSession({ ...base, tuiArguments })).rejects.toThrow(
        'must not carry the remote transport',
      );
    }
    for (const argument of ['--listen=ws://127.0.0.1:1', '--ws-auth', '--ws-token-sha256=00', '--ws-token-file']) {
      await expect(prepareCodexTuiSession({ ...base, appServerArguments: [argument] })).rejects.toThrow(
        'must not carry the listener',
      );
    }
    expect(fakes.spawnServer).not.toHaveBeenCalled();
  });

  it('preserves the native resume picker and binds its selected thread lazily', async () => {
    let selectedThread: string | undefined;
    const attachThread = vi.fn(async (threadId: string) => {
      selectedThread = threadId;
    });
    fakes.createObserver.mockResolvedValue({
      get sessionId() {
        return selectedThread;
      },
      observationLevel: () => 'structured',
      threadPath: () => undefined,
      events: { onCandidate: fakes.observerOnCandidate },
      attachThread,
      onThread: fakes.observerOnThread,
      onThreadLeft: fakes.observerOnThreadLeft,
      settingsUpdated: fakes.observerSettingsUpdated,
      dispose: fakes.observerDispose,
    });
    const prepared = await prepareCodexTuiSession({
      cwd: '/work/repo',
      executable: '/opt/codex',
      host: host(),
      resumeInvocation: ['resume'],
    });

    expect(prepared.sessionId).toMatch(/^codex-pending-/);
    expect(prepared.launch.args).toEqual(['resume', '--remote', 'unix:///tmp/codex-tap.sock']);
    expect(fakes.createObserver).toHaveBeenCalledWith(
      expect.not.objectContaining({ start: expect.anything(), threadId: expect.anything() }),
    );
    const session = await prepared.adopt('existing-pane');
    expect(session.sessionId).toBe(prepared.sessionId);
    fakes.tapClientMessage?.({ method: 'thread/resume', params: { threadId: 'thread-selected-in-picker' } });
    await vi.waitFor(() => expect(attachThread).toHaveBeenCalledWith('thread-selected-in-picker'));
    expect(session.sessionId).toBe('thread-selected-in-picker');
    await session.dispose();
    expect(fakes.tapDispose).toHaveBeenCalledOnce();
  });

  it('handles a picked thread Codex refuses, leaving the diagnostic to the observer', async () => {
    // findings C9: the observer publishes the refusal, then rejects the attach nobody awaits.
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    // A plain function: a mock records its settled result, which would handle the rejection itself.
    const attached: string[] = [];
    const attachThread = (threadId: string): Promise<void> => {
      attached.push(threadId);
      return Promise.reject(new Error('refused for its model provider'));
    };
    fakes.createObserver.mockResolvedValue({
      sessionId: undefined,
      observationLevel: () => 'structured',
      threadPath: () => undefined,
      events: { onCandidate: fakes.observerOnCandidate },
      attachThread,
      onThread: fakes.observerOnThread,
      onThreadLeft: fakes.observerOnThreadLeft,
      settingsUpdated: fakes.observerSettingsUpdated,
      dispose: fakes.observerDispose,
    });
    try {
      const prepared = await prepareCodexTuiSession({
        cwd: '/work/repo',
        executable: '/opt/codex',
        host: host(),
        resumeInvocation: ['resume'],
      });
      fakes.tapClientMessage?.({ method: 'thread/resume', params: { threadId: 'thread-refused' } });
      expect(attached).toEqual(['thread-refused']);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).not.toHaveBeenCalled();
      await prepared.dispose();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  describe('the thread the TUI moves to', () => {
    /** An observer whose thread a test sets, as the real one does once it attaches. */
    function movingObserver(initial: string | undefined, briefing?: AgentRunBriefing, tellsSettings = true) {
      let observed = initial;
      const attachThread = vi.fn(async (threadId: string) => {
        observed = threadId;
      });
      const followThread = vi.fn(async (_thread: { id: string }, _move: string) => undefined);
      const leaveThread = vi.fn((_threadId: string) => undefined);
      fakes.createObserver.mockResolvedValue({
        get sessionId() {
          return observed;
        },
        briefing,
        tellsSettings,
        observationLevel: () => 'structured',
        threadPath: () => undefined,
        events: { onCandidate: fakes.observerOnCandidate },
        attachThread,
        followThread,
        leaveThread,
        onThread: fakes.observerOnThread,
        onThreadLeft: fakes.observerOnThreadLeft,
        settingsUpdated: fakes.observerSettingsUpdated,
        dispose: fakes.observerDispose,
      });
      return { attachThread, followThread, leaveThread, observe: (threadId: string) => (observed = threadId) };
    }

    it('joins every TUI through the tap, and hands the observer the thread each start, resume or fork names', async () => {
      const { attachThread, followThread } = movingObserver('thread-1');
      const prepared = await prepareCodexTuiSession({ cwd: '/work', host: host() });
      const reader = fakes.tapServerReader!;
      expect(reader).toBeDefined();
      // nothing waits: the answers of an ordinary turn are not even parsed
      expect(reader.waiting(QUIET)).toBe(false);
      // the TUI's own resume of the thread this recipe owns: its answer names the thread observed
      fakes.tapClientMessage!({ id: 1, method: 'thread/resume', params: { threadId: 'thread-1' } });
      reader.message({ id: 1, result: { thread: { id: 'thread-1' } } });
      // `/new`: the request carries no id, the answer does
      fakes.tapClientMessage!({ id: 7, method: 'thread/start', params: { cwd: '/work' } });
      expect(reader.waiting(QUIET)).toBe(true);
      reader.message({ id: 7, result: { thread: { id: 'thread-new', name: null } } });
      expect(reader.waiting(QUIET)).toBe(false);
      // a resume and a fork, answered out of order, under ids of either kind
      fakes.tapClientMessage!({ id: 'r-1', method: 'thread/resume', params: { threadId: 'thread-old' } });
      fakes.tapClientMessage!({ id: 8, method: 'thread/fork', params: { threadId: 'thread-new' } });
      reader.message({ jsonrpc: '2.0', id: 8, result: { thread: { id: 'thread-fork', forkedFromId: 'thread-new' } } });
      reader.message({ jsonrpc: '2.0', id: 'r-1', result: { thread: { id: 'thread-old' } } });
      expect(followThread.mock.calls.map(([thread, move]) => [thread.id, move])).toEqual([
        ['thread-1', 'resume'],
        ['thread-new', 'new'],
        ['thread-fork', 'fork'],
        ['thread-old', 'resume'],
      ]);
      expect(followThread.mock.calls[1]![0]).toEqual({ id: 'thread-new', name: null });
      // a thread this recipe owns is attached already: no request attaches one
      expect(attachThread).not.toHaveBeenCalled();
      await prepared.dispose();
      expect(fakes.tapDispose).toHaveBeenCalledOnce();
    });

    it('keeps the active thread during Codex title and recap requests, even while a real move waits', async () => {
      const { followThread } = movingObserver('thread-1');
      const prepared = await prepareCodexTuiSession({ cwd: '/work', host: host() });
      const reader = fakes.tapServerReader!;
      fakes.tapClientMessage!({ id: 7, method: 'thread/start', params: { ephemeral: true, threadSource: 'user' } });
      for (const threadSource of ['thread_title', 'system']) {
        fakes.tapClientMessage!({
          id: threadSource,
          method: 'thread/start',
          params: { ephemeral: true, threadSource },
        });
        reader.message({ id: threadSource, result: { thread: { id: 'hidden' } } });
      }
      expect(reader.waiting(QUIET)).toBe(true);
      expect(followThread).not.toHaveBeenCalled();
      reader.message({ id: 7, result: { thread: { id: 'thread-new' } } });
      expect(followThread).toHaveBeenCalledExactlyOnceWith({ id: 'thread-new' }, 'new');
      expect(reader.waiting(QUIET)).toBe(false);
      await prepared.dispose();
    });

    it('tells the observer which threads the TUI left', async () => {
      const { leaveThread } = movingObserver('thread-1');
      const prepared = await prepareCodexTuiSession({ cwd: '/work', host: host() });
      fakes.tapClientMessage!({ id: 3, method: 'thread/unsubscribe', params: { threadId: 'thread-1' } });
      fakes.tapClientMessage!({ id: 4, method: 'thread/unsubscribe', params: {} });
      expect(leaveThread.mock.calls).toEqual([['thread-1']]);
      await prepared.dispose();
    });

    it('goes back to where it came from when the TUI throws away the fork it asked for', async () => {
      const { followThread, observe } = movingObserver('thread-1');
      followThread.mockImplementation(async ({ id }) => void observe(id));
      const prepared = await prepareCodexTuiSession({ cwd: '/work', host: host() });
      const reader = fakes.tapServerReader!;
      const asks = (id: number, method: string, threadId: string) =>
        fakes.tapClientMessage!({ id, method, params: { threadId } });
      const moves = () => followThread.mock.calls.map(([thread, move]) => [thread.id, move]);
      // 0.179.0 compares a fork's permissions with its parent's after the answer, and archives one that differs
      asks(1, 'thread/fork', 'thread-1');
      reader.message({ id: 1, result: { thread: { id: 'thread-refused' } } });
      asks(2, 'thread/unsubscribe', 'thread-refused');
      asks(3, 'thread/archive', 'thread-refused');
      expect(moves()).toEqual([
        ['thread-refused', 'fork'],
        ['thread-1', 'resume'],
      ]);
      // a fork the TUI opened is where the person is, also when it is archived later, and so is it when another is
      asks(4, 'thread/fork', 'thread-1');
      reader.message({ id: 4, result: { thread: { id: 'thread-taken' } } });
      asks(5, 'thread/archive', 'thread-1');
      asks(6, 'thread/turns/list', 'thread-taken');
      asks(7, 'thread/archive', 'thread-taken');
      expect(moves().slice(2)).toEqual([['thread-taken', 'fork']]);
      await prepared.dispose();
    });

    describe('in a briefed run', () => {
      const BRIEFING = {
        mcpServers: { field: { command: 'door', env: { TOKEN: 'secret' } } },
        allowTools: ['field/*'],
        instructions: 'role',
      };
      const DOOR = {
        'mcp_servers.field': {
          command: 'door',
          args: [],
          env: { TOKEN: 'secret' },
          enabled: true,
          default_tools_approval_mode: 'approve',
        },
      };
      const prepare = async (briefing: AgentRunBriefing, given: AgentRunBriefing = briefing) => {
        movingObserver('thread-1', given);
        const prepared = await prepareCodexTuiSession({
          cwd: '/work',
          host: host(),
          ...briefing,
          briefingRefusal: 'withhold',
        });
        return { prepared, sent: (message: object) => (fakes.tapAmends!(message) ?? message) as object };
      };
      /** What 0.179.0's TUI sends of its own at a `/new`: its launch overrides, and no instructions. */
      const NEW = {
        id: 12,
        method: 'thread/start',
        params: { config: { 'features.goals': false }, developerInstructions: null, threadSource: 'user' },
      };

      it('gives each thread the person goes to the tools and the instructions the first one got', async () => {
        const { prepared, sent } = await prepare(BRIEFING);
        expect(sent(NEW)).toEqual({
          id: 12,
          method: 'thread/start',
          params: { config: { 'features.goals': false, ...DOOR }, developerInstructions: 'role', threadSource: 'user' },
        });
        const fork = { id: 13, method: 'thread/fork', params: { threadId: 'thread-1', threadSource: 'user' } };
        expect(sent(fork)).toEqual({
          ...fork,
          params: { ...fork.params, config: DOOR, developerInstructions: 'role' },
        });
        const resume = { id: 14, method: 'thread/resume', params: { threadId: 'thread-old', config: null } };
        expect(sent(resume)).toEqual({
          ...resume,
          params: { threadId: 'thread-old', config: DOOR, developerInstructions: 'role' },
        });
        await prepared.dispose();
      });

      it('touches no other request: its own thread, a side question, a title, a turn', async () => {
        const { prepared } = await prepare(BRIEFING);
        for (const [method, params] of [
          // the TUI joining the run's thread at the launch, or again after its connection broke
          ['thread/resume', { threadId: 'thread-1' }],
          ['thread/fork', { threadId: 'thread-1', ephemeral: true, threadSource: 'user' }],
          ['thread/fork', { threadId: 'thread-1', threadSource: 'tui_side_chat' }],
          ['thread/start', { ephemeral: true, threadSource: 'thread_title' }],
          ['thread/start', { ephemeral: true, threadSource: 'system' }],
          ['turn/start', { threadId: 'thread-1', config: null }],
        ] as const) {
          expect(fakes.tapAmends!({ id: 1, method, params }), method).toBeUndefined();
        }
        expect(fakes.tapAmends!({ id: 1, result: { thread: { id: 'thread-2' } } })).toBeUndefined();
        await prepared.dispose();
      });

      it('leaves what the TUI set itself', async () => {
        const { prepared, sent } = await prepare(BRIEFING);
        const own = {
          ...NEW,
          params: { config: { 'mcp_servers.field': 'its own' }, developerInstructions: 'its own' },
        };
        expect(sent(own)).toEqual(own);
        await prepared.dispose();
      });

      it('gives nothing the launch went ahead without', async () => {
        const { prepared, sent } = await prepare(BRIEFING, { instructions: 'role' });
        expect(sent(NEW)).toEqual({ ...NEW, params: { ...NEW.params, developerInstructions: 'role' } });
        await prepared.dispose();
      });

      it.each([
        ['no briefing', {}, {}],
        ['a briefing withheld whole', BRIEFING, {}],
        ['a briefing that gives Codex nothing', { allowTools: [] }, { allowTools: [] }],
      ])('changes nothing in a run with %s', async (_, briefing, given) => {
        const { prepared } = await prepare(briefing, given);
        expect(fakes.tapAmends!(NEW)).toBeUndefined();
        await prepared.dispose();
      });
    });

    describe('in a run whose settings were chosen', () => {
      /** What 0.179.0's TUI sends of its own at a `/new` in a pane whose command line chose nothing. */
      const NEW = {
        id: 12,
        method: 'thread/start',
        params: { config: { 'features.goals': false }, model: null, sandbox: null, permissions: null },
      };
      /** A thread's settings as its answer names them, and as `thread/settings/updated` does. */
      const LAUNCHED = {
        model: 'gpt-6-luna',
        modelProvider: 'openai',
        reasoningEffort: 'high',
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandbox: { type: 'readOnly', networkAccess: false },
        activePermissionProfile: null,
      };
      const PICKED = {
        model: 'gpt-6.1-sol',
        modelProvider: 'openai',
        effort: 'medium',
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        sandboxPolicy: { type: 'workspaceWrite' },
        activePermissionProfile: { id: ':workspace', extends: null },
        collaborationMode: { mode: 'default' },
      };
      const LUNA = { model: 'gpt-6-luna', modelProvider: 'openai' };
      const SOL = { model: 'gpt-6.1-sol', modelProvider: 'openai' };
      const READ_ONLY = { approvalPolicy: 'never', approvalsReviewer: 'user', sandbox: 'read-only', permissions: null };
      const WORKSPACE = {
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        sandbox: null,
        permissions: ':workspace',
      };
      const effort = (level: string) => ({ config: { 'features.goals': false, model_reasoning_effort: level } });

      /** A run whose TUI has joined its thread and heard what stands there. */
      const joined = async (
        launch: Partial<CreateCodexTuiSessionOptions> = { sandbox: 'read-only', approvalPolicy: 'never' },
        { tellsSettings = true }: { tellsSettings?: boolean } = {},
      ) => {
        const { followThread, observe } = movingObserver(
          'thread-1',
          launch.instructions ? { instructions: launch.instructions } : {},
          tellsSettings,
        );
        followThread.mockImplementation(async ({ id }) => void observe(id));
        const prepared = await prepareCodexTuiSession({ cwd: '/work', host: host(), ...launch });
        const reader = fakes.tapServerReader!;
        let next = 100;
        /** What of the server's comes to be read, as the relay reads it: by the frame, then by the message. */
        const hears = (message: object) => {
          if (reader.waiting(Buffer.from(JSON.stringify(message)))) reader.message(message);
        };
        const sent = (message: { method: string }) => {
          fakes.tapClientMessage!(message);
          return (fakes.tapAmends!(message) ?? message) as { params: object };
        };
        const goes = (method: string, params: object, id: string, settings: object) => {
          next += 1;
          sent({ id: next, method, params } as { method: string });
          hears({ id: next, result: { thread: { id }, ...settings } });
        };
        goes('thread/resume', { threadId: 'thread-1' }, 'thread-1', LAUNCHED);
        const settles = (threadId: string, threadSettings: object) =>
          hears({ method: 'thread/settings/updated', params: { threadId, threadSettings } });
        return { prepared, sent, goes, settles };
      };

      it('starts each thread the person goes to with what stood in the one before', async () => {
        const { prepared, sent } = await joined();
        expect(sent(NEW)).toEqual({ ...NEW, params: { ...NEW.params, ...LUNA, ...effort('high'), ...READ_ONLY } });
        const fork = { id: 13, method: 'thread/fork', params: { threadId: 'thread-1', threadSource: 'user' } };
        expect(sent(fork)).toEqual({
          ...fork,
          params: { ...fork.params, ...LUNA, config: { model_reasoning_effort: 'high' }, ...READ_ONLY },
        });
        await prepared.dispose();
      });

      it('keeps what the person changed in the pane, in every thread after it', async () => {
        const { prepared, sent, goes, settles } = await joined();
        settles('thread-title', { ...PICKED, model: 'gpt-title' });
        settles('thread-1', PICKED);
        expect(sent(NEW).params).toEqual({ ...NEW.params, ...SOL, ...effort('medium'), ...WORKSPACE });
        goes('thread/start', {}, 'thread-2', { ...LAUNCHED, model: 'gpt-as-answered' });
        expect(sent(NEW).params).toMatchObject({ model: 'gpt-as-answered', ...READ_ONLY });
        settles('thread-1', PICKED);
        expect(sent(NEW).params).toMatchObject({ model: 'gpt-as-answered' });
        await prepared.dispose();
      });

      it("leaves a conversation the person resumes its own model and effort, with the pane's sandbox and approval", async () => {
        const { prepared, sent } = await joined();
        const resume = { id: 14, method: 'thread/resume', params: { threadId: 'thread-old', model: null } };
        expect(sent(resume)).toEqual({ ...resume, params: { ...resume.params, ...READ_ONLY } });
        await prepared.dispose();
      });

      it('leaves the permissions the person picked, which the TUI names itself', async () => {
        const { prepared, sent } = await joined();
        const picked = { permissions: ':danger-full-access', approvalPolicy: 'never', approvalsReviewer: 'user' };
        const own = { ...NEW, params: { ...NEW.params, ...picked } };
        expect(sent(own).params).toEqual({ ...own.params, ...LUNA, ...effort('high') });
        await prepared.dispose();
      });

      it('asks for no sandbox it has no word for', async () => {
        const { prepared, sent, settles } = await joined();
        settles('thread-1', { ...PICKED, sandboxPolicy: { type: 'externalSandbox' }, activePermissionProfile: null });
        expect(sent(NEW).params).toEqual({ ...NEW.params, ...SOL, ...effort('medium') });
        settles('thread-1', { ...PICKED, sandboxPolicy: { type: 'dangerFullAccess' }, activePermissionProfile: null });
        expect(sent(NEW).params).toMatchObject({ sandbox: 'danger-full-access', permissions: null });
        await prepared.dispose();
      });

      it("does not take plan mode's effort for the thread's, nor one that is not there", async () => {
        const { prepared, sent, settles } = await joined();
        settles('thread-1', { ...PICKED, collaborationMode: { mode: 'plan' } });
        expect(sent(NEW).params).toMatchObject({ ...SOL, ...effort('high') });
        settles('thread-1', { ...PICKED, effort: null });
        expect(sent(NEW).params).toEqual({ ...NEW.params, ...SOL, ...WORKSPACE });
        await prepared.dispose();
      });

      it('stands where it stood when the TUI throws away the fork it asked for', async () => {
        const { prepared, sent, goes } = await joined();
        goes('thread/fork', { threadId: 'thread-1' }, 'thread-refused', { ...LAUNCHED, model: 'gpt-refused' });
        sent({ id: 30, method: 'thread/archive', params: { threadId: 'thread-refused' } } as { method: string });
        expect(sent(NEW).params).toMatchObject(LUNA);
        await prepared.dispose();
      });

      it('adds them to the briefing', async () => {
        const { prepared, sent } = await joined({ instructions: 'role' });
        expect(sent(NEW).params).toMatchObject({ developerInstructions: 'role', ...LUNA, ...READ_ONLY });
        await prepared.dispose();
      });

      it.each(['tui_side_chat', 'user'])(
        "asks a side question at the pane's sandbox and approval (%s)",
        async (from) => {
          const { prepared, sent } = await joined();
          const params = { threadId: 'thread-1', model: 'gpt-side', ephemeral: true, threadSource: from };
          const side = { id: 15, method: 'thread/fork', params };
          expect(sent(side)).toEqual({ ...side, params: { ...params, ...READ_ONLY } });
          await prepared.dispose();
        },
      );

      it('touches no other request: its own thread, a title, a turn', async () => {
        const { prepared } = await joined();
        for (const [method, params] of [
          ['thread/resume', { threadId: 'thread-1' }],
          ['thread/start', { ephemeral: true, threadSource: 'thread_title' }],
          ['turn/start', { threadId: 'thread-1' }],
        ] as const) {
          expect(fakes.tapAmends!({ id: 1, method, params }), method).toBeUndefined();
        }
        await prepared.dispose();
      });

      it.each<[string, Partial<CreateCodexTuiSessionOptions>]>([
        ["a host's spawn, which the adapter gives its permissions", {}],
        ["a host's resume", { resume: 'thread-1' }],
        ['a typed model', { permissionDefaults: 'configuration', model: 'gpt-6-luna' }],
        ['a typed effort', { permissionDefaults: 'configuration', effort: 'high' }],
        ['a typed sandbox', { permissionDefaults: 'configuration', sandbox: 'read-only' }],
        ['a typed approval', { permissionDefaults: 'configuration', approvalPolicy: 'never' }],
        ['a typed setting', { permissionDefaults: 'configuration', appServerArguments: ['--config=sandbox_mode=x'] }],
      ])('does so for %s', async (_, launch) => {
        const { prepared, sent } = await joined(launch);
        expect(sent(NEW).params).toMatchObject({ ...LUNA, ...READ_ONLY });
        await prepared.dispose();
      });

      it.each<[string, Partial<CreateCodexTuiSessionOptions>, { tellsSettings: boolean }?]>([
        ['a typed launch that chose nothing', { permissionDefaults: 'configuration' }],
        ['a typed resume', { resume: 'thread-1', keepThreadCwd: true }],
        ['a typed resume with its list', { resumeInvocation: ['resume'] }],
        ['a Codex that does not tell what the person changes', { sandbox: 'read-only' }, { tellsSettings: false }],
      ])("leaves the TUI's requests as they came in %s", async (_, launch, codex) => {
        const { prepared, settles } = await joined(launch, codex);
        settles('thread-1', PICKED);
        for (const request of [
          NEW,
          { id: 13, method: 'thread/fork', params: { threadId: 'thread-1' } },
          { id: 14, method: 'thread/resume', params: { threadId: 'thread-old' } },
        ]) {
          expect(fakes.tapAmends?.(request), request.method).toBeUndefined();
        }
        await prepared.dispose();
      });
    });

    it('drops a request answered with an error, reads no other answer, and forgets the oldest of many', async () => {
      const { followThread } = movingObserver('thread-1');
      const prepared = await prepareCodexTuiSession({ cwd: '/work', host: host() });
      const reader = fakes.tapServerReader!;
      fakes.tapClientMessage!({ id: 9, method: 'thread/start', params: {} });
      reader.message({ id: 9, error: { code: -32600, message: 'refused' } });
      expect(reader.waiting(QUIET)).toBe(false);
      // a request that names no thread is not kept
      fakes.tapClientMessage!({ id: 10, method: 'turn/start', params: { threadId: 'thread-1' } });
      fakes.tapClientMessage!({ method: 'thread/start', params: {} });
      expect(reader.waiting(QUIET)).toBe(false);
      fakes.tapClientMessage!({ id: 11, method: 'thread/start', params: {} });
      // a notification, a server request, another request's answer, and an answer with no thread
      reader.message({ method: 'thread/started', params: { thread: { id: 'thread-x' } } });
      reader.message({ id: 11, method: 'item/commandExecution/requestApproval', params: {} });
      reader.message({ id: 12, result: { thread: { id: 'thread-y' } } });
      reader.message({ id: 11, result: {} });
      expect(followThread).not.toHaveBeenCalled();
      expect(reader.waiting(QUIET)).toBe(false);
      for (let n = 0; n < 40; n++) {
        fakes.tapClientMessage!({ id: 100 + n, method: 'thread/resume', params: { threadId: `thread-${n}` } });
      }
      reader.message({ id: 100, result: { thread: { id: 'thread-forgotten' } } });
      reader.message({ id: 139, result: { thread: { id: 'thread-kept' } } });
      expect(followThread.mock.calls.map(([thread]) => thread.id)).toEqual(['thread-kept']);
      await prepared.dispose();
    });

    it('keeps a picker provisional until the TUI resumes the chosen thread: listing and reading threads choose none', async () => {
      const { attachThread } = movingObserver(undefined);
      const prepared = await prepareCodexTuiSession({ cwd: '/work', host: host(), resumeInvocation: ['resume'] });
      const session = await prepared.adopt('pane');
      expect(session.nativeSessionProvisional?.()).toBe(true);
      expect(session.sessionId).toMatch(/^codex-pending-/);
      // what a picker asks to list and show threads names no choice
      fakes.tapClientMessage!({ id: 1, method: 'thread/list', params: {} });
      fakes.tapClientMessage!({ id: 2, method: 'thread/read', params: { threadId: 'thread-a' } });
      fakes.tapClientMessage!({ id: 3, method: 'thread/turns/list', params: { threadId: 'thread-a' } });
      expect(session.nativeSessionProvisional?.()).toBe(true);
      expect(attachThread).not.toHaveBeenCalled();
      expect(fakes.tapServerReader!.waiting(QUIET)).toBe(false);
      // the choice: the observer attaches it from the request, before the thread's start is published
      fakes.tapClientMessage!({ id: 4, method: 'thread/resume', params: { threadId: 'thread-a' } });
      expect(attachThread).toHaveBeenCalledExactlyOnceWith('thread-a');
      await vi.waitFor(() => expect(session.nativeSessionProvisional?.()).toBe(false));
      expect(session.sessionId).toBe('thread-a');
      await session.dispose();
    });

    it('is never provisional for a thread the recipe owns or resumed by id', async () => {
      movingObserver('thread-1');
      const fresh = await (await prepareCodexTuiSession({ cwd: '/work', host: host() })).adopt('pane');
      expect(fresh.nativeSessionProvisional?.()).toBe(false);
      await fresh.dispose();
      const resumed = await (
        await prepareCodexTuiSession({ cwd: '/work', host: host(), resume: 'thread-1' })
      ).adopt('pane');
      expect(resumed.nativeSessionProvisional?.()).toBe(false);
      await resumed.dispose();
    });
  });

  describe('the model switch', () => {
    /** A connection that answers every request with `{}`, and can speak as the app-server. */
    function settingsConnection() {
      const sent: { id?: number; method?: string; params?: Record<string, unknown> }[] = [];
      let deliver: (message: unknown) => void = () => undefined;
      const close = vi.fn();
      Object.assign(fakes.transport, {
        send(message: { id?: number; method?: string; params?: Record<string, unknown> }) {
          sent.push(message);
          if (message.id !== undefined) queueMicrotask(() => deliver({ jsonrpc: '2.0', id: message.id, result: {} }));
        },
        onMessage(handler: (message: unknown) => void) {
          deliver = handler;
        },
        onClose: () => undefined,
        close,
      });
      return { sent, close, say: (message: unknown) => deliver(message) };
    }
    const settled = () => new Promise((resolve) => setTimeout(resolve, 5));

    it('listens on a connection of its own to the app-server from adoption, and hands the observer what it hears', async () => {
      const connection = settingsConnection();
      try {
        const prepared = await prepareCodexTuiSession({ cwd: '/work/repo', executable: '/opt/codex', host: host() });
        expect(connection.sent).toEqual([]);
        const session = await prepared.adopt('pane');
        await settled();
        expect(session.services.modelSwitch?.offer).toEqual({
          model: true,
          controls: ['effort'],
          persistence: 'session',
        });
        expect(connection.sent.map(({ method }) => method)).toEqual(['initialize', 'initialized', 'thread/resume']);
        expect(connection.sent[2]!.params).toEqual({ threadId: 'thread-1', excludeTurns: true });

        const settings = { threadId: 'thread-1', threadSettings: { model: 'gpt-test', effort: 'low' } };
        connection.say({ jsonrpc: '2.0', method: 'thread/settings/updated', params: settings });
        expect(fakes.observerSettingsUpdated).toHaveBeenCalledExactlyOnceWith(settings);

        await expect(session.services.modelSwitch!.submit({ kind: 'model', modelId: 'gpt-other' })).resolves.toEqual({
          status: 'sent',
        });
        expect(connection.sent.at(-1)).toMatchObject({
          method: 'thread/settings/update',
          params: { threadId: 'thread-1', model: 'gpt-other' },
        });

        await session.dispose();
        expect(connection.close).toHaveBeenCalledOnce();
        expect(fakes.observerDispose).toHaveBeenCalledOnce();
      } finally {
        for (const key of Object.keys(fakes.transport)) delete (fakes.transport as Record<string, unknown>)[key];
      }
    });

    it("makes what a typed run has the host's choice, once Codex took a change", async () => {
      settingsConnection();
      const observer: object = await fakes.createObserver();
      fakes.createObserver.mockResolvedValue({ ...observer, tellsSettings: true, followThread: async () => undefined });
      try {
        const launch = { cwd: '/work', host: host(), permissionDefaults: 'configuration' } as const;
        const session = await (await prepareCodexTuiSession(launch)).adopt('pane');
        fakes.tapClientMessage!({ id: 1, method: 'thread/resume', params: { threadId: 'thread-1' } });
        fakes.tapServerReader!.message({ id: 1, result: { thread: { id: 'thread-1' }, model: 'gpt-test' } });
        const goesOn = () => fakes.tapAmends!({ id: 2, method: 'thread/start', params: {} });
        await session.services.modelSwitch!.submit({ kind: 'model', modelId: 'not a model' });
        expect(goesOn()).toBeUndefined();
        await session.services.modelSwitch!.submit({ kind: 'model', modelId: 'gpt-other' });
        expect(goesOn()).toMatchObject({ params: { model: 'gpt-test' } });
        await session.dispose();
      } finally {
        for (const key of Object.keys(fakes.transport)) delete (fakes.transport as Record<string, unknown>)[key];
      }
    });

    it("waits for a picker's thread before it listens", async () => {
      const connection = settingsConnection();
      let selectedThread: string | undefined;
      fakes.createObserver.mockResolvedValue({
        get sessionId() {
          return selectedThread;
        },
        observationLevel: () => 'structured',
        threadPath: () => undefined,
        events: { onCandidate: fakes.observerOnCandidate },
        attachThread: vi.fn(),
        onThread: fakes.observerOnThread,
        onThreadLeft: fakes.observerOnThreadLeft,
        settingsUpdated: fakes.observerSettingsUpdated,
        dispose: fakes.observerDispose,
      });
      try {
        const prepared = await prepareCodexTuiSession({
          cwd: '/work/repo',
          executable: '/opt/codex',
          host: host(),
          resumeInvocation: ['resume'],
        });
        await prepared.adopt('pane');
        await settled();
        expect(connection.sent).toEqual([]);

        selectedThread = 'thread-picked';
        fakes.observerOnThread.mock.lastCall![0]({ threadId: 'thread-picked' });
        await settled();
        expect(connection.sent.map(({ method }) => method)).toEqual(['initialize', 'initialized', 'thread/resume']);
        expect(connection.sent[2]!.params).toEqual({ threadId: 'thread-picked', excludeTurns: true });
        await prepared.dispose();
      } finally {
        for (const key of Object.keys(fakes.transport)) delete (fakes.transport as Record<string, unknown>)[key];
      }
    });

    it.each([
      ['listens to the thread the TUI moved to, on the connection it already has', {}, []],
      [
        'and leaves the one before, where each thread holds a tool server of the run',
        { mcpServers: { field: { command: 'door' } } },
        [['thread/unsubscribe', 'thread-1']],
      ],
    ])('%s', async (_, briefing, left) => {
      const connection = settingsConnection();
      let observed = 'thread-1';
      fakes.createObserver.mockResolvedValue({
        get sessionId() {
          return observed;
        },
        briefing,
        observationLevel: () => 'structured',
        threadPath: () => undefined,
        events: { onCandidate: fakes.observerOnCandidate },
        attachThread: vi.fn(),
        followThread: vi.fn(),
        onThread: fakes.observerOnThread,
        onThreadLeft: fakes.observerOnThreadLeft,
        settingsUpdated: fakes.observerSettingsUpdated,
        dispose: fakes.observerDispose,
      });
      try {
        const prepared = await prepareCodexTuiSession({ cwd: '/work/repo', executable: '/opt/codex', host: host() });
        await prepared.adopt('pane');
        await settled();
        observed = 'thread-2';
        fakes.observerOnThread.mock.lastCall![0]({ threadId: 'thread-2' });
        await settled();
        expect(connection.sent.map(({ method, params }) => [method, params?.threadId])).toEqual([
          ['initialize', undefined],
          ['initialized', undefined],
          ['thread/resume', 'thread-1'],
          ...left,
          ['thread/resume', 'thread-2'],
        ]);
        await prepared.dispose();
        expect(connection.close).toHaveBeenCalledOnce();
      } finally {
        for (const key of Object.keys(fakes.transport)) delete (fakes.transport as Record<string, unknown>)[key];
      }
    });

    it('leaves the session whole when the connection cannot be made', async () => {
      const unhandled = vi.fn();
      process.on('unhandledRejection', unhandled);
      try {
        // The suite's bare transport: nothing can be sent on it.
        const prepared = await prepareCodexTuiSession({ cwd: '/work/repo', executable: '/opt/codex', host: host() });
        const session = await prepared.adopt('pane');
        await settled();
        expect(unhandled).not.toHaveBeenCalled();
        const receipt = await session.services.modelSwitch!.submit({ kind: 'model', modelId: 'gpt-other' });
        expect(receipt.status).toBe('rejected');
        await session.dispose();
        expect(unhandled).not.toHaveBeenCalled();
      } finally {
        process.off('unhandledRejection', unhandled);
      }
    });
  });
});
