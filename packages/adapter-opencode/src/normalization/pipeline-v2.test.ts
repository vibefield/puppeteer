import { describe, expect, it } from 'vitest';
import { safeParseAgentEvent } from '@vibefield/puppeteer-core';
import { OpenCodeV2Normalizer } from './pipeline-v2.js';

function normalizer() {
  const state = new OpenCodeV2Normalizer('ses_root', 100_000);
  let seq = 0;
  const apply = (type: string, properties: Record<string, unknown> = {}) => {
    const entries = state.normalize({ type, id: 'evt_' + seq++, properties: { sessionID: 'ses_root', ...properties } });
    const events = entries.map(({ event }) => event);
    for (const event of events) expect(safeParseAgentEvent(event.type, event).success).toBe(true);
    return events;
  };
  return { state, apply };
}

describe('OpenCode 2.5.1 native execution and interaction records', () => {
  it('separates sessions, correlates a multi-step turn, and uses authoritative final text', () => {
    const { apply } = normalizer();
    apply('session.inbox.enqueued', { inboxID: 'msg_prompt', item: { type: 'user' } });
    expect(apply('session.execution.started', { sessionID: 'ses_unrelated' })).toEqual([]);
    apply('session.execution.started');
    expect(apply('session.inbox.delivered', { inboxID: 'msg_prompt' })).toEqual([
      { type: 'turn:started', turnId: 'msg_prompt' },
    ]);
    apply('session.step.started', { model: { providerID: 'test', id: 'test-model' } });
    apply('session.tool.input.started', { id: 'call_1', name: 'read' });
    expect(apply('session.tool.called', { id: 'call_1', input: { path: 'example.txt' } })).toMatchObject([
      { type: 'tool:started', tool: 'read' },
    ]);
    expect(apply('session.tool.success', { id: 'call_1', content: [] })).toMatchObject([
      { type: 'tool:completed', tool: 'read' },
    ]);
    const step = apply('session.step.ended', {
      assistantMessageID: 'msg_step',
      finish: 'tool-calls',
      tokens: { input: 11, output: 7, cache: { read: 0, write: 0 } },
    });
    expect(step).toContainEqual(expect.objectContaining({ type: 'context-window:updated', usedTokens: 18 }));
    expect(step).toContainEqual(expect.objectContaining({ type: 'usage:tokens-used', deltaTokens: 18 }));
    expect(step.some((event) => event.type === 'turn:completed')).toBe(false);
    const part = { assistantMessageID: 'msg_result', ordinal: 0 };
    apply('session.step.started');
    apply('session.text.delta', { ...part, delta: 'h' });
    expect(apply('session.text.delta', { ...part, delta: 'i' })).toMatchObject([{ text: 'hi', final: false }]);
    expect(apply('session.text.ended', { ...part, text: 'hello' })).toMatchObject([{ text: 'hello', final: true }]);
    expect(apply('session.future')).toMatchObject([{ type: 'adapter:native-event', nativeType: 'session.future' }]);
    expect(apply('session.execution.succeeded')).toMatchObject([
      { type: 'turn:completed', turnId: 'msg_prompt', lastAssistantMessage: 'hello' },
    ]);
    expect(apply('session.execution.succeeded')).toEqual([]);
  });

  it('groups steering and two queued deliveries into one execution in both live and recovered history', () => {
    const { state, apply } = normalizer();
    const enqueue = (inboxID: string, delivery = 'steer') =>
      apply('session.inbox.enqueued', { inboxID, item: { type: 'user', delivery } });
    const deliver = (inboxID: string) => apply('session.inbox.delivered', { inboxID });
    enqueue('msg_a');
    apply('session.execution.started');
    expect(deliver('msg_a')).toEqual([{ type: 'turn:started', turnId: 'msg_a' }]);
    enqueue('msg_b');
    enqueue('msg_c', 'queue');
    enqueue('msg_d', 'queue');
    for (const id of ['msg_b', 'msg_c', 'msg_d']) {
      expect(deliver(id).some((event) => event.type === 'turn:started')).toBe(false);
    }
    const snapshot = {
      context: [
        ...['msg_a', 'msg_b', 'msg_c', 'msg_d'].map((id) => ({ type: 'user', id })),
        { type: 'idle', outcome: 'succeeded' },
      ],
      permissions: [],
      forms: [],
    };
    expect(state.reconcile(snapshot).map(({ event }) => event)).toMatchObject([
      { type: 'turn:completed', turnId: 'msg_a' },
    ]);
    expect(apply('session.execution.succeeded')).toEqual([]);
    expect(
      normalizer()
        .state.reconcile(snapshot)
        .map(({ event }) => event),
    ).toMatchObject([
      { type: 'turn:started', turnId: 'msg_a' },
      { type: 'turn:completed', turnId: 'msg_a' },
    ]);
    // An execution without an inbox item cannot inherit any of the previous deliveries.
    expect(apply('session.execution.started')).toEqual([]);
    const next = apply('session.execution.interrupted');
    expect(next).toMatchObject([
      { type: 'turn:started', turnId: expect.stringMatching(/^evt_/) },
      { type: 'turn:completed', turnId: expect.stringMatching(/^evt_/) },
    ]);
  });

  it('uses actual delivery order when queued messages start separate executions', () => {
    const { apply } = normalizer();
    const ids = ['msg_queue_1', 'msg_queue_2'];
    for (const inboxID of ids) apply('session.inbox.enqueued', { inboxID, item: { type: 'user', delivery: 'queue' } });
    for (const inboxID of ids) {
      apply('session.execution.started');
      expect(apply('session.inbox.delivered', { inboxID })).toEqual([{ type: 'turn:started', turnId: inboxID }]);
      expect(apply('session.execution.succeeded')).toMatchObject([{ type: 'turn:completed', turnId: inboxID }]);
    }
  });

  it.each(['completed', 'error'])('reconciles a running tool to %s and ignores its late live result', (status) => {
    const { state, apply } = normalizer();
    apply('session.execution.started');
    apply('session.inbox.delivered', { inboxID: 'msg_a' });
    const call = { id: 'call_1', name: 'read' };
    const input = { path: 'example.txt' };
    const content = [{ type: 'text', text: 'Example.' }];
    const error = { message: 'read failed' };
    apply('session.tool.input.started', call);
    expect(apply('session.tool.called', { id: call.id, input })).toMatchObject([{ type: 'tool:started' }]);
    const snapshot = {
      context: [
        { type: 'user', id: 'msg_a' },
        {
          type: 'assistant',
          id: 'msg_out',
          content: [
            { type: 'tool', ...call, state: { status, input, ...(status === 'error' ? { error } : { content }) } },
          ],
        },
        { type: 'user', id: 'msg_steer' },
        { type: 'idle', outcome: 'succeeded' },
      ],
      permissions: [],
      forms: [],
    };
    const replay = state.reconcile(snapshot);
    expect(replay.map(({ event }) => event)).toMatchObject([
      {
        toolCallId: call.id,
        tool: call.name,
        ...(status === 'error'
          ? { type: 'tool:failed', error: error.message }
          : { type: 'tool:completed', output: content }),
      },
      { type: 'turn:completed', turnId: 'msg_a' },
    ]);
    expect(replay.every((entry) => entry.replay && entry.turnId === 'msg_a')).toBe(true);
    expect(state.reconcile(snapshot)).toEqual([]);
    expect(
      apply(status === 'error' ? 'session.tool.failed' : 'session.tool.success', { id: call.id, content, error }),
    ).toEqual([]);
  });

  it('recovers a running tool and its name before the live completion', () => {
    const { state, apply } = normalizer();
    const item = { type: 'tool', id: 'call_1', name: 'read', state: { status: 'running', input: {}, metadata: {} } };
    const snapshot = {
      context: [
        { type: 'user', id: 'msg_a' },
        { type: 'assistant', id: 'msg_assistant', content: [item] },
      ],
      permissions: [],
      forms: [],
    };
    expect(state.reconcile(snapshot).map(({ event }) => event.type)).toEqual(['turn:started', 'tool:started']);
    expect(state.reconcile(snapshot)).toEqual([]);
    expect(apply('session.tool.success', { id: item.id, content: [] })).toMatchObject([
      { type: 'tool:completed', tool: 'read', toolCallId: item.id },
    ]);
  });

  it('clears only interactions missing from the session snapshot after reconnect', () => {
    const { state, apply } = normalizer();
    const form = { id: 'frm_a', sessionID: 'ses_root', title: 'Name', fields: [{ type: 'string', key: 'name' }] };
    const permission = { sessionID: 'ses_root', id: 'per_a', action: 'read' };
    apply('permission.asked', permission);
    apply('form.created', { form });
    expect(state.reconcile({ context: [], permissions: [permission], forms: [form] })).toEqual([]);
    const cleared = state.reconcile({ context: [], permissions: [], forms: [] });
    expect(cleared.map(({ event }) => event)).toEqual([
      { type: 'interaction:permission-resolved', requestId: 'per_a', outcome: 'unknown' },
      { type: 'interaction:question-resolved', requestId: 'frm_a', outcome: 'superseded' },
    ]);
    expect(cleared.every(({ replay }) => replay)).toBe(true);
    expect(state.reconcile({ context: [], permissions: [], forms: [] })).toEqual([]);
    expect(apply('permission.replied', { requestID: 'per_a', reply: 'once' })).toEqual([]);
    expect(apply('form.replied', { id: 'frm_a' })).toEqual([]);
  });

  it('keeps consecutive executions distinct when a disconnect spans two turns', () => {
    const { state, apply } = normalizer();
    apply('session.inbox.enqueued', { inboxID: 'msg_a', item: { type: 'user' } });
    apply('session.execution.started');
    apply('session.inbox.delivered', { inboxID: 'msg_a' });
    const snapshot = {
      context: [
        { type: 'user', id: 'msg_a' },
        { type: 'idle', outcome: 'interrupted' },
        { type: 'user', id: 'msg_b' },
        { type: 'assistant', id: 'msg_reply', content: [{ type: 'text', text: 'second reply' }] },
        { type: 'idle', outcome: 'succeeded' },
      ],
      permissions: [],
      forms: [],
    };
    expect(state.reconcile(snapshot).map(({ event }) => event)).toMatchObject([
      { type: 'turn:completed', turnId: 'msg_a', outcome: 'interrupted' },
      { type: 'turn:started', turnId: 'msg_b' },
      { type: 'conversation:assistant-message', turnId: 'msg_b', text: 'second reply' },
      { type: 'turn:completed', turnId: 'msg_b', lastAssistantMessage: 'second reply' },
    ]);
    expect(state.reconcile(snapshot)).toEqual([]);
  });

  it('recovers completed history once and observes permission and form lifecycles', () => {
    const { apply, state } = normalizer();
    const snapshot = {
      context: [
        { type: 'user', id: 'msg_in' },
        { type: 'assistant', id: 'msg_out', content: [{ type: 'text', text: 'OK' }], time: { completed: 34 } },
        { type: 'idle', outcome: 'succeeded' },
      ],
      permissions: [],
      forms: [],
    };
    const recovered = state.reconcile(snapshot);
    expect(recovered.map((entry) => entry.event.type)).toEqual([
      'turn:started',
      'conversation:assistant-message',
      'turn:completed',
    ]);
    expect(recovered.every((entry) => entry.replay)).toBe(true);
    expect(state.reconcile(snapshot)).toEqual([]);
    expect(apply('permission.asked', { id: 'per_one', action: 'read', resources: ['test'] })).toMatchObject([
      { type: 'interaction:permission-requested', requestId: 'per_one', tool: 'read' },
    ]);
    expect(apply('permission.replied', { requestID: 'per_one', reply: 'once' })).toMatchObject([
      { type: 'interaction:permission-resolved', outcome: 'allowed' },
    ]);
    const form = {
      id: 'frm_one',
      sessionID: 'ses_root',
      title: 'Example',
      fields: [{ type: 'string', title: 'Name', key: 'name' }],
    };
    expect(apply('form.created', { form })).toMatchObject([
      { type: 'interaction:question-requested', requestId: 'frm_one', questions: [{ prompt: 'Name' }] },
    ]);
    expect(apply('form.cancelled', { id: 'frm_one' })).toMatchObject([
      { type: 'interaction:question-resolved', outcome: 'cancelled' },
    ]);
  });
});
