import { describe, it, expect } from 'vitest';
import {
  createEnvelopeStamper,
  createInitialSessionState,
  reduceSessionState,
  safeParseAgentEvent,
  type AgentEvent,
  type SessionRuntimeState,
} from '@vibefield/puppeteer-core';
import { CodexNotificationNormalizer, type CodexServerNotification } from './pipeline.js';

// Real identifiers + payloads from the C1 live capture
// (packages/surface/vendors/codex/captures/codex@0.144.2/c1-appserver-capture.jsonl).
const THREAD = '019f5d86-423a-7083-ab79-2deb044599c1';
const TURN = '019f5d86-42e2-7a03-844c-0de529f5ae8d';
const USER_ITEM = '019f5d86-46ef-7db2-bde0-eac915e62d86';
const MSG = 'msg_03ea82984e64b11a016a5561de1a4c8198a0861b2e87ca80af';
const PROMPT = 'Reply with exactly the single word: pong. Do not run any commands or use any tools.';

const userItem = {
  type: 'userMessage',
  id: USER_ITEM,
  clientId: null,
  content: [{ type: 'text', text: PROMPT, text_elements: [] }],
};

/** The captured single-turn notification stream, in the order Codex emitted it. */
const CAPTURE: CodexServerNotification[] = [
  {
    method: 'thread/started',
    params: { thread: { id: THREAD, sessionId: THREAD, preview: '', name: null, status: { type: 'idle' } } },
  },
  { method: 'remoteControl/status/changed', params: { status: 'disabled' } }, // ambient
  { method: 'turn/started', params: { threadId: THREAD, turn: { id: TURN, status: 'inProgress' } } },
  { method: 'thread/status/changed', params: { threadId: THREAD, status: { type: 'active' } } }, // ambient
  { method: 'item/started', params: { item: userItem, threadId: THREAD, turnId: TURN } },
  { method: 'item/completed', params: { item: userItem, threadId: THREAD, turnId: TURN } },
  {
    method: 'item/started',
    params: {
      item: { type: 'agentMessage', id: MSG, text: '', phase: 'final_answer' },
      threadId: THREAD,
      turnId: TURN,
    },
  },
  { method: 'item/agentMessage/delta', params: { threadId: THREAD, turnId: TURN, itemId: MSG, delta: 'pong' } },
  {
    method: 'item/completed',
    params: {
      item: { type: 'agentMessage', id: MSG, text: 'pong', phase: 'final_answer' },
      threadId: THREAD,
      turnId: TURN,
    },
  },
  {
    method: 'thread/tokenUsage/updated',
    params: {
      threadId: THREAD,
      turnId: TURN,
      tokenUsage: {
        total: { totalTokens: 5_000_000 },
        last: { totalTokens: 50_000 },
        modelContextWindow: 200_000,
      },
    },
  },
  { method: 'account/rateLimits/updated', params: {} }, // ambient
  {
    method: 'turn/completed',
    params: { threadId: THREAD, turn: { id: TURN, status: 'completed', error: null, durationMs: 2480 } },
  },
];

function normalizeAll(caps: CodexServerNotification[]): AgentEvent[] {
  const n = new CodexNotificationNormalizer();
  return caps.flatMap((c) => n.normalize(c).events);
}

