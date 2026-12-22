import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import { isAgentLaunchRefusedError, type AdapterEventCandidate, type AgentEvent } from '@vibefield/puppeteer-core';
import { projectAgentEvents } from '@vibefield/puppeteer-testing';
import { createCodexSession } from './driver.js';
import type { Transport } from './transport/app-server-client.js';

const THREAD = '019f5d86-423a-7083-ab79-2deb044599c1';
const TURN = '019f5d86-42e2-7a03-844c-0de529f5ae8d';
const MSG = 'msg_pong';
const REASONING = 'reasoning_1';
const ROLLOUT = '/Users/x/.codex/sessions/2026/07/13/rollout-019f5d86.jsonl';
const PROMPT = 'say pong';

const userItem = { type: 'userMessage', id: 'u1', clientId: null, content: [{ type: 'text', text: PROMPT }] };

/** The C1-shaped notification stream for one completed turn. */
function turnStream(clientUserMessageId: string | null = null): unknown[] {
  const echoedUserItem = { ...userItem, clientId: clientUserMessageId };
  return [
    { jsonrpc: '2.0', method: 'turn/started', params: { threadId: THREAD, turn: { id: TURN, status: 'inProgress' } } },
    { jsonrpc: '2.0', method: 'item/started', params: { item: echoedUserItem, threadId: THREAD, turnId: TURN } },
    { jsonrpc: '2.0', method: 'item/completed', params: { item: echoedUserItem, threadId: THREAD, turnId: TURN } },
    {
      jsonrpc: '2.0',
      method: 'item/started',
      params: { item: { type: 'reasoning', id: REASONING, summary: [] }, threadId: THREAD, turnId: TURN },
    },
    {
      jsonrpc: '2.0',
      method: 'item/reasoning/textDelta',
      params: { threadId: THREAD, turnId: TURN, itemId: REASONING, delta: 'private thought text' },
    },
    {
      jsonrpc: '2.0',
      method: 'item/reasoning/summaryTextDelta',
      params: { threadId: THREAD, turnId: TURN, itemId: REASONING, delta: 'Checked the request.' },
    },
    {
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        item: {
          type: 'reasoning',
          id: REASONING,
          content: ['private thought text'],
          summary: ['Checked the request.'],
        },
        threadId: THREAD,
        turnId: TURN,
      },
    },
    {
      jsonrpc: '2.0',
      method: 'item/agentMessage/delta',
      params: { threadId: THREAD, turnId: TURN, itemId: MSG, delta: 'pong' },
    },
    {
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        item: { type: 'agentMessage', id: MSG, text: 'pong', phase: 'final_answer' },
        threadId: THREAD,
        turnId: TURN,
      },
    },
    {
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { threadId: THREAD, turn: { id: TURN, status: 'completed', error: null, durationMs: 1 } },
    },
  ];
}

interface Scripted {
  transport: Transport;
  sent: Array<Record<string, unknown>>;
  deliver(message: unknown): void;
  fireClose(info?: { code: number | null; signal: string | null }): void;
  closed(): boolean;
}

