import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  agentEventType,
  createInitialSessionState,
  reduceSessionState,
  type AgentEvent,
  type AgentEventEnvelope,
} from '@vibefield/puppeteer-core';
import { HermesGatewayNormalizer } from './pipeline.js';

/** The sanitized census stream (Surface evidence), one native JSON-RPC frame per line. */
function census(scenario: string, version = '0.21.5'): Record<string, unknown>[] {
  const path = fileURLToPath(
    new URL(`../../../surface/vendors/hermes/captures/hermes@${version}/${scenario}/rpc.jsonl`, import.meta.url),
  );
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((frame) => frame.direction !== 'client');
}

function serverRequest(id: string, method: string, params: Record<string, unknown>) {
  return { jsonrpc: '2.0', id, method, params: { session_id: 'abcd1234', ...params } };
}

function event(type: string, payload: Record<string, unknown> = {}, sessionId = 'abcd1234') {
  return { jsonrpc: '2.0', method: 'event', params: { type, session_id: sessionId, payload } };
}

/** Core's session reducer over these events, as the runtime would stamp them. */
function coreState(events: readonly AgentEvent[]) {
  let state = createInitialSessionState();
  events.forEach((item, index) => {
    state = reduceSessionState(state, {
      type: agentEventType(item),
      category: agentEventType(item).split(':')[0],
      sequence: index + 1,
      sessionId: 'runtime-session',
      timestamp: '2026-11-03T00:00:00.000Z',
      monotonicTime: index,
      source: 'native-protocol',
      confidence: 'authoritative',
      event: item,
    } as AgentEventEnvelope);
  });
  return state;
}

