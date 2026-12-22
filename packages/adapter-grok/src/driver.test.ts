import { describe, expect, it, vi } from 'vitest';
import {
  agentEventType,
  safeParseAgentEvent,
  type AdapterEventCandidate,
  type AgentEvent,
  type AgentEventSource,
  type AgentHost,
  type AgentAdapterBinding,
} from '@vibefield/puppeteer-core';
import { projectAgentEvents } from '@vibefield/puppeteer-testing';
import {
  buildGrokTuiArgs,
  createGrokBackend,
  createPendingControlSession,
  createPreparedGrokSession,
} from './driver.js';
import type { GrokObservedEvent, GrokSessionObserver } from './normalization/types.js';
import { createGrokModelService } from './services/models.js';

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function fakeControl(bootstrap: AdapterEventCandidate[] = []) {
  const listeners = new Set<(event: AdapterEventCandidate) => void>();
  let disposed = false;
  const session: AgentAdapterBinding = {
    sessionId: 'ctl',
    runtimeSessionId: 'ctl-rt',
    observationLevel: () => 'structured',
    events: {
      onCandidate: (listener) => {
        listeners.add(listener);
        for (const candidate of bootstrap.splice(0)) listener(candidate);
        return () => listeners.delete(listener);
      },
    },
    services: { prompt: { submit: async () => ({ status: 'confirmed', turnId: 't1' }) } },
    dispose: async () => {
      disposed = true;
    },
  };
  return {
    session,
    emit: (event: AdapterEventCandidate) => listeners.forEach((listener) => listener(event)),
    get disposed() {
      return disposed;
    },
  };
}

const CANDIDATE: AdapterEventCandidate = {
  type: 'session:ready',
  sessionId: 'sid',
  timestamp: '2026-07-14T00:00:00.000Z',
  monotonicTime: 0,
  source: 'native-hook',
  confidence: 'authoritative',
  event: { type: 'session:ready' },
};