describe('CodexNotificationNormalizer', () => {
  it('maps a real single-turn app-server stream onto core events', () => {
    const events = normalizeAll(CAPTURE);

    const started = events.filter((e) => e.type === 'session:started');
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ nativeSessionId: THREAD });

    // turn:started is deferred to the userMessage so it carries id AND prompt,
    // and it is emitted exactly once (not duplicated by the defensive flush).
    const turnStarts = events.filter((e) => e.type === 'turn:started');
    expect(turnStarts).toHaveLength(1);
    expect(turnStarts[0]).toMatchObject({ turnId: TURN, prompt: PROMPT });

    // Streaming delta: accumulated text, not yet final.
    const deltas = events.filter((e) => e.type === 'conversation:assistant-message' && e.final === false);
    expect(deltas).toHaveLength(1);
    expect(deltas[0]).toMatchObject({ messageId: MSG, text: 'pong', displayOnly: false });

    // Authoritative final assistant message from item/completed.
    const finals = events.filter((e) => e.type === 'conversation:assistant-message' && e.final === true);
    expect(finals).toHaveLength(1);
    expect(finals[0]).toMatchObject({ messageId: MSG, turnId: TURN, text: 'pong' });

    const completed = events.filter((e) => e.type === 'turn:completed');
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ turnId: TURN });
  });

  it('maps current token usage, retains incomplete payloads, and drops pure infra', () => {
    const tokens = new CodexNotificationNormalizer().normalize(CAPTURE[9]!);
    expect(tokens.events).toEqual([{ type: 'context-window:updated', usedTokens: 50_000, capacityTokens: 200_000 }]);

    // The cumulative five-million total is deliberately ignored. An older
    // payload without current usage/window is retained, never treated as 0%.
    expect(
      new CodexNotificationNormalizer().normalize({
        method: 'thread/tokenUsage/updated',
        params: { tokenUsage: { total: { totalTokens: 5_000_000 } } },
      }).events,
    ).toEqual([{ type: 'adapter:native-event', adapter: 'codex', nativeType: 'thread/tokenUsage/updated' }]);
    expect(
      new CodexNotificationNormalizer().normalize({
        method: 'thread/tokenUsage/updated',
        params: { tokenUsage: { total: {}, last: { totalTokens: 10 }, modelContextWindow: null } },
      }).events,
    ).toEqual([{ type: 'context-window:invalidated', reason: 'provider-reset' }]);

    // pure infra/account/UI churn → dropped entirely.
    for (const m of [
      'remoteControl/status/changed',
      'thread/status/changed',
      'account/rateLimits/updated',
      'mcpServer/startupStatus/updated',
    ]) {
      expect(new CodexNotificationNormalizer().normalize({ method: m, params: {} }).events).toEqual([]);
    }
  });

  it('invalidates context after compaction and updates identity on model rerouting', () => {
    const n = new CodexNotificationNormalizer();
    expect(
      n.normalize({
        method: 'item/started',
        params: { threadId: THREAD, turnId: TURN, item: { type: 'contextCompaction', id: 'compact-1' } },
      }).events,
    ).toEqual([]);
    expect(
      n.normalize({
        method: 'item/completed',
        params: { threadId: THREAD, turnId: TURN, item: { type: 'contextCompaction', id: 'compact-1' } },
      }).events,
    ).toEqual([{ type: 'context-window:invalidated', reason: 'compacted' }]);
    // Kept for compatibility with older app-server streams.
    expect(n.normalize({ method: 'thread/compacted', params: {} }).events).toEqual([
      { type: 'context-window:invalidated', reason: 'compacted' },
    ]);
    expect(n.normalize({ method: 'model/rerouted', params: { toModel: 'gpt-5.6-sol' } }).events).toEqual([
      { type: 'model:updated', model: { id: 'gpt-5.6-sol' } },
      { type: 'context-window:invalidated', reason: 'model-changed' },
    ]);
  });

  it("takes a thread's name as the session's title, and never its preview", () => {
    const n = new CodexNotificationNormalizer();
    const started = (thread: Record<string, unknown>) =>
      n.normalize({ method: 'thread/started', params: { thread: { id: THREAD, ...thread } } }).events[0];
    expect(started({ name: ' invoices ', preview: 'please mend the invoice writer' })).toEqual({
      type: 'session:started',
      nativeSessionId: THREAD,
      title: 'invoices',
    });
    // An unnamed thread starts with no title: its preview is its first words.
    expect(started({ name: null, preview: 'please mend the invoice writer' })).toEqual({
      type: 'session:started',
      nativeSessionId: THREAD,
    });
    const renamed = (threadName: unknown) =>
      n.normalize({ method: 'thread/name/updated', params: { threadId: THREAD, threadName } }).events;
    expect(renamed('Split the invoice writer')).toEqual([
      { type: 'session:title-updated', title: 'Split the invoice writer' },
    ]);
    expect(renamed(null)).toEqual([{ type: 'session:title-updated', title: null }]);
    expect(renamed('   ')).toEqual([{ type: 'session:title-updated', title: null }]);
  });

  it('maps thread cwd/settings and resolves model card display names', () => {
    const n = new CodexNotificationNormalizer((id) => (id === 'gpt-5.6-sol' ? 'GPT-5.6-Codex' : undefined));
    expect(
      n.normalize({ method: 'thread/started', params: { thread: { id: THREAD, cwd: '/repo' } } }).events,
    ).toContainEqual({ type: 'environment:updated', currentCwd: '/repo' });
    expect(
      n.normalize({
        method: 'thread/settings/updated',
        params: { threadSettings: { cwd: '/repo/packages/app', model: 'gpt-5.6-sol', modelProvider: 'openai' } },
      }).events,
    ).toEqual([
      { type: 'environment:updated', currentCwd: '/repo/packages/app' },
      {
        type: 'model:updated',
        model: { id: 'gpt-5.6-sol', displayName: 'GPT-5.6-Codex', provider: 'openai' },
      },
    ]);
  });

  it('maps thread/closed to a terminal session event', () => {
    expect(
      new CodexNotificationNormalizer().normalize({ method: 'thread/closed', params: { threadId: THREAD } }).events,
    ).toEqual([{ type: 'session:exited', reason: 'thread-closed' }]);
  });

  it.each([
    [
      'the words that a voice passed on, without what Codex wraps them in',
      '<realtime_delegation>\n  <input>Is a &lt; b &amp;&amp; c?</input>\n' +
        '  <transcript_delta>user: Is a less than b</transcript_delta>\n</realtime_delegation>',
      'Is a < b && c?',
    ],
    [
      "nothing for Codex's own note at a call's end",
      '<realtime_delegation>\n  <source>transcript_tail_flush</source>\n  <input>The call ended.</input>\n' +
        '  <transcript_delta>user: Bye.</transcript_delta>\n</realtime_delegation>',
      undefined,
    ],
    [
      'typed words that name the wrapper, as they are',
      'What does <realtime_delegation><input>x</input> do?',
      'What does <realtime_delegation><input>x</input> do?',
    ],
  ])('gives as the prompt %s', (_, text, prompt) => {
    const n = new CodexNotificationNormalizer();
    n.normalize(CAPTURE[2]!); // turn/started
    const item = { type: 'userMessage', id: 'u1', content: [{ type: 'text', text }] };
    expect(
      n.normalize({ method: 'item/completed', params: { threadId: THREAD, turnId: TURN, item } }).events,
    ).toStrictEqual([{ type: 'turn:started', turnId: TURN, prompt }]);
  });

  it('surfaces the userMessage clientId for injection confirmation', () => {
    const n = new CodexNotificationNormalizer();
    n.normalize(CAPTURE[2]!); // turn/started
    const completed = n.normalize({
      method: 'item/completed',
      params: { item: { ...userItem, clientId: 'inj-42' }, threadId: THREAD, turnId: TURN },
    });
    expect(completed.userMessageClientId).toBe('inj-42');
  });

  it('maps reasoning presence and user-displayable summaries without copying raw thought text', () => {
    const n = new CodexNotificationNormalizer();
    const events = [
      ...n.normalize({
        method: 'item/started',
        params: { threadId: THREAD, turnId: TURN, item: { type: 'reasoning', id: 'r1', summary: [] } },
      }).events,
      ...n.normalize({
        method: 'item/reasoning/textDelta',
        params: { threadId: THREAD, turnId: TURN, itemId: 'r1', delta: 'private thought text' },
      }).events,
      ...n.normalize({
        method: 'item/reasoning/summaryTextDelta',
        params: { threadId: THREAD, turnId: TURN, itemId: 'r1', delta: 'Checked both approaches.' },
      }).events,
      ...n.normalize({
        method: 'item/completed',
        params: {
          threadId: THREAD,
          turnId: TURN,
          item: {
            type: 'reasoning',
            id: 'r1',
            content: ['private thought text'],
            summary: ['Checked both approaches.'],
          },
        },
      }).events,
    ];

    expect(events).toEqual([
      { type: 'reasoning:started', reasoningId: 'r1' },
      { type: 'reasoning:progress', reasoningId: 'r1' },
      { type: 'reasoning:summary', reasoningId: 'r1', text: 'Checked both approaches.', final: false },
      { type: 'reasoning:completed', reasoningId: 'r1' },
    ]);
    expect(JSON.stringify(events)).not.toContain('private thought text');
  });

  it('a failed turn normalizes to turn:failed with the error', () => {
    const n = new CodexNotificationNormalizer();
    n.normalize(CAPTURE[2]!); // turn/started
    const out = n.normalize({
      method: 'turn/completed',
      params: { threadId: THREAD, turn: { id: TURN, status: 'failed', error: { message: 'model error' } } },
    });
    // defensive turn:started flush (no userMessage) + turn:failed
    expect(out.events).toEqual([
      { type: 'turn:started', turnId: TURN, prompt: undefined },
      { type: 'turn:failed', turnId: TURN, error: 'model error' },
    ]);
  });

  it('an interrupted turn normalizes to turn:completed with the interrupted outcome', () => {
    const n = new CodexNotificationNormalizer();
    n.normalize(CAPTURE[2]!); // turn/started
    const out = n.normalize({
      method: 'turn/completed',
      params: { threadId: THREAD, turn: { id: TURN, status: 'interrupted', error: null } },
    });
    // The person's own stop ends the turn without a failure, typed as core's one interrupted outcome.
    expect(out.events).toEqual([
      { type: 'turn:started', turnId: TURN, prompt: undefined },
      { type: 'turn:completed', turnId: TURN, outcome: 'interrupted' },
    ]);
  });

  describe('what an interrupted turn left open', () => {
    const item = (method: 'item/started' | 'item/completed', value: Record<string, unknown>, turnId = TURN) => ({
      method,
      params: { threadId: THREAD, turnId, item: value },
    });
    const ended = (status: string, id = TURN) => ({
      method: 'turn/completed',
      params: { threadId: THREAD, turn: { id, items: [], itemsView: 'notLoaded', status, error: null } },
    });
    const mcp = {
      type: 'mcpToolCall',
      id: 'exec-mcp',
      server: 'slow',
      tool: 'hold',
      status: 'inProgress',
      arguments: {},
    };
    const command = { type: 'commandExecution', id: 'exec-cmd', command: 'sleep 60', status: 'inProgress' };

    it('closes a call Codex never ends, before the turn, in the words of a Claude interrupt', () => {
      // 0.179.0 sends an interrupted MCP call or web search no item/completed at all (findings C11).
      const events = normalizeAll([
        ...CAPTURE.slice(2, 6),
        item('item/started', mcp),
        item('item/started', { type: 'webSearch', id: 'exec-web', query: 'pong' }),
        ended('interrupted'),
      ]);
      const failed = { type: 'tool:failed', error: 'turn interrupted' };
      expect(events.slice(-3)).toEqual([
        expect.objectContaining({ ...failed, toolCallId: 'exec-mcp', tool: 'hold' }),
        expect.objectContaining({ ...failed, toolCallId: 'exec-web', tool: 'web_search' }),
        { type: 'turn:completed', turnId: TURN, outcome: 'interrupted' },
      ]);
      for (const event of events) expect(safeParseAgentEvent(event.type, event).success, event.type).toBe(true);
    });

    it('leaves a command open, which goes on running, until Codex says it ended', () => {
      const n = new CodexNotificationNormalizer();
      const events = (caps: CodexServerNotification[]) => caps.flatMap((c) => n.normalize(c).events);
      events([...CAPTURE.slice(2, 6), item('item/started', command)]);
      expect(events([ended('interrupted')])).toEqual([
        { type: 'turn:completed', turnId: TURN, outcome: 'interrupted' },
      ]);
      expect(
        events([item('item/completed', { ...command, status: 'completed', exitCode: 0, aggregatedOutput: 'ok\n' })]),
      ).toEqual([expect.objectContaining({ type: 'tool:completed', toolCallId: 'exec-cmd', output: 'ok\n' })]);
    });

    it("closes nothing a turn ended itself, another turn's call, or a turn that was not interrupted", () => {
      const interrupted = { type: 'turn:completed', turnId: TURN, outcome: 'interrupted' };
      const done = [item('item/started', mcp), item('item/completed', { ...mcp, status: 'completed', result: 'ok' })];
      expect(normalizeAll([...CAPTURE.slice(2, 6), ...done, ended('interrupted')]).at(-1)).toEqual(interrupted);
      expect(
        normalizeAll([...CAPTURE.slice(2, 6), ...done, ended('interrupted')]).filter((e) => e.type === 'tool:failed'),
      ).toEqual([]);
      const others = [item('item/started', mcp, 'turn-other'), ended('interrupted')];
      expect(normalizeAll([...CAPTURE.slice(2, 6), ...others]).filter((e) => e.type === 'tool:failed')).toEqual([]);
      const plain = [item('item/started', mcp), ended('completed'), ended('interrupted')];
      expect(normalizeAll([...CAPTURE.slice(2, 6), ...plain]).filter((e) => e.type === 'tool:failed')).toEqual([]);
    });
  });

  it('drives the core reducer to a coherent end state', () => {
    const n = new CodexNotificationNormalizer();
    const stamper = createEnvelopeStamper();
    let state: SessionRuntimeState = createInitialSessionState();
    for (const cap of CAPTURE) {
      for (const event of n.normalize(cap).events) {
        const envelope = stamper.next({
          sessionId: THREAD,
          nativeSessionId: THREAD,
          timestamp: '2026-07-13T17:08:30.000Z',
          monotonicTime: 0,
          source: 'native-hook',
          confidence: 'authoritative',
          event,
        });
        state = reduceSessionState(state, envelope);
      }
    }
    expect(state.lifecycle).toBe('ready');
    expect(state.activeTurn).toBeUndefined();
    expect(state.lastAssistantMessage).toBe('pong');
    expect(state.contextWindow?.usedPercent).toBe(25);
    expect(state.counters.unknownEvents).toBe(0);
  });
});