/** A minimal in-memory `codex app-server`: answers requests + streams notifications. */
function scriptedAppServer(opts?: {
  onTurnStart?: (emit: (m: unknown) => void, id: number, params: Record<string, unknown>) => void;
  turnStartError?: { code: number; message: string; data?: unknown };
  threadStartError?: { code: number; message: string };
  resumeError?: { code: number; message: string; data?: unknown };
  /** Answer `thread/resume` with `excludeTurns` as 0.150.x and 0.147.0 do (experimental gate). */
  gatedHistory?: boolean;
  /** The rollout the thread is at. */
  rollout?: string;
  /** The version `initialize` answers. */
  userAgent?: string;
}): Scripted {
  let onMsg: ((m: unknown) => void) | undefined;
  let onCls: ((info: { code: number | null; signal: string | null }) => void) | undefined;
  const sent: Array<Record<string, unknown>> = [];
  let isClosed = false;
  const emit = (m: unknown): void => void queueMicrotask(() => onMsg?.(m));
  const thread = { id: THREAD, sessionId: THREAD, path: opts?.rollout ?? ROLLOUT, cwd: '/x', status: { type: 'idle' } };

  const transport: Transport = {
    send: (raw) => {
      const m = raw as Record<string, unknown>;
      sent.push(m);
      if (typeof m.method !== 'string' || m.id === undefined) return; // client response/notification
      switch (m.method) {
        case 'initialize':
          emit({ jsonrpc: '2.0', id: m.id, result: { userAgent: opts?.userAgent ?? 'puppeteer/0.147.0' } });
          break;
        case 'config/read':
          emit({ jsonrpc: '2.0', id: m.id, result: { config: {} } });
          break;
        case 'model/list':
          emit({
            jsonrpc: '2.0',
            id: m.id,
            result: { data: [{ id: 'gpt-5.6-sol', model: 'gpt-5.6-sol', displayName: 'GPT-5.6-Codex' }] },
          });
          break;
        case 'thread/start':
          if (opts?.threadStartError) {
            emit({ jsonrpc: '2.0', id: m.id, error: opts.threadStartError });
            break;
          }
          emit({ jsonrpc: '2.0', id: m.id, result: { thread } });
          emit({ jsonrpc: '2.0', method: 'thread/started', params: { thread } });
          break;
        case 'thread/resume':
          if (opts?.resumeError) {
            emit({ jsonrpc: '2.0', id: m.id, error: opts.resumeError });
            break;
          }
          if (opts?.gatedHistory && (m.params as Record<string, unknown>)?.excludeTurns !== undefined) {
            emit({
              jsonrpc: '2.0',
              id: m.id,
              error: { code: -32600, message: 'thread/resume.excludeTurns requires experimentalApi capability' },
            });
            break;
          }
          emit({ jsonrpc: '2.0', id: m.id, result: { thread: { ...thread, turns: [] }, model: 'gpt-5.6-sol' } });
          break;
        case 'turn/start':
          if (opts?.turnStartError) {
            emit({ jsonrpc: '2.0', id: m.id, error: opts.turnStartError });
            break;
          }
          emit({ jsonrpc: '2.0', id: m.id, result: {} });
          if (opts?.onTurnStart) opts.onTurnStart(emit, m.id as number, m.params as Record<string, unknown>);
          else {
            const value = (m.params as Record<string, unknown>)?.clientUserMessageId;
            const clientUserMessageId = typeof value === 'string' ? value : null;
            for (const n of turnStream(clientUserMessageId)) emit(n);
          }
          break;
        default:
          emit({ jsonrpc: '2.0', id: m.id, result: {} });
      }
    },
    onMessage: (h) => (onMsg = h),
    onClose: (h) => (onCls = h),
    close: () => {
      isClosed = true;
      onCls?.({ code: 0, signal: null });
    },
  };
  return {
    transport,
    sent,
    deliver: emit,
    fireClose: (info = { code: 0, signal: null }) => onCls?.(info),
    closed: () => isClosed,
  };
}

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe('createCodexSession', () => {
  it.each([false, true])(
    'resumes without hydrating turns it never reads, falling back on a gated server (gated: %s)',
    async (gatedHistory) => {
      const s = scriptedAppServer({ gatedHistory });
      const session = await createCodexSession({ cwd: '/x', transport: s.transport, resume: THREAD });
      expect(session.sessionId).toBe(THREAD);
      expect(session.threadPath()).toBe(ROLLOUT);
      expect(s.sent.filter((message) => message.method === 'thread/resume').map(({ params }) => params)).toEqual(
        gatedHistory
          ? [{ threadId: THREAD, excludeTurns: true }, { threadId: THREAD }]
          : [{ threadId: THREAD, excludeTurns: true }],
      );
      await session.dispose();
    },
  );

  it('closes the app-server transport when bootstrap fails', async () => {
    const s = scriptedAppServer({ threadStartError: { code: -32000, message: 'cannot start thread' } });
    await expect(createCodexSession({ cwd: '/x', transport: s.transport })).rejects.toThrow('cannot start thread');
    expect(s.closed()).toBe(true);
  });

  it('establishes identity and structured observation from thread/start', async () => {
    const s = scriptedAppServer();
    const session = await createCodexSession({
      cwd: '/x',
      transport: s.transport,
      model: 'gpt-5.6-sol',
      effort: 'high',
    });
    const projection = projectAgentEvents(session);
    expect(session.sessionId).toBe(THREAD);
    expect(session.runtimeSessionId).toBe(THREAD);
    expect(session.threadPath()).toBe(ROLLOUT);
    expect(session.observationLevel()).toBe('structured');
    await flush();
    expect(projection.state.lifecycle).toBe('ready'); // thread/started -> session:started
    expect(projection.state.environment).toMatchObject({
      currentCwd: { value: '/x' },
      model: { value: { id: 'gpt-5.6-sol', displayName: 'GPT-5.6-Codex' } },
    });
    expect(s.sent.find((message) => message.method === 'thread/start')?.params).toMatchObject({
      model: 'gpt-5.6-sol',
      config: { model_reasoning_effort: 'high' },
    });
    const monitorBatches = projection.monitorBatches;
    expect(monitorBatches[0]).toMatchObject({ phase: 'bootstrap', capabilities: expect.any(Array) });
    expect(monitorBatches.flatMap(({ updates }) => updates).find(({ family }) => family === 'model')).toMatchObject({
      family: 'model',
      operation: 'upsert',
    });
    expect(monitorBatches.every(({ phase }) => phase === 'bootstrap')).toBe(true);
    projection.dispose();
    await session.dispose();
  });

  it('resumes a thread at the chosen model and effort, and asks nothing of a resume without them', async () => {
    const s = scriptedAppServer();
    const session = await createCodexSession({
      cwd: '/x',
      transport: s.transport,
      resume: THREAD,
      model: 'gpt-5.6-sol',
      effort: 'high',
    });
    // #38's resume asks for no turns (`excludeTurns`); the selection rides the same request
    expect(s.sent.find((message) => message.method === 'thread/resume')?.params).toEqual({
      threadId: THREAD,
      excludeTurns: true,
      model: 'gpt-5.6-sol',
      config: { model_reasoning_effort: 'high' },
    });
    await session.dispose();
    const plain = scriptedAppServer();
    const inherited = await createCodexSession({ cwd: '/x', transport: plain.transport, resume: THREAD });
    expect(plain.sent.find((message) => message.method === 'thread/resume')?.params).toEqual({
      threadId: THREAD,
      excludeTurns: true,
    });
    await inherited.dispose();
    // a server that refuses `excludeTurns` gets the full resume, and the selection with it
    const gated = scriptedAppServer({ gatedHistory: true });
    const fallback = await createCodexSession({
      cwd: '/x',
      transport: gated.transport,
      resume: THREAD,
      model: 'gpt-5.6-sol',
      effort: 'high',
    });
    expect(gated.sent.filter((message) => message.method === 'thread/resume').map((m) => m.params)).toEqual([
      { threadId: THREAD, excludeTurns: true, model: 'gpt-5.6-sol', config: { model_reasoning_effort: 'high' } },
      { threadId: THREAD, model: 'gpt-5.6-sol', config: { model_reasoning_effort: 'high' } },
    ]);
    await fallback.dispose();
  });

  it('submitPrompt drives a turn and reduces to a coherent state', async () => {
    const s = scriptedAppServer();
    const session = await createCodexSession({ cwd: '/x', transport: s.transport });
    const projection = projectAgentEvents(session);
    const events: AgentEvent[] = [];
    const candidates: AdapterEventCandidate[] = [];
    session.events.onCandidate((e) => {
      events.push(e.event);
      candidates.push(e);
    });

    const receipt = await session.services.prompt.submit({ text: PROMPT });
    expect(receipt.status).toBe('confirmed'); // exact echoed client id, not request acceptance alone
    await flush();

    expect(projection.state.lifecycle).toBe('ready');
    expect(projection.state.lastAssistantMessage).toBe('pong');
    expect(
      events.some((e) => e.type === 'conversation:assistant-message' && e.final === true && e.text === 'pong'),
    ).toBe(true);
    expect(events.some((e) => e.type === 'turn:completed')).toBe(true);
    expect(events.some((e) => e.type === 'reasoning:started')).toBe(true);
    expect(events.some((e) => e.type === 'reasoning:summary' && e.text === 'Checked the request.')).toBe(true);
    expect(projection.state.activeReasoning).toBeUndefined();
    const rawThought = candidates.find((e) => e.event.type === 'reasoning:progress');
    expect(rawThought?.nativeEvent).toMatchObject({
      method: 'item/reasoning/textDelta',
      params: { delta: 'private thought text' },
    });
    expect(JSON.stringify(rawThought?.event)).not.toContain('private thought text');

    // The turn was driven with structured input + a client message id (C4 confirm channel).
    const ts = s.sent.find((m) => m.method === 'turn/start');
    expect((ts?.params as Record<string, unknown>).input).toEqual([{ type: 'text', text: PROMPT }]);
    expect(typeof (ts?.params as Record<string, unknown>).clientUserMessageId).toBe('string');
    projection.dispose();
    await session.dispose();
  });

  it('stops the turn it runs by its id, and names no stop on a Codex that would stop any', async () => {
    const running = (emit: (m: unknown) => void) => emit(turnStream()[0]);
    const s = scriptedAppServer({ onTurnStart: running });
    const session = await createCodexSession({ cwd: '/x', transport: s.transport });
    expect(session.services.turnStop?.stop).toEqual({ kind: 'native' });
    await expect(session.services.turnStop!.submit()).resolves.toEqual({
      accepted: false,
      reason: 'no turn is running',
    });
    void session.services.prompt.submit({ text: PROMPT });
    await flush();
    await expect(session.services.turnStop!.submit()).resolves.toEqual({ accepted: true });
    expect(s.sent.filter(({ method }) => method === 'turn/interrupt').map(({ params }) => params)).toEqual([
      { threadId: THREAD, turnId: TURN },
    ]);
    s.fireClose();
    expect(session.services.turnStop).toBeUndefined();
    await session.dispose();

    const old = scriptedAppServer({ userAgent: 'puppeteer/0.125.0' });
    const older = await createCodexSession({ cwd: '/x', transport: old.transport });
    expect(older.services.turnStop).toBeUndefined();
    await older.dispose();
  });

  it('keeps collaboration child notifications off the root reducer while publishing actor evidence', async () => {
    const s = scriptedAppServer();
    const session = await createCodexSession({ cwd: '/x', transport: s.transport });
    const projection = projectAgentEvents(session);
    const events: AgentEvent[] = [];
    const monitorBatches = projection.monitorBatches;
    session.events.onCandidate(({ event }) => events.push(event));

    const child = 'child-thread-1';
    s.deliver({
      jsonrpc: '2.0',
      method: 'thread/started',
      params: { thread: { id: child, parentThreadId: THREAD, status: { type: 'active' } } },
    });
    s.deliver({
      jsonrpc: '2.0',
      method: 'turn/started',
      params: { threadId: child, turn: { id: 'child-turn', status: 'inProgress' } },
    });
    s.deliver({
      jsonrpc: '2.0',
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: child,
        turnId: 'child-turn',
        tokenUsage: { total: { totalTokens: 90 }, last: { totalTokens: 45 }, modelContextWindow: 180 },
      },
    });
    await flush();

    expect(events.some((event) => event.type === 'turn:started' && event.turnId === 'child-turn')).toBe(false);
    expect(projection.state.activeTurn).toBeUndefined();
    expect(
      monitorBatches
        .flatMap(({ updates }) => updates)
        .some(
          (update) =>
            update.family === 'usage' && update.operation === 'upsert' && update.value.actor?.nativeSessionId === child,
        ),
    ).toBe(true);

    await expect(session.services.prompt.submit({ text: PROMPT })).resolves.toMatchObject({ status: 'confirmed' });
    expect(projection.state.lastAssistantMessage).toBe('pong');
    projection.dispose();
    await session.dispose();
  });

  it('observes and answers structured approval requests via the policy', async () => {
    const s = scriptedAppServer({
      onTurnStart: (emit, _id, params) => {
        const echoed = { ...userItem, clientId: params.clientUserMessageId };
        emit({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: THREAD, turn: { id: TURN } } });
        emit({ jsonrpc: '2.0', method: 'item/completed', params: { item: echoed, threadId: THREAD, turnId: TURN } });
        emit({ jsonrpc: '2.0', id: 999, method: 'execCommandApproval', params: { command: 'ls' } });
      },
    });
    const events: AgentEvent[] = [];
    const session = await createCodexSession({ cwd: '/x', transport: s.transport, onApproval: () => 'approved' });
    session.events.onCandidate((e) => events.push(e.event));

    await session.services.prompt.submit({ text: 'run ls' });
    await flush();

    // The permission names the tool it gates, as the command item does, not the request method.
    expect(events.some((e) => e.type === 'interaction:permission-requested' && e.tool === 'command')).toBe(true);
    expect(events.some((e) => e.type === 'interaction:permission-resolved' && e.outcome === 'allowed')).toBe(true);
    const resp = s.sent.find((m) => m.id === 999 && 'result' in m);
    expect(resp?.result).toEqual({ decision: 'approved' });
  });

  it('does not resolve or answer an in-flight approval after disposal', async () => {
    let resolveApproval!: (decision: 'approved') => void;
    const s = scriptedAppServer({
      onTurnStart: (emit, _id, params) => {
        const echoed = { ...userItem, clientId: params.clientUserMessageId };
        emit({ jsonrpc: '2.0', method: 'item/completed', params: { item: echoed, threadId: THREAD, turnId: TURN } });
        emit({ jsonrpc: '2.0', id: 999, method: 'execCommandApproval', params: { command: 'ls' } });
      },
    });
    const session = await createCodexSession({
      cwd: '/x',
      transport: s.transport,
      onApproval: () =>
        new Promise((resolve) => {
          resolveApproval = resolve;
        }),
    });
    const projection = projectAgentEvents(session);

    await session.services.prompt.submit({ text: 'run ls' });
    await flush();
    expect(projection.state.permissions.size).toBe(1);
    const lastSequence = projection.state.lastSequence;

    await session.dispose();
    resolveApproval('approved');
    await flush();

    expect(projection.state.lastSequence).toBe(lastSequence);
    expect(s.sent.some((message) => message.id === 999 && ('result' in message || 'error' in message))).toBe(false);
    projection.dispose();
  });

  it('rejects submitPrompt when turn/start errors (no uncertain)', async () => {
    const s = scriptedAppServer({ turnStartError: { code: -32000, message: 'busy' } });
    const session = await createCodexSession({ cwd: '/x', transport: s.transport });
    const receipt = await session.services.prompt.submit({ text: 'x' });
    expect(receipt).toEqual({ status: 'rejected', reason: 'busy' });
  });

  // The answers of probes/codex@0.166.0/provider-mismatch-results.json (findings C9): the error text is
  // Codex's own display string; only `data` is read.
  const PROVIDER_MISMATCH = {
    code: -32600,
    message: 'display text the adapter must not parse',
    data: { type: 'modelProviderMismatch', modelProvider: 'fake', currentModelProvider: 'other' },
  };

  it('rejects a prompt Codex refuses for its provider with what to change, read from the error data', async () => {
    const s = scriptedAppServer({ turnStartError: PROVIDER_MISMATCH });
    const session = await createCodexSession({ cwd: '/x', transport: s.transport });
    const receipt = await session.services.prompt.submit({ text: 'x' });
    expect(receipt).toEqual({
      status: 'rejected',
      reason: 'This Codex thread uses model provider "fake", but the configured provider is "other".',
    });
    await session.dispose();
  });

  it("refuses a resume Codex rejects for its provider as the adapter's launch refusal", async () => {
    const s = scriptedAppServer({ resumeError: PROVIDER_MISMATCH });
    const failure = await createCodexSession({ cwd: '/x', transport: s.transport, resume: THREAD }).catch(
      (error: unknown) => error,
    );
    expect(isAgentLaunchRefusedError(failure)).toBe(true);
    expect(failure).toMatchObject({ code: 'CODEX_MODEL_PROVIDER_MISMATCH' });
    expect(s.sent.filter((message) => message.method === 'thread/resume')).toHaveLength(1);
    expect(s.closed()).toBe(true);
  });

  it('does not claim confirmation when the exact client message echo is missing', async () => {
    const s = scriptedAppServer({ onTurnStart: () => undefined });
    const session = await createCodexSession({ cwd: '/x', transport: s.transport });
    const receipt = await session.services.prompt.submit({ text: 'x', confirmationTimeoutMs: 10 });
    expect(receipt).toEqual({
      status: 'uncertain',
      reason: expect.stringContaining('has not recorded it within 10ms'),
    });
    await session.dispose();
  });

  it('settles an in-flight prompt confirmation when the session is disposed', async () => {
    const s = scriptedAppServer({ onTurnStart: () => undefined });
    const session = await createCodexSession({ cwd: '/x', transport: s.transport });
    const pending = session.services.prompt.submit({ text: 'x', confirmationTimeoutMs: 10_000 });
    await flush();

    await session.dispose();

    await expect(pending).resolves.toEqual({
      status: 'uncertain',
      reason: 'codex session disposed before matching clientUserMessageId arrived',
    });
  });

  it('settles an in-flight prompt confirmation when the transport closes', async () => {
    const s = scriptedAppServer({ onTurnStart: () => undefined });
    const session = await createCodexSession({ cwd: '/x', transport: s.transport });
    const pending = session.services.prompt.submit({ text: 'x', confirmationTimeoutMs: 10_000 });
    await flush();

    s.fireClose({ code: 1, signal: null });

    await expect(pending).resolves.toEqual({
      status: 'uncertain',
      reason: 'app-server transport closed before matching clientUserMessageId arrived',
    });
    await session.dispose();
  });

  it('degrades monitor observation without claiming host-process death when the transport closes', async () => {
    const s = scriptedAppServer();
    const session = await createCodexSession({ cwd: '/x', transport: s.transport });
    const projection = projectAgentEvents(session);
    const events: AgentEvent[] = [];
    const monitorBatches = projection.monitorBatches;
    session.events.onCandidate((e) => events.push(e.event));
    s.fireClose();
    await flush();
    expect(session.observationLevel()).toBe('terminal-only');
    expect(projection.state.lifecycle).toBe('ready');
    expect(events.some((e) => e.type === 'process:exited' || e.type === 'session:exited')).toBe(false);
    expect(events.at(-1)).toEqual({
      type: 'adapter:native-event',
      adapter: 'codex',
      nativeType: 'app-server.transport.closed',
    });
    expect(monitorBatches.at(-1)).toMatchObject({
      readiness: 'degraded',
      completeness: 'unavailable',
      updates: [],
    });
    projection.dispose();
    await session.dispose();
  });
});