function candidate(event: AgentEvent, source: AgentEventSource = 'native-hook'): AdapterEventCandidate {
  return {
    ...CANDIDATE,
    type: agentEventType(event),
    source,
    event,
  } as AdapterEventCandidate;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fakeObserver() {
  const listeners = new Set<(event: GrokObservedEvent) => void>();
  let stopped = false;
  const observer: GrokSessionObserver = {
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onError: () => () => undefined,
    poll: async () => undefined,
    wake: () => undefined,
    sandboxProfile: () => undefined,
    loggedTokens: () => undefined,
    directory: () => '/nowhere',
    stop: () => {
      stopped = true;
    },
  };
  return {
    observer,
    emit: (event: GrokObservedEvent) => listeners.forEach((listener) => listener(event)),
    get stopped() {
      return stopped;
    },
  };
}

describe('createPendingControlSession', () => {
  it('exposes id + terminal immediately and initial state before attach', () => {
    const session = createPendingControlSession('sid', 'rt', () => new Promise<AgentAdapterBinding>(() => {}));
    const projection = projectAgentEvents(session);
    expect(session.sessionId).toBe('sid');
    expect(session.runtimeSessionId).toBe('rt');
    expect(session.observationLevel()).toBe('structured');
    expect(projection.state.lifecycle).toBe('preparing');
    projection.dispose();
  });

  it('forwards buffered listeners once control attaches', async () => {
    const control = fakeControl();
    const pending = deferred<AgentAdapterBinding>();
    const session = createPendingControlSession('sid', 'rt', () => pending.promise);
    const projection = projectAgentEvents(session);
    const received: AdapterEventCandidate[] = [];
    session.events.onCandidate((event) => {
      if (event.event.type !== 'monitor:batch') received.push(event);
    });

    control.emit(CANDIDATE);
    expect(received).toHaveLength(0);
    pending.resolve(control.session);
    await tick();
    control.emit(CANDIDATE);

    expect(received).toHaveLength(2);
    expect(received.map(({ event }) => event.type)).toEqual(['session:ready', 'session:ready']);
    expect(projection.state.lifecycle).toBe('ready');
    projection.dispose();
  });

  it('waits for attach before delegating prompt submission', async () => {
    const control = fakeControl();
    const method = '_x.ai/queue/changed';
    const queueChanged = (params: Record<string, unknown>): AdapterEventCandidate => ({
      ...candidate({ type: 'adapter:native-event', adapter: 'grok', nativeType: method }, 'native-protocol'),
      nativeEvent: { method, params: { sessionId: 'sid', ...params } },
    });
    // adapter-acp starts its turn inside submit; Grok then lists the prompt and runs it.
    const accepting: AgentAdapterBinding = {
      ...control.session,
      services: {
        prompt: {
          async submit({ text }) {
            const listed = { entries: [{ id: 'p1', version: 0, kind: 'prompt', text, position: 0 }] };
            const running = { entries: [], runningPromptId: 'p1', runningText: text, runningKind: 'prompt' };
            control.emit(candidate({ type: 'turn:started', turnId: 't1', prompt: text }));
            control.emit(queueChanged(listed));
            control.emit(queueChanged(running));
            return { status: 'confirmed', turnId: 't1' };
          },
        },
      },
    };
    const pending = deferred<AgentAdapterBinding>();
    const session = createPendingControlSession('sid', 'rt', () => pending.promise);

    const receiptPending = session.services.prompt.submit({ text: 'hi' });
    pending.resolve(accepting);
    await expect(receiptPending).resolves.toEqual({ status: 'confirmed', turnId: 't1' });
  });

  it('rejects prompt submission for good when control does not attach', async () => {
    const session = createPendingControlSession('sid', 'rt', () => Promise.reject(new Error('nope')));
    const projection = projectAgentEvents(session);
    const events = projection.envelopes;
    const monitor = projection.monitorBatches;
    await expect(session.services.prompt.submit({ text: 'hi' })).resolves.toMatchObject({
      status: 'rejected',
      retryable: false,
    });
    expect(projection.state).toMatchObject({
      lifecycle: 'preparing',
      diagnostics: [expect.objectContaining({ code: 'grok-control-attach-failed', message: 'nope' })],
    });
    expect(session.observationLevel()).toBe('terminal-only');
    expect(events.some(({ event }) => event.type === 'process:exited' || event.type === 'session:exited')).toBe(false);
    expect(events.find(({ event }) => event.type === 'adapter:native-event')?.event).toMatchObject({
      type: 'adapter:native-event',
      adapter: 'grok',
      nativeType: 'control.unavailable',
    });
    expect(monitor.at(-1)).toMatchObject({ readiness: 'degraded', completeness: 'unavailable', updates: [] });
    projection.dispose();
  });

  it('disposes a control client that arrives after the TUI session closed', async () => {
    const control = fakeControl();
    const pending = deferred<AgentAdapterBinding>();
    const session = createPendingControlSession('sid', 'rt', () => pending.promise);

    await session.dispose();
    pending.resolve(control.session);
    await tick();
    expect(control.disposed).toBe(true);
  });

  it('disposes an attached control client', async () => {
    const control = fakeControl();
    const session = createPendingControlSession('sid', 'rt', () => Promise.resolve(control.session));
    await tick();
    await session.dispose();
    expect(control.disposed).toBe(true);
  });

  it('is ready synchronously for a materialized control and uses the Grok log for lifecycle', async () => {
    const control = fakeControl();
    const observed = fakeObserver();
    const session = createPendingControlSession('sid', 'rt', () => control.session, observed.observer);
    const projection = projectAgentEvents(session);
    const envelopes: AdapterEventCandidate[] = [];
    session.events.onCandidate((event) => envelopes.push(event));

    expect(projection.state.lifecycle).toBe('ready');
    expect(session.observationLevel()).toBe('native-log');
    observed.emit({
      event: { type: 'turn:started', turnId: 'prompt-1', prompt: 'hello' },
      promptId: 'prompt-1',
      nativeEvent: {},
    });
    observed.emit({
      event: { type: 'turn:completed', turnId: 'prompt-1', lastAssistantMessage: 'hi' },
      promptId: 'prompt-1',
      nativeEvent: {},
    });

    expect(envelopes.map(({ event }) => event.type)).toEqual(['turn:started', 'turn:completed']);
    expect(projection.state).toMatchObject({ lifecycle: 'ready', activeTurn: undefined, lastAssistantMessage: 'hi' });
    projection.dispose();
    await session.dispose();
    expect(observed.stopped).toBe(true);
  });

  it('does not terminate a resumed binding from the prior terminal attachment exit', async () => {
    const control = fakeControl();
    const observed = fakeObserver();
    const session = createPendingControlSession('sid', 'rt-resumed', () => control.session, observed.observer);
    const projection = projectAgentEvents(session);

    observed.emit({
      event: { type: 'session:exited', reason: 'other' },
      phase: 'bootstrap',
      source: 'native-log',
      confidence: 'authoritative',
      nativeEvent: { event_name: 'session_end' },
    });

    expect(projection.envelopes.some(({ event }) => event.type === 'session:exited')).toBe(false);
    expect(projection.state.lifecycle).toBe('ready');
    projection.dispose();
    await session.dispose();
  });

  it('publishes the merged native-log rail as catalog-routed candidates', async () => {
    const control = fakeControl();
    const observed = fakeObserver();
    const session = createPendingControlSession('sid', 'rt', () => control.session, observed.observer);
    const candidates: AdapterEventCandidate[] = [];
    expect(session.events.onCandidate).toBeTypeOf('function');
    const off = session.events.onCandidate!((candidate) => candidates.push(candidate));
    observed.emit({
      event: {
        type: 'conversation:assistant-message',
        messageId: 'm1',
        text: 'hello',
        final: true,
        displayOnly: false,
      },
      promptId: 'prompt-1',
      nativeEvent: { source: 'updates.jsonl' },
    });
    try {
      const assistant = candidates.find(({ type }) => type === 'conversation:assistant-message');
      expect(assistant?.event.type).toBe('conversation:assistant-message');
      expect(assistant).not.toHaveProperty('sequence');
      expect(assistant && safeParseAgentEvent(assistant.type, assistant.event).success).toBe(true);
      expect(candidates.every(({ type }) => type.includes(':'))).toBe(true);
      expect(candidates.every(({ type, event }) => safeParseAgentEvent(type, event).success)).toBe(true);
    } finally {
      off();
      await session.dispose();
    }
  });

  it('bootstraps the model card and cwd already negotiated by ACP control', async () => {
    const control = fakeControl([
      candidate({ type: 'environment:updated', currentCwd: '/repo' }, 'native-protocol'),
      candidate({ type: 'model:updated', model: { id: 'grok-4.5', displayName: 'Grok 4.5' } }, 'native-protocol'),
    ]);
    const session = createPendingControlSession('sid', 'rt', () => control.session);
    const projection = projectAgentEvents(session);
    expect(projection.state.environment).toMatchObject({
      currentCwd: { value: '/repo' },
      model: { value: { id: 'grok-4.5', displayName: 'Grok 4.5' } },
    });
    projection.dispose();
    await session.dispose();
  });

  it('continues refreshing native context after an ACP context update', async () => {
    const control = fakeControl();
    const observed = fakeObserver();
    const session = createPendingControlSession('sid', 'rt', () => control.session, observed.observer);
    const projection = projectAgentEvents(session);

    observed.emit({
      event: { type: 'context-window:updated', usedTokens: 10, capacityTokens: 100, modelId: 'fallback' },
      source: 'native-log',
      confidence: 'authoritative',
      nativeEvent: {},
    });
    control.emit(
      candidate(
        { type: 'context-window:updated', usedTokens: 40, capacityTokens: 100, modelId: 'protocol' },
        'native-protocol',
      ),
    );
    observed.emit({
      event: { type: 'context-window:updated', usedTokens: 50, capacityTokens: 100, modelId: 'fallback' },
      source: 'native-log',
      confidence: 'authoritative',
      nativeEvent: {},
    });

    expect(projection.state.contextWindow).toMatchObject({
      usedTokens: 50,
      capacityTokens: 100,
      modelId: 'fallback',
      source: 'native-log',
    });
    projection.dispose();
    await session.dispose();
  });

  it('keeps every transient Grok extension from ACP while the durable log owns normalized conversation', async () => {
    const control = fakeControl();
    const observed = fakeObserver();
    const session = createPendingControlSession('sid', 'rt', () => control.session, observed.observer);
    const envelopes: AdapterEventCandidate[] = [];
    session.events.onCandidate((event) => envelopes.push(event));

    envelopes.length = 0;
    control.emit(
      candidate(
        { type: 'adapter:native-event', adapter: 'grok', nativeType: 'auto_compact_started' },
        'native-protocol',
      ),
    );
    control.emit(
      candidate({ type: 'adapter:native-event', adapter: 'grok', nativeType: 'subagent_progress' }, 'native-protocol'),
    );

    expect(envelopes.map(({ event }) => event)).toEqual([
      { type: 'adapter:native-event', adapter: 'grok', nativeType: 'auto_compact_started' },
      { type: 'adapter:native-event', adapter: 'grok', nativeType: 'subagent_progress' },
    ]);
    await session.dispose();
  });

  it('publishes history Grok replays over ACP during session/load as replay, not live', async () => {
    const control = fakeControl();
    const observed = fakeObserver();
    const session = createPendingControlSession('sid', 'rt', () => control.session, observed.observer);
    const envelopes: AdapterEventCandidate[] = [];
    session.events.onCandidate((event) => envelopes.push(event));
    envelopes.length = 0;

    const replayed = { sessionId: 'sid', update: { sessionUpdate: 'turn_completed' }, _meta: { isReplay: true } };
    control.emit({
      ...candidate({ type: 'adapter:native-event', adapter: 'grok', nativeType: 'turn_completed' }, 'native-protocol'),
      nativeEvent: { method: '_x.ai/session/update', params: replayed },
    });
    control.emit({
      ...candidate(
        { type: 'adapter:native-event', adapter: 'grok', nativeType: 'background_tasks' },
        'native-protocol',
      ),
      nativeEvent: { method: '_x.ai/session_notification', params: { sessionId: 'sid', update: {} } },
    });

    expect(
      envelopes.map(({ event, replay }) => [event.type === 'adapter:native-event' && event.nativeType, replay]),
    ).toEqual([
      ['turn_completed', true],
      ['background_tasks', false],
    ]);
    await session.dispose();
  });

  it('keeps a subagent child session’s traffic off the root session state and usage', async () => {
    const control = fakeControl();
    const session = createPendingControlSession('sid', 'rt', () => control.session);
    const projection = projectAgentEvents(session);
    const envelopes: AdapterEventCandidate[] = [];
    session.events.onCandidate((event) => envelopes.push(event));
    envelopes.length = 0;
    const batchesBefore = projection.monitorBatches.length;

    const childTurn = {
      sessionId: 'child-sid',
      update: {
        sessionUpdate: 'turn_completed',
        prompt_id: 'child-prompt',
        stop_reason: 'end_turn',
        usage: { inputTokens: 900, outputTokens: 100, totalTokens: 1_000 },
      },
      _meta: { agentTimestampMs: 1_784_669_125_000 },
    };
    control.emit({
      ...candidate({ type: 'adapter:native-event', adapter: 'grok', nativeType: 'turn_completed' }, 'native-protocol'),
      nativeEvent: { method: '_x.ai/session_notification', params: childTurn },
    });
    control.emit({
      ...candidate(
        {
          type: 'conversation:assistant-message',
          messageId: 'm-child',
          text: 'child',
          final: false,
          displayOnly: false,
        },
        'native-hook',
      ),
      nativeEvent: { sessionId: 'child-sid', update: { sessionUpdate: 'agent_message_chunk' } },
    });

    // The raw child event is retained (its nativeEvent names the child); nothing projects onto the root.
    expect(envelopes.map(({ event }) => event.type)).toEqual(['adapter:native-event']);
    expect(projection.state.lastAssistantMessage).toBeUndefined();
    expect(projection.monitorBatches.slice(batchesBefore).flatMap((batch) => batch.updates)).toEqual([]);

    control.emit({
      ...candidate({ type: 'adapter:native-event', adapter: 'grok', nativeType: 'turn_completed' }, 'native-protocol'),
      nativeEvent: { method: '_x.ai/session_notification', params: { ...childTurn, sessionId: 'sid' } },
    });
    expect(projection.monitorBatches.slice(batchesBefore).flatMap((batch) => batch.updates)).not.toEqual([]);
    projection.dispose();
    await session.dispose();
  });

  it('admits one live session start when the durable log has no hook-derived start', async () => {
    const control = fakeControl([candidate({ type: 'session:started', nativeSessionId: 'sid' })]);
    const observed = fakeObserver();
    const session = createPendingControlSession('sid', 'rt', () => control.session, observed.observer);
    const projection = projectAgentEvents(session);

    observed.emit({
      event: { type: 'session:started', nativeSessionId: 'sid' },
      phase: 'live',
      source: 'native-log',
      confidence: 'authoritative',
      nativeEvent: { update: { sessionUpdate: 'hook_execution', event_name: 'session_start' } },
    });
    observed.emit({
      event: { type: 'session:started', nativeSessionId: 'sid' },
      phase: 'bootstrap',
      source: 'native-log',
      confidence: 'authoritative',
      nativeEvent: { update: { sessionUpdate: 'hook_execution', event_name: 'session_start' } },
    });

    const starts = projection.envelopes.filter(({ event }) => event.type === 'session:started');
    expect(starts.map(({ replay, source }) => [replay, source])).toEqual([
      [false, 'native-hook'],
      [true, 'native-log'],
    ]);
    projection.dispose();
    await session.dispose();
  });

  it('degrades ACP control loss without claiming the native TUI exited', async () => {
    const control = fakeControl();
    const observed = fakeObserver();
    const session = createPendingControlSession('sid', 'rt', () => control.session, observed.observer);
    const projection = projectAgentEvents(session);
    const envelopes: AdapterEventCandidate[] = [];
    const monitor = projection.monitorBatches;
    session.events.onCandidate((event) => envelopes.push(event));

    control.emit({
      ...candidate({ type: 'adapter:native-event', adapter: 'acp', nativeType: 'transport.closed' }, 'runtime'),
      nativeEvent: { code: 1 },
    });

    expect(projection.state.lifecycle).toBe('ready');
    expect(session.observationLevel()).toBe('native-log');
    expect(envelopes.some(({ event }) => event.type === 'process:exited' || event.type === 'session:exited')).toBe(
      false,
    );
    expect(envelopes.find(({ event }) => event.type === 'adapter:native-event')?.event).toMatchObject({
      type: 'adapter:native-event',
      adapter: 'grok',
      nativeType: 'control.unavailable',
    });
    expect(projection.state.diagnostics.at(-1)).toMatchObject({ code: 'grok-control-closed' });
    expect(monitor.at(-1)).toMatchObject({ readiness: 'degraded', completeness: 'partial', updates: [] });
    projection.dispose();
    await session.dispose();
  });
});

describe('buildGrokTuiArgs', () => {
  it('forwards model, effort, and safety posture to a fresh native TUI session', () => {
    expect(
      buildGrokTuiArgs('/tmp/grok.sock', 'session-1', {
        model: 'grok-code-fast',
        effort: 'xhigh',
        permissionMode: 'plan',
        sandbox: 'workspace-write',
      }),
    ).toEqual([
      '--model',
      'grok-code-fast',
      '--reasoning-effort',
      'xhigh',
      '--permission-mode',
      'plan',
      '--sandbox',
      'workspace-write',
      '--leader',
      '--leader-socket',
      '/tmp/grok.sock',
      '--session-id',
      'session-1',
    ]);
  });

  it('resumes a session at a model selection: --model rides beside --resume, as on every managed launch', () => {
    // Every managed Grok TUI joins its leader-made session through --resume (driver.ts), so a
    // resumed one takes --model exactly as a fresh one does.
    expect(createGrokModelService().provider.resumeSelection).toBe(true);
    expect(buildGrokTuiArgs('/tmp/grok.sock', 'session-1', { resume: 'session-1', model: 'grok-code-fast' })).toEqual([
      '--model',
      'grok-code-fast',
      '--leader',
      '--leader-socket',
      '/tmp/grok.sock',
      '--resume',
      'session-1',
    ]);
  });

  it('preserves the resume recipe when launch options are absent', () => {
    expect(buildGrokTuiArgs('/tmp/grok.sock', 'session-1', { resume: 'session-1' })).toEqual([
      '--leader',
      '--leader-socket',
      '/tmp/grok.sock',
      '--resume',
      'session-1',
    ]);
  });
});

describe('Grok TUI preparation', () => {
  it('refuses conflicting native-store roots before spawning any child', () => {
    const host: AgentHost = {
      spawnTerminal: async () => ({ runtimeSessionId: 'unused' }),
      automateTerminal: async () => ({ accepted: true }),
    };
    expect(() =>
      createGrokBackend({
        host,
        appServerEnv: {
          AI_PERSONA: 'grok',
          PUPPETEER_IMPOSTER_HOME: '/tmp/imposter-one',
          GROK_HOME: '/tmp/imposter-two',
        },
      }),
    ).toThrow(/same root/);
  });

  it('binds the leader recipe to one existing terminal and attaches control once', async () => {
    const control = fakeControl();
    const attach = async () => control.session;
    const prepared = createPreparedGrokSession(
      'grok-session',
      { command: '/opt/grok', args: ['--leader'], cwd: '/work/repo' },
      attach,
    );

    expect(prepared.launch).toEqual({ command: '/opt/grok', args: ['--leader'], cwd: '/work/repo' });
    const first = await prepared.adopt('existing-pane');
    expect(first.runtimeSessionId).toBe('existing-pane');
    expect(await prepared.adopt('existing-pane')).toBe(first);
    await expect(prepared.adopt('other-pane')).rejects.toThrow('already adopted');

    await tick();
    await prepared.dispose();
    expect(control.disposed).toBe(true);
  });

  it('cleans up a materialized control session when preparation is never adopted', async () => {
    const disposeUnadopted = vi.fn();
    const prepared = createPreparedGrokSession(
      'grok-session',
      { command: '/opt/grok', args: ['--resume', 'grok-session'], cwd: '/work/repo' },
      () => new Promise<AgentAdapterBinding>(() => undefined),
      disposeUnadopted,
    );

    await prepared.dispose();
    await prepared.dispose();
    expect(disposeUnadopted).toHaveBeenCalledOnce();
  });
});