describe('HermesGatewayNormalizer', () => {
  it.each(['basic-turn', 'tool-success', 'interrupt'])(
    'replays Hermes 1.0.3 %s with the stamped turn id',
    (scenario) => {
      const normalizer = new HermesGatewayNormalizer();
      const frames = census(scenario, '1.0.3');
      const events = frames.flatMap((frame) => normalizer.normalize(frame).events);
      const start = events.find((item) => item.type === 'turn:started');
      expect(start?.turnId).toMatch(/^anon-/);
      expect(events.filter((item) => item.type.startsWith('turn:'))).toEqual([
        start,
        expect.objectContaining({
          type: 'turn:completed',
          turnId: start?.turnId,
          ...(scenario === 'interrupt' ? { outcome: 'interrupted' } : {}),
        }),
      ]);
      if (scenario === 'tool-success') expect(events.some((item) => item.type === 'tool:completed')).toBe(true);
    },
  );

  it('ignores re-sent 1.0 stream chunks while allowing the same offset in a new segment', () => {
    const normalizer = new HermesGatewayNormalizer();
    const start = event('message.start', { turn_id: 'turn-a' });
    const first = event('message.delta', { turn_id: 'turn-a', segment: 0, offset: 0, text: '🌍' });
    const events = [
      start,
      first,
      start,
      first,
      event('message.delta', { turn_id: 'turn-a', segment: 0, offset: 2, text: '!' }),
      event('message.delta', { turn_id: 'turn-a', text: null }),
      event('message.delta', { turn_id: 'turn-a', segment: 1, offset: 0, text: ' New' }),
      first,
      event('message.complete'),
      start,
      first,
    ].flatMap((frame) => normalizer.normalize(frame).events);
    expect(events.filter((item) => item.type === 'turn:started')).toEqual([{ type: 'turn:started', turnId: 'turn-a' }]);
    expect(events.filter((item) => item.type === 'conversation:assistant-message').map((item) => item.text)).toEqual([
      '🌍',
      '🌍!',
      '🌍! New',
      '🌍! New',
    ]);
  });

  it('appends only the unseen UTF-16 suffix of partially overlapping and extended replays', () => {
    const normalizer = new HermesGatewayNormalizer();
    const delta = (offset: number, text: string) =>
      event('message.delta', { turn_id: 'turn-b', segment: 0, offset, text });
    const events = [
      event('message.start', { turn_id: 'turn-b' }),
      delta(0, 'Hello'),
      delta(3, 'lo!'),
      delta(3, 'lo! 🌍'),
      delta(7, '🌍'),
      delta(7, '🌍!'),
      delta(0, 'Hello'),
      delta(10, '?'),
      event('message.complete'),
    ].flatMap((frame) => normalizer.normalize(frame).events);
    expect(events.filter((item) => item.type === 'conversation:assistant-message').map((item) => item.text)).toEqual([
      'Hello',
      'Hello!',
      'Hello! 🌍',
      'Hello! 🌍!',
      'Hello! 🌍!?',
      'Hello! 🌍!?',
    ]);
  });

  it('maps a no-tool turn without treating spinner text as reasoning', () => {
    const normalizer = new HermesGatewayNormalizer();
    normalizer.bindStoredSession('abcd1234', '20260812_132919_ae981b');
    const events = [
      event('gateway.ready'),
      event('session.info', {
        model: 'puppeteer-hermes-census',
        stored_session_id: '20260812_132919_ae981b',
        cwd: '/workspace',
        running: false,
      }),
      event('message.start'),
      event('thinking.delta', { text: '(⊙_⊙) pondering...' }),
      event('message.delta', { text: 'SURFACE_' }),
      event('message.delta', { text: 'HERMES_OK' }),
      event('reasoning.available', { text: 'SURFACE_HERMES_OK' }),
      event('message.complete', { text: 'SURFACE_HERMES_OK', status: 'complete' }),
    ].flatMap((frame) => normalizer.normalize(frame).events);

    expect(events.map((item) => item.type)).toEqual([
      'adapter:native-event',
      'session:started',
      'session:ready',
      'environment:updated',
      'model:updated',
      'turn:started',
      'adapter:native-event',
      'conversation:assistant-message',
      'conversation:assistant-message',
      'adapter:native-event',
      'conversation:assistant-message',
      'turn:completed',
    ]);
    expect(events.find((item) => item.type === 'session:started')).toMatchObject({
      nativeSessionId: '20260812_132919_ae981b',
    });
    expect(events.filter((item) => item.type === 'conversation:assistant-message').at(-1)).toMatchObject({
      text: 'SURFACE_HERMES_OK',
      final: true,
    });
    expect(events.some((item) => item.type.startsWith('reasoning:'))).toBe(false);
  });

  it('maps tools and settles native-TUI approvals without inventing their answer', () => {
    const normalizer = new HermesGatewayNormalizer();
    const success = [
      event('tool.start', { name: 'terminal', tool_id: 'call_1' }),
      event('tool.complete', { name: 'terminal', tool_id: 'call_1', result: { exit_code: 0, output: 'ok' } }),
    ].flatMap((frame) => normalizer.normalize(frame).events);
    expect(success).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'tool:requested', tool: 'terminal', toolCallId: 'call_1' }),
        expect.objectContaining({ type: 'tool:completed', toolCallId: 'call_1' }),
      ]),
    );

    const denied = new HermesGatewayNormalizer();
    const permission = denied.normalize(
      event('approval.request', { name: 'terminal', tool_id: 'call_rm', choices: ['once', 'deny'] }),
    ).events;
    expect(permission).toEqual([
      expect.objectContaining({
        type: 'interaction:permission-requested',
        requestId: 'call_rm',
        presentation: 'native-tui',
      }),
    ]);
    // The native TUI's answer never reaches the observer, but the gated tool finishing proves it was settled.
    expect(
      denied.normalize(
        event('tool.complete', { name: 'terminal', tool_id: 'call_rm', result: { status: 'blocked', exit_code: -1 } }),
      ).events,
    ).toEqual([
      expect.objectContaining({ type: 'tool:failed', toolCallId: 'call_rm' }),
      { type: 'interaction:permission-resolved', requestId: 'call_rm', outcome: 'unknown' },
    ]);
    expect(
      denied
        .normalize(event('tool.complete', { name: 'terminal', tool_id: 'call_rm', result: { status: 'blocked' } }))
        .events.some((item) => item.type === 'interaction:permission-resolved'),
    ).toBe(false);
  });

  it('settles a 0.20 approval still open when its turn completes', () => {
    const normalizer = new HermesGatewayNormalizer();
    normalizer.normalize(event('message.start'));
    normalizer.normalize(event('approval.request', { name: 'terminal', tool_id: 'call_rm' }));
    expect(
      normalizer
        .normalize(event('message.complete', { text: 'done', status: 'complete' }))
        .events.map((item) => (item.type === 'interaction:permission-resolved' ? item : item.type)),
    ).toEqual([
      'conversation:assistant-message',
      { type: 'interaction:permission-resolved', requestId: 'call_rm', outcome: 'unknown' },
      'turn:completed',
    ]);
  });

  it('acknowledges a created session without inventing a second start', () => {
    const normalizer = new HermesGatewayNormalizer();
    const first = normalizer.acknowledgeSession('20260812_132919_ae981b');
    expect(first.events).toEqual([
      { type: 'session:started', nativeSessionId: '20260812_132919_ae981b' },
      { type: 'session:ready' },
    ]);
    expect(normalizer.acknowledgeSession('20260812_132919_ae981b').events).toEqual([]);
    expect(
      normalizer.normalize(
        event('session.info', {
          model: 'puppeteer-hermes-census',
          stored_session_id: '20260812_132919_ae981b',
          cwd: '/workspace',
          running: false,
        }),
      ).events,
    ).toEqual([
      expect.objectContaining({ type: 'environment:updated', currentCwd: '/workspace' }),
      expect.objectContaining({ type: 'model:updated', model: { id: 'puppeteer-hermes-census' } }),
    ]);
  });

  it('ends an interrupted completion as an interrupted turn and keeps an error a failure', () => {
    const interrupted = new HermesGatewayNormalizer();
    interrupted.normalize(event('message.start'));
    const ended = interrupted.normalize(event('message.complete', { text: 'partial', status: 'interrupted' })).events;
    expect(ended).toEqual([
      expect.objectContaining({ type: 'conversation:assistant-message', final: true, text: 'partial' }),
      {
        type: 'turn:completed',
        turnId: 'hermes-turn-1',
        stopReason: 'interrupted',
        outcome: 'interrupted',
        lastAssistantMessage: 'partial',
      },
    ]);

    const failed = new HermesGatewayNormalizer();
    failed.normalize(event('message.start'));
    const errored = failed.normalize(event('message.complete', { text: 'partial', status: 'error' })).events;
    expect(errored).toEqual([
      expect.objectContaining({ type: 'conversation:assistant-message', final: true, text: 'partial' }),
      { type: 'turn:failed', turnId: 'hermes-turn-1', error: 'error' },
    ]);
  });

  it('ends the captured 0.21.5 interrupt turn without a failure', () => {
    const normalizer = new HermesGatewayNormalizer();
    const events = census('interrupt').flatMap((frame) => normalizer.normalize(frame).events);
    expect(events.filter((item) => item.type.startsWith('turn:'))).toEqual([
      { type: 'turn:started', turnId: 'hermes-turn-1' },
      expect.objectContaining({ type: 'turn:completed', turnId: 'hermes-turn-1', outcome: 'interrupted' }),
    ]);
  });

  it('uses the provider context gauge rather than cumulative token usage', () => {
    const normalizer = new HermesGatewayNormalizer();
    const events = normalizer.normalize(
      event('session.info', {
        model: 'model-a',
        usage: {
          total: 9_999,
          context_used: 250,
          context_max: 1_000,
          context_percent: 24.5,
        },
      }),
    ).events;

    expect(events).toContainEqual({
      type: 'context-window:updated',
      usedTokens: 250,
      capacityTokens: 1_000,
      usedPercentage: 24.5,
      percentageSource: 'provider',
      modelId: 'model-a',
    });
    expect(
      normalizer.normalize(event('session.info', { usage: { total: 10_100, context_max: 1_000 } })).events,
    ).not.toContainEqual(expect.objectContaining({ type: 'context-window:updated' }));
  });

  it('detects native option questions and cancellation without terminal parsing', () => {
    const normalizer = new HermesGatewayNormalizer();
    const request = event('clarify.request', {
      request_id: 'clarify-1',
      question: 'Which release lane?',
      choices: ['Canary', 'Stable'],
      multi_select: false,
    });

    expect(normalizer.normalize(request).events).toEqual([
      {
        type: 'interaction:question-requested',
        requestId: 'clarify-1',
        questions: [
          {
            id: 'clarify-1',
            prompt: 'Which release lane?',
            options: [{ label: 'Canary' }, { label: 'Stable' }],
            allowMultiple: false,
            allowFreeForm: true,
          },
        ],
      },
    ]);
    expect(normalizer.normalize(request).events).toEqual([]);
    expect(normalizer.normalize(event('clarify.expire', { request_id: 'clarify-1' })).events).toEqual([
      { type: 'interaction:question-resolved', requestId: 'clarify-1', outcome: 'cancelled' },
    ]);
    expect(normalizer.normalize(event('clarify.expire', { request_id: 'clarify-1' })).events).toEqual([]);
  });

  it('opens and settles a native-TUI permission from the 0.21.5 approval server request in the captured deny turn', () => {
    const normalizer = new HermesGatewayNormalizer();
    const frames = census('permission-deny');
    const approval = frames.find((frame) => frame.method === 'approval') as { params: { request_id: string } };
    const started = frames.find((frame) => (frame.params as { type?: string } | undefined)?.type === 'tool.start') as {
      params: { payload: { tool_id: string } };
    };
    const events = frames.flatMap((frame) => normalizer.normalize(frame).events);

    expect(events.filter((item) => item.type.startsWith('interaction:'))).toEqual([
      {
        type: 'interaction:permission-requested',
        requestId: approval.params.request_id,
        toolCallId: started.params.payload.tool_id,
        tool: 'terminal',
        presentation: 'native-tui',
      },
      { type: 'interaction:permission-resolved', requestId: approval.params.request_id, outcome: 'unknown' },
    ]);
    const types = events.map((item) => item.type);
    expect(types.indexOf('tool:requested')).toBeLessThan(types.indexOf('interaction:permission-requested'));
    expect(types.indexOf('interaction:permission-requested')).toBeLessThan(types.indexOf('tool:failed'));
    expect(types.indexOf('tool:failed')).toBeLessThan(types.indexOf('interaction:permission-resolved'));
    expect(types.indexOf('interaction:permission-resolved')).toBeLessThan(types.indexOf('turn:completed'));

    // Core state agrees with the monitor: the approval is not left pending, and exit reports no orphan.
    const settled = coreState(events);
    expect([...settled.permissions.keys()]).toEqual([]);
    const exited = coreState([...events, { type: 'session:exited', reason: 'exit' }]);
    expect(exited.diagnostics.map((diagnostic) => diagnostic.code)).not.toContain('permissions-orphaned-on-exit');
  });

  it('settles a server-request permission on its tool, its turn, or a withdrawal, exactly once', () => {
    const normalizer = new HermesGatewayNormalizer();
    normalizer.normalize(event('message.start'));
    normalizer.normalize(event('tool.start', { name: 'terminal', tool_id: 'call-x' }));
    expect(
      normalizer.normalize(serverRequest('srq-00000000000d', 'approval', { request_id: 'approval-x' })).events,
    ).toEqual([
      {
        type: 'interaction:permission-requested',
        requestId: 'approval-x',
        toolCallId: 'call-x',
        tool: 'terminal',
        presentation: 'native-tui',
      },
    ]);
    expect(
      normalizer.normalize(event('tool.complete', { name: 'terminal', tool_id: 'call-x', result: { exit_code: 0 } }))
        .events,
    ).toEqual([
      expect.objectContaining({ type: 'tool:completed', toolCallId: 'call-x' }),
      { type: 'interaction:permission-resolved', requestId: 'approval-x', outcome: 'unknown' },
    ]);
    expect(
      normalizer.normalize(event('request.cancel', { id: 'srq-00000000000d', method: 'approval', reason: 'timeout' })),
    ).toMatchObject({ disposition: 'retained-native' });

    // No tool in flight: the approval is uncorrelated and the turn's completion settles it.
    normalizer.normalize(serverRequest('srq-00000000000e', 'approval', { request_id: 'approval-y' }));
    expect(
      normalizer
        .normalize(event('message.complete', { text: 'done', status: 'complete' }))
        .events.filter((item) => item.type === 'interaction:permission-resolved'),
    ).toEqual([{ type: 'interaction:permission-resolved', requestId: 'approval-y', outcome: 'unknown' }]);
  });

  it('closes a server-request permission when Hermes withdraws it', () => {
    const normalizer = new HermesGatewayNormalizer();
    const request = serverRequest('srq-0123456789ab', 'approval', {
      request_id: 'approval-1',
      command: 'rm -rf ./scratch',
      choices: ['once', 'session', 'always', 'deny'],
    });
    expect(normalizer.normalize(request).events).toHaveLength(1);
    expect(normalizer.normalize(request).events).toEqual([]);
    expect(
      normalizer.normalize(event('request.cancel', { id: 'srq-0123456789ab', method: 'approval', reason: 'timeout' }))
        .events,
    ).toEqual([{ type: 'interaction:permission-resolved', requestId: 'approval-1', outcome: 'dismissed' }]);
    expect(
      normalizer.normalize(event('request.cancel', { id: 'srq-0123456789ab', method: 'approval', reason: 'timeout' })),
    ).toMatchObject({
      disposition: 'retained-native',
      events: [{ type: 'adapter:native-event', nativeType: 'request.cancel' }],
    });
  });

  it('asks single and batch 0.21.5 clarify server requests and cancels them by srq id', () => {
    const normalizer = new HermesGatewayNormalizer();
    expect(
      normalizer.normalize(
        serverRequest('srq-00000000000a', 'clarify', {
          question: 'Which release lane?',
          choices: ['Canary', 'Stable'],
        }),
      ).events,
    ).toEqual([
      {
        type: 'interaction:question-requested',
        requestId: 'srq-00000000000a',
        questions: [
          {
            prompt: 'Which release lane?',
            options: [{ label: 'Canary' }, { label: 'Stable' }],
            allowMultiple: false,
            allowFreeForm: true,
          },
        ],
      },
    ]);
    expect(
      normalizer.normalize(
        serverRequest('srq-00000000000b', 'clarify', {
          questions: [
            { qid: 'q1', question: 'Name?', multi_select: false },
            { qid: 'q2', question: 'Targets?', choices: ['a', 'b'], multi_select: true },
          ],
        }),
      ).events,
    ).toEqual([
      expect.objectContaining({
        requestId: 'srq-00000000000b',
        questions: [
          expect.objectContaining({ id: 'q1', prompt: 'Name?', allowMultiple: false }),
          expect.objectContaining({ id: 'q2', prompt: 'Targets?', allowMultiple: true }),
        ],
      }),
    ]);
    expect(
      normalizer.normalize(
        event('request.cancel', { id: 'srq-00000000000a', method: 'clarify', reason: 'interrupted' }),
      ).events,
    ).toEqual([{ type: 'interaction:question-resolved', requestId: 'srq-00000000000a', outcome: 'cancelled' }]);
  });

  it.each([
    ['permission-deny', 'interaction:permission-resolved', 'unknown'],
    ['clarify-answer', 'interaction:question-resolved', 'answered'],
    ['clarify-interrupt', 'interaction:question-resolved', 'cancelled'],
  ])('replays the captured attached-TUI %s interaction exactly once', (scenario, type, outcome) => {
    const capture = JSON.parse(
      readFileSync(new URL(`../test-support/fixtures/native-interactions/${scenario}.json`, import.meta.url), 'utf8'),
    ) as { frames: unknown[]; artifactSha256: string };
    const identity = readFileSync(
      new URL('../test-support/fixtures/native-interactions/installed-console.json', import.meta.url),
    );
    expect(capture.artifactSha256).toBe(`sha256:${createHash('sha256').update(identity).digest('hex')}`);
    const normalizer = new HermesGatewayNormalizer();
    const events = capture.frames.flatMap((frame) => normalizer.normalize(frame).events);
    expect(events.filter((event) => event.type === type)).toEqual([expect.objectContaining({ type, outcome })]);
  });

  it.each([
    [{ question: 'Which lane?', user_response: 'Alpha' }, 'answered'],
    [{ question: 'Which lane?', user_response: '' }, 'cancelled'],
    [{ responses: [{ user_response: 'Alpha' }, { user_response: ['Beta'] }] }, 'answered'],
    [{ responses: [{ user_response: 'Alpha' }, { user_response: '' }], timed_out: true }, 'cancelled'],
    [{ error: 'Failed to get user input' }, 'failed'],
    [{ future_result: true }, 'superseded'],
  ] as const)('settles native-TUI clarify from the correlated tool result %j', (result, outcome) => {
    const normalizer = new HermesGatewayNormalizer();
    normalizer.normalize(event('tool.start', { tool_id: 'call_live_interaction', name: 'clarify' }));
    const request = serverRequest('srq-132e495e0384', 'clarify', {
      question: 'Which lane?',
      choices: ['Alpha', 'Beta'],
    });
    normalizer.normalize(request);
    const completed = normalizer.normalize(
      event('tool.complete', { tool_id: 'call_live_interaction', name: 'clarify', result }),
    );
    expect(completed.events.filter((item) => item.type === 'interaction:question-resolved')).toEqual([
      { type: 'interaction:question-resolved', requestId: 'srq-132e495e0384', outcome },
    ]);
    expect(normalizer.normalize(request).events).toEqual([]);
    expect(
      normalizer
        .normalize(event('message.complete', { text: 'done', status: 'complete' }))
        .events.filter((item) => item.type === 'interaction:question-resolved'),
    ).toEqual([]);
  });

  it('keeps cancellation authoritative when the interrupted clarify tool later finishes', () => {
    const normalizer = new HermesGatewayNormalizer();
    normalizer.normalize(event('tool.start', { tool_id: 'call_live_interaction', name: 'clarify' }));
    normalizer.normalize(serverRequest('srq-e2eb57192efa', 'clarify', { question: 'Which lane?' }));
    expect(
      normalizer.normalize(
        event('request.cancel', { id: 'srq-e2eb57192efa', method: 'clarify', reason: 'interrupted' }),
      ).events,
    ).toEqual([{ type: 'interaction:question-resolved', requestId: 'srq-e2eb57192efa', outcome: 'cancelled' }]);
    expect(
      normalizer
        .normalize(
          event('tool.complete', { tool_id: 'call_live_interaction', name: 'clarify', result: { user_response: '' } }),
        )
        .events.filter((item) => item.type === 'interaction:question-resolved'),
    ).toEqual([]);
  });

  it('does not attribute an ambiguous question to an unrelated completed tool', () => {
    const normalizer = new HermesGatewayNormalizer();
    for (const tool_id of ['clarify-a', 'clarify-b'])
      normalizer.normalize(event('tool.start', { tool_id, name: 'clarify' }));
    normalizer.normalize(serverRequest('srq-00000000000f', 'clarify', { question: 'Which lane?' }));
    expect(
      normalizer
        .normalize(
          event('tool.complete', { tool_id: 'clarify-b', name: 'clarify', result: { user_response: 'Alpha' } }),
        )
        .events.filter((item) => item.type === 'interaction:question-resolved'),
    ).toEqual([]);
    expect(
      normalizer
        .normalize(event('message.complete', { text: 'done', status: 'complete' }))
        .events.filter((item) => item.type === 'interaction:question-resolved'),
    ).toEqual([{ type: 'interaction:question-resolved', requestId: 'srq-00000000000f', outcome: 'superseded' }]);
  });

  it('retains server requests it does not interpret as native events', () => {
    const normalizer = new HermesGatewayNormalizer();
    expect(normalizer.normalize(serverRequest('srq-00000000000c', 'sudo', {}))).toMatchObject({
      disposition: 'retained-native',
      events: [{ type: 'adapter:native-event', adapter: 'hermes', nativeType: 'sudo' }],
    });
  });
});