describe('structured Codex run briefing', () => {
  it.each([false, true])(
    'sends the briefing before turns, including legacy resume fallback (resume=%s)',
    async (resume) => {
      const server = scriptedAppServer({ gatedHistory: true });
      const briefing = {
        mcpServers: { field: { command: 'door', env: { TOKEN: 'secret' } } },
        allowTools: ['field/read'],
        instructions: 'role briefing',
      };
      const session = await createCodexSession({
        cwd: '/x',
        transport: server.transport,
        model: 'chosen',
        effort: 'high',
        ...(resume ? { resume: THREAD } : {}),
        ...briefing,
      });
      try {
        const calls = server.sent.filter((message) => message.method === (resume ? 'thread/resume' : 'thread/start'));
        expect(calls).toHaveLength(resume ? 2 : 1);
        for (const call of calls)
          expect(call.params).toMatchObject({
            model: 'chosen',
            developerInstructions: 'role briefing',
            config: {
              model_reasoning_effort: 'high',
              'mcp_servers.field': {
                command: 'door',
                env: { TOKEN: 'secret' },
                tools: { read: { approval_mode: 'approve' } },
              },
            },
          });
        expect(
          server.sent.some((message) => message.method === 'config/value/write' || message.method === 'turn/start'),
        ).toBe(false);
      } finally {
        await session.dispose();
      }
    },
  );

  it.each([
    ['another brief', 'the second brief', 1],
    ['the same brief', 'the first brief', 0],
    ['no brief', undefined, 0],
  ])('tells a resumed thread that heard one %s only when it changed', async (_, instructions, tellings) => {
    const rollout = join(await mkdtemp(join(tmpdir(), 'codex-heard-')), 'rollout.jsonl');
    const content = [{ type: 'input_text', text: 'the first brief' }];
    const context = { type: 'response_item', payload: { type: 'message', role: 'developer', content } };
    await writeFile(rollout, `${JSON.stringify(context)}\n{"type":"turn_context","payload":{}}\n`);
    const server = scriptedAppServer({ rollout });
    const session = await createCodexSession({
      cwd: '/x',
      transport: server.transport,
      resume: THREAD,
      ...(instructions === undefined ? {} : { instructions }),
    });
    const told = server.sent.filter((message) => message.method === 'thread/inject_items');
    expect(told).toHaveLength(tellings);
    for (const { params } of told) expect(params).toMatchObject({ threadId: THREAD, items: [{ role: 'developer' }] });
    await session.dispose();
  });
});
