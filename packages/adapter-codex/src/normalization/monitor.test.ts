import { describe, expect, it } from 'vitest';
import type { AdapterMonitorObservationBatch, MonitorFamilyUpdate } from '@vibefield/puppeteer-core/monitor-spi';
import {
  createMonitorAccumulatorState,
  projectAgentMonitorState,
  reduceMonitorAccumulator,
} from '@vibefield/puppeteer-core/monitor-spi';
import { CodexMonitorEvidence } from './monitor.js';
import { CodexNotificationNormalizer } from './pipeline.js';

const THREAD = 'a11a5ed0-838b-4c6d-b976-2f0ffe968c93';
const CHILD = 'a11a5ed0-child-4c6d-b976-2f0ffe968c93';
const T0 = '2026-08-16T12:00:00.000Z';

function family(batch: AdapterMonitorObservationBatch, name: MonitorFamilyUpdate['family']) {
  return batch.updates.filter((update) => update.family === name);
}

function project(batches: AdapterMonitorObservationBatch[], asOf: string) {
  let state = createMonitorAccumulatorState({
    runtimeRunId: 'run-codex',
    runtimeEpoch: 1,
    executionMode: 'native-tui',
    observationLevel: 'structured',
    allocatedAt: T0,
    providerId: 'codex',
  });
  for (const batch of batches) {
    if (!batch) continue;
    state = reduceMonitorAccumulator(state, {
      ...batch,
      kind: 'semantic',
      runtimeRunId: 'run-codex',
      runtimeEpoch: 1,
    }).state;
  }
  return projectAgentMonitorState(state, { asOf });
}

describe('CodexMonitorEvidence', () => {
  it('enriches only current model claims and releases the one-shot catalog buffer', () => {
    const names = new Map<string, string>();
    const evidence = new CodexMonitorEvidence({
      nativeSessionId: () => THREAD,
      modelDisplayName: (id) => names.get(id),
      pendingModelCatalog: true,
    });
    evidence.bootstrapResponseBatch({ thread: { id: THREAD }, model: 'a' }, T0, 'thread/start', {}, true);
    evidence.notificationBatch({ method: 'thread/settings/updated', params: { threadId: THREAD, model: 'b' } }, T0);
    names.set('a', 'Old model');
    names.set('b', 'Current model');
    const batch = evidence.modelCatalogBatch(T0)!;
    expect(batch.phase).toBe('correction');
    expect(batch.updates).toEqual([
      {
        family: 'model',
        operation: 'upsert',
        key: 'observed',
        value: { kind: 'model', intent: 'observed', providerModelId: 'b', displayName: 'Current model' },
      },
    ]);
    expect(evidence.modelCatalogBatch(T0)).toBeNull();
    const immediate = new CodexMonitorEvidence({
      nativeSessionId: () => THREAD,
      modelDisplayName: (id) => names.get(id),
    });
    immediate.bootstrapResponseBatch({ thread: { id: THREAD }, model: 'b' }, T0, 'thread/start');
    expect(immediate.modelCatalogBatch(T0)).toBeNull();
  });

  it('keeps a model round-trip ambiguous and clears a reverted service tier', () => {
    const evidence = new CodexMonitorEvidence({ nativeSessionId: () => THREAD });
    evidence.bootstrapResponseBatch(
      { thread: { id: THREAD, modelProvider: 'openai' }, model: 'gpt-5.4', serviceTier: 'priority' },
      T0,
      'thread/start',
      {},
      true,
    );
    const settings = (model: string, serviceTier: string | null) =>
      evidence.notificationBatch(
        {
          method: 'thread/settings/updated',
          params: { threadId: THREAD, model, serviceTier },
        },
        T0,
      );
    const sample = (multiple: number) =>
      evidence.notificationBatch(
        {
          method: 'thread/tokenUsage/updated',
          params: {
            threadId: THREAD,
            tokenUsage: {
              total: {
                totalTokens: 15 * multiple,
                inputTokens: 10 * multiple,
                cachedInputTokens: 0,
                outputTokens: 5 * multiple,
              },
              last: { totalTokens: 15, inputTokens: 10, cachedInputTokens: 0, outputTokens: 5 },
            },
          },
        },
        T0,
      )!;
    sample(1);
    settings('gpt-5.4-mini', 'priority');
    settings('gpt-5.4', 'priority');
    expect(family(sample(2), 'usage')).toMatchObject([{ value: { pricing: { gap: 'model-change' } } }]);
    settings('gpt-5.4', null);
    sample(3); // Establish the new interval after the tier transition.
    const priced = family(sample(4), 'usage')[0];
    if (priced?.operation !== 'upsert' || priced.family !== 'usage') throw new Error('missing usage');
    expect(priced.value.pricing).toMatchObject({ modelId: 'gpt-5.4', inputTokens: 10, outputTokens: 5 });
    expect(priced.value.pricing?.serviceTier).toBeUndefined();
  });
  it('prices the first request only for a proven newly created thread and ignores duplicate counters', () => {
    const evidence = new CodexMonitorEvidence({ nativeSessionId: () => THREAD });
    evidence.bootstrapResponseBatch(
      { thread: { id: THREAD, modelProvider: 'openai' }, model: 'gpt-5.4' },
      T0,
      'thread/start',
      {},
      true,
    );
    const notification = {
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: THREAD,
        tokenUsage: {
          total: { totalTokens: 15, inputTokens: 10, cachedInputTokens: 4, outputTokens: 5, reasoningOutputTokens: 3 },
          last: { totalTokens: 15, inputTokens: 10, cachedInputTokens: 4, outputTokens: 5, reasoningOutputTokens: 3 },
        },
      },
    };
    const first = evidence.notificationBatch(notification, T0)!;
    expect(family(first, 'usage')).toMatchObject([
      {
        value: {
          origin: 'protocol',
          pricing: {
            providerId: 'openai',
            modelId: 'gpt-5.4',
            inputTokens: 6,
            cacheReadTokens: 4,
            outputTokens: 5,
            contextTokens: 10,
          },
        },
      },
    ]);
    expect(evidence.notificationBatch(notification, T0)).toBeNull();
    const resumed = new CodexMonitorEvidence({ nativeSessionId: () => THREAD });
    resumed.bootstrapResponseBatch(
      { thread: { id: THREAD, modelProvider: 'openai' }, model: 'gpt-5.4' },
      T0,
      'thread/resume',
    );
    const resumedUsage = family(resumed.notificationBatch(notification, T0)!, 'usage');
    const keys = (updates: MonitorFamilyUpdate[]) =>
      updates.map((update) => (update.operation === 'upsert' ? update.key : undefined));
    expect(keys(resumedUsage)).not.toEqual(keys(family(first, 'usage')));
    expect(resumedUsage).toMatchObject([{ value: { pricing: { gap: 'baseline' } } }]);
  });
  it('adds independent root and child thread counters once without burning bootstrap history', () => {
    const evidence = new CodexMonitorEvidence({ nativeSessionId: () => THREAD, epoch: 'test-epoch' });
    const child = evidence.notificationBatch(
      {
        method: 'thread/started',
        params: {
          thread: { id: CHILD, parentThreadId: THREAD, status: { type: 'idle' } },
        },
      },
      T0,
    )!;
    const sample = (threadId: string, totalTokens: number, seconds: number, phase: 'bootstrap' | 'live') =>
      evidence.notificationBatch(
        { method: 'thread/tokenUsage/updated', params: { threadId, tokenUsage: { total: { totalTokens } } } },
        new Date(Date.parse(T0) + seconds * 1000).toISOString(),
        phase,
      )!;
    const baseline = [child, sample(THREAD, 100, 0, 'bootstrap'), sample(CHILD, 40, 0, 'bootstrap')];
    expect(project(baseline, T0).usage.cumulativeTokens).toBeUndefined();
    expect(project(baseline, T0).usage.burnRatePerMin).toBeUndefined();
    const result = project(
      [...baseline, sample(THREAD, 160, 30, 'live'), sample(CHILD, 70, 30, 'live')],
      '2026-08-16T12:00:30.000Z',
    );
    expect(result.usage).toMatchObject({
      cumulativeTokens: 230,
      rootActor: { cumulativeTokens: 160 },
    });
    expect(result.subagentCount).toBe(1);
    expect(result.subagents).toMatchObject([{ id: CHILD, working: false, cumulativeTokens: 70 }]);
    expect(result.usage.burnRatePerMin).toBeUndefined();
  });

  it('declares every family and keeps schema-only or absent surfaces honest', () => {
    const evidence = new CodexMonitorEvidence({ nativeSessionId: () => THREAD, epoch: 'test-epoch' });
    const capabilities = evidence.capabilitiesBatch(T0).capabilities ?? [];
    expect(capabilities.map(({ family }) => family).sort()).toEqual(
      ['status', 'usage', 'context', 'model', 'effort', 'mode', 'delegation', 'compaction', 'environment'].sort(),
    );
    expect(capabilities.find(({ family }) => family === 'usage')).toMatchObject({ support: 'supported' });
  });

  it('uses captured cumulative total for burn and last for context pressure', () => {
    const evidence = new CodexMonitorEvidence({ nativeSessionId: () => THREAD, epoch: 'test-epoch' });
    const capabilities = evidence.capabilitiesBatch(T0);
    const baseline = evidence.notificationBatch(
      {
        method: 'thread/tokenUsage/updated',
        params: {
          threadId: THREAD,
          turnId: 'turn-1',
          tokenUsage: {
            total: { totalTokens: 19, inputTokens: 12, cachedInputTokens: 0, outputTokens: 7 },
            last: { totalTokens: 19, inputTokens: 12, cachedInputTokens: 0, outputTokens: 7 },
            modelContextWindow: 258_400,
          },
        },
      },
      T0,
      'bootstrap',
    )!;
    const live = evidence.notificationBatch(
      {
        method: 'thread/tokenUsage/updated',
        params: {
          threadId: THREAD,
          turnId: 'turn-1',
          tokenUsage: {
            total: { totalTokens: 38, inputTokens: 24, cachedInputTokens: 0, outputTokens: 14 },
            last: { totalTokens: 19, inputTokens: 12, cachedInputTokens: 0, outputTokens: 7 },
            modelContextWindow: 258_400,
          },
        },
      },
      '2026-08-16T12:00:30.000Z',
    )!;

    expect(family(live, 'usage')).toMatchObject([
      {
        operation: 'upsert',
        value: { boundary: 'sample', canonical: false, cumulativeTokens: 38 },
      },
    ]);
    expect(family(live, 'context')).toMatchObject([
      {
        operation: 'upsert',
        value: { usedTokens: 19, capacityTokens: 258_400, percentageSource: 'derived' },
      },
    ]);
    expect(project([capabilities, baseline, live], '2026-08-16T12:00:30.000Z')).toMatchObject({
      usage: { cumulativeTokens: 38 },
      context: { usedTokens: 19, capacityTokens: 258_400 },
    });
  });

  it('maps observed settings, reroute, and compaction without closing the run', () => {
    const evidence = new CodexMonitorEvidence({
      nativeSessionId: () => THREAD,
      epoch: 'test-epoch',
      modelDisplayName: (id) => (id === 'gpt-5.6-sol' ? 'GPT-5.6-Codex' : undefined),
    });
    const batches = [
      evidence.capabilitiesBatch(T0),
      evidence.bootstrapResponseBatch(
        {
          thread: { id: THREAD, cwd: '/workspace' },
          cwd: '/workspace',
          model: 'gpt-5.6-sol',
          reasoningEffort: 'high',
          approvalPolicy: 'on-request',
          sandbox: { type: 'workspaceWrite', writableRoots: ['/redacted'] },
        },
        T0,
        'thread-start',
        { model: 'gpt-5.6-sol', approvalPolicy: 'on-request', sandboxPolicy: 'workspace-write' },
      )!,
      evidence.notificationBatch(
        {
          method: 'thread/settings/updated',
          params: {
            threadId: THREAD,
            threadSettings: {
              cwd: '/workspace/packages/app',
              model: 'gpt-5.6-sol',
              effort: 'max',
              collaborationMode: { mode: 'plan', settings: { model: 'gpt-5.6-sol' } },
              approvalPolicy: 'never',
              sandboxPolicy: { type: 'readOnly', networkAccess: false },
            },
          },
        },
        '2026-08-16T12:00:01.000Z',
      )!,
      evidence.notificationBatch(
        {
          method: 'model/rerouted',
          params: { threadId: THREAD, turnId: 'turn-1', fromModel: 'gpt-5.6-sol', toModel: 'gpt-5.6-fast' },
        },
        '2026-08-16T12:00:03.000Z',
      )!,
      evidence.notificationBatch(
        {
          method: 'item/started',
          params: { threadId: THREAD, turnId: 'turn-1', item: { type: 'contextCompaction', id: 'compact-1' } },
        },
        '2026-08-16T12:00:04.000Z',
      )!,
      evidence.notificationBatch(
        {
          method: 'item/completed',
          params: { threadId: THREAD, turnId: 'turn-1', item: { type: 'contextCompaction', id: 'compact-1' } },
        },
        '2026-08-16T12:00:05.000Z',
      )!,
    ];

    expect(project(batches, '2026-08-16T12:00:05.000Z')).toMatchObject({
      model: { id: 'gpt-5.6-fast' },
      effort: { value: 'max' },
      modes: {
        providerSession: { raw: 'plan' },
        providerPermission: { raw: 'approval:never; sandbox:readOnly' },
      },
      compaction: { active: false, count: 1, lastAt: '2026-08-16T12:00:05.000Z' },
      environment: { cwd: '/workspace/packages/app' },
    });
    expect(JSON.stringify(batches)).not.toContain('/redacted');
  });

  it('joins collaboration children by thread id and attributes their live metrics', () => {
    const evidence = new CodexMonitorEvidence({ nativeSessionId: () => THREAD, epoch: 'test-epoch' });
    const capabilities = evidence.capabilitiesBatch(T0);
    const spawned = evidence.notificationBatch(
      {
        method: 'item/completed',
        params: {
          threadId: THREAD,
          turnId: 'turn-1',
          item: {
            type: 'collabAgentToolCall',
            id: 'collab-1',
            tool: 'spawnAgent',
            status: 'completed',
            senderThreadId: THREAD,
            receiverThreadIds: [CHILD],
            agentsStates: { [CHILD]: { status: 'running', message: 'private child output' } },
            model: 'gpt-5.6-sol',
            reasoningEffort: 'high',
            prompt: 'private child prompt',
          },
        },
      },
      '2026-08-16T12:00:01.000Z',
    )!;
    const childUsage = evidence.notificationBatch(
      {
        method: 'thread/tokenUsage/updated',
        params: {
          threadId: CHILD,
          turnId: 'child-turn',
          tokenUsage: {
            total: { totalTokens: 120 },
            last: { totalTokens: 50 },
            modelContextWindow: 200,
          },
        },
      },
      '2026-08-16T12:00:02.000Z',
    )!;
    const correctedChildUsage = evidence.notificationBatch(
      {
        method: 'thread/tokenUsage/updated',
        params: {
          threadId: CHILD,
          turnId: 'child-turn',
          tokenUsage: {
            total: { totalTokens: 100 },
            last: { totalTokens: 40 },
            modelContextWindow: 200,
          },
        },
      },
      '2026-08-16T12:00:04.000Z',
    )!;
    const monitor = project([capabilities, spawned, childUsage, correctedChildUsage], '2026-08-16T12:00:04.000Z');

    expect(monitor.subagents).toMatchObject([
      {
        id: CHILD,
        working: true,
        cumulativeTokens: 100,
        burnRatePerMin: 0,
        modelId: 'gpt-5.6-sol',
        effort: 'high',
      },
    ]);
    expect(family(spawned, 'delegation')).toMatchObject([
      {
        value: {
          actor: {
            runKey: `${THREAD}:codex-thread:${CHILD}`,
            parentRunKey: `${THREAD}:root`,
            nativeSessionId: CHILD,
          },
        },
      },
    ]);
    expect(JSON.stringify([spawned, childUsage, correctedChildUsage])).not.toContain('private child');
  });

  it('tracks child activity to idle and stop', () => {
    const evidence = new CodexMonitorEvidence({ nativeSessionId: () => THREAD, epoch: 'test-epoch' });
    const capabilities = evidence.capabilitiesBatch(T0);
    const spawned = evidence.notificationBatch(
      {
        method: 'item/completed',
        params: {
          threadId: THREAD,
          item: {
            type: 'collabAgentToolCall',
            id: 'collab-1',
            tool: 'spawnAgent',
            status: 'completed',
            senderThreadId: THREAD,
            receiverThreadIds: [CHILD],
            agentsStates: { [CHILD]: { status: 'running' } },
          },
        },
      },
      '2026-08-16T12:00:01.000Z',
    )!;

    const childTurn = evidence.notificationBatch(
      { method: 'turn/started', params: { threadId: CHILD, turn: { id: 'child-turn' } } },
      '2026-08-16T12:00:03.000Z',
    )!;
    const childReasoning = evidence.notificationBatch(
      {
        method: 'item/started',
        params: { threadId: CHILD, turnId: 'child-turn', item: { type: 'reasoning', id: 'reasoning-1' } },
      },
      '2026-08-16T12:00:04.000Z',
    )!;
    const running = project([capabilities, spawned, childTurn, childReasoning], '2026-08-16T12:00:04.000Z');
    expect(running).toMatchObject({
      status: 'working',
      activity: { kind: 'delegating', line: 'Subagent: Subagent reasoning' },
    });
    expect(running.subagents).toMatchObject([{ id: CHILD, working: true, activity: 'Subagent reasoning' }]);

    const reasoningDone = evidence.notificationBatch(
      {
        method: 'item/completed',
        params: { threadId: CHILD, turnId: 'child-turn', item: { type: 'reasoning', id: 'reasoning-1' } },
      },
      '2026-08-16T12:00:05.000Z',
    )!;
    const turnDone = evidence.notificationBatch(
      { method: 'turn/completed', params: { threadId: CHILD, turn: { id: 'child-turn', status: 'completed' } } },
      '2026-08-16T12:00:06.000Z',
    )!;

    const closed = evidence.notificationBatch(
      { method: 'thread/closed', params: { threadId: CHILD } },
      '2026-08-16T12:00:08.000Z',
    )!;
    const final = project(
      [capabilities, spawned, childTurn, childReasoning, reasoningDone, turnDone, closed],
      '2026-08-16T12:00:08.000Z',
    );
    expect(final.subagents).toMatchObject([{ id: CHILD, working: false }]);
  });

  it("quiets the root's own open commands with an interrupted turn, and none of a sub-agent's", () => {
    const evidence = new CodexMonitorEvidence({ nativeSessionId: () => THREAD, epoch: 'test-epoch' });
    const command = (threadId: string, id: string) =>
      evidence.notificationBatch(
        { method: 'item/started', params: { threadId, item: { type: 'commandExecution', id } } },
        '2026-08-16T12:00:01.000Z',
      );
    evidence.notificationBatch(
      {
        method: 'item/started',
        params: {
          threadId: THREAD,
          item: { type: 'subAgentActivity', id: 's', kind: 'started', agentThreadId: CHILD },
        },
      },
      T0,
    );
    command(THREAD, 'cmd-root');
    command(CHILD, 'cmd-child');
    const ended = evidence.notificationBatch(
      { method: 'turn/completed', params: { threadId: THREAD, turn: { id: 't1', status: 'interrupted' } } },
      '2026-08-16T12:00:02.000Z',
    );
    expect(ended?.updates).toEqual([
      expect.objectContaining({ key: 'tool:cmd-root', value: expect.objectContaining({ active: false }) }),
    ]);
  });

  it('reads a sub-agent that completed as stopped, not as one that started', () => {
    // Since 0.173.0 a child's end is said on its parent's thread, as its start is (0.179.0, findings C11).
    const evidence = new CodexMonitorEvidence({ nativeSessionId: () => THREAD, epoch: 'test-epoch' });
    const activity = (method: string, kind: string, at: string) =>
      evidence.notificationBatch(
        {
          method,
          params: {
            threadId: THREAD,
            item: { type: 'subAgentActivity', id: `${kind}-1`, kind, agentThreadId: CHILD, agentPath: '/root/helper' },
          },
        },
        at,
      )!;
    const batches = [
      evidence.capabilitiesBatch(T0),
      activity('item/started', 'started', '2026-08-16T12:00:01.000Z'),
      activity('item/completed', 'started', '2026-08-16T12:00:02.000Z'),
    ];
    expect(project(batches, '2026-08-16T12:00:02.000Z').subagents).toMatchObject([{ id: CHILD, working: true }]);
    batches.push(
      activity('item/started', 'completed', '2026-08-16T12:00:03.000Z'),
      activity('item/completed', 'completed', '2026-08-16T12:00:04.000Z'),
    );
    expect(project(batches, '2026-08-16T12:00:04.000Z').subagents).toMatchObject([{ id: CHILD, working: false }]);
    // Its parent may speak to it again.
    batches.push(activity('item/started', 'interacted', '2026-08-16T12:00:05.000Z'));
    expect(project(batches, '2026-08-16T12:00:05.000Z').subagents).toMatchObject([{ id: CHILD, working: true }]);
  });

  it('preserves unknown future strings without turning missing values into zero', () => {
    const evidence = new CodexMonitorEvidence({ nativeSessionId: () => THREAD, epoch: 'test-epoch' });
    const capabilities = evidence.capabilitiesBatch(T0);
    const settings = evidence.notificationBatch(
      {
        method: 'thread/settings/updated',
        params: {
          threadId: THREAD,
          threadSettings: {
            effort: 'ultra-plus',
            collaborationMode: { mode: 'future-mode' },
            approvalPolicy: 'ask-every-time',
            sandboxPolicy: { type: 'containerized' },
          },
        },
      },
      T0,
    )!;

    const monitor = project([capabilities, settings], '2026-08-16T12:00:01.000Z');

    expect(monitor.effort?.value).toBe('ultra-plus');
    expect(monitor.modes.providerSession?.raw).toBe('future-mode');
    expect(monitor.modes.providerPermission?.raw).toBe('approval:ask-every-time; sandbox:containerized');
    expect(monitor.usage.cumulativeTokens).toBeUndefined();
    expect(monitor.context).toBeUndefined();
  });

  it.each([[], [{ step: 'Inspect evidence', status: 'inProgress' }]])(
    'retains native plan updates without a monitor projection (%j)',
    (...steps) => {
      const evidence = new CodexMonitorEvidence({ nativeSessionId: () => THREAD, epoch: 'test-epoch' });
      const notification = { method: 'turn/plan/updated', params: { threadId: THREAD, turnId: 'turn-1', plan: steps } };
      expect(evidence.notificationBatch(notification, T0)).toBeNull();
      expect(new CodexNotificationNormalizer().normalize(notification).events).toEqual([
        { type: 'adapter:native-event', adapter: 'codex', nativeType: 'turn/plan/updated' },
      ]);
    },
  );

  it("says the root's turn runs while it does, and nothing of one that is history", () => {
    const evidence = new CodexMonitorEvidence({ nativeSessionId: () => THREAD, epoch: 'test-epoch' });
    const boundary = (method: string, status: string) => ({
      method,
      params: { threadId: THREAD, turn: { id: 't1', items: [], status } },
    });
    const [start, end] = [boundary('turn/started', 'inProgress'), boundary('turn/completed', 'completed')];
    expect(evidence.notificationBatch(start, T0, 'bootstrap')).toBeNull();
    expect(evidence.notificationBatch(end, T0, 'bootstrap')).toBeNull();
    expect(evidence.notificationBatch(start, T0)!.updates).toEqual([
      {
        family: 'status',
        operation: 'upsert',
        key: 'root-turn',
        value: { kind: 'activity', activityKind: 'other', active: true, line: 'Working' },
      },
    ]);
    expect(evidence.notificationBatch(end, T0)!.updates).toEqual([
      { family: 'status', operation: 'retract', key: 'root-turn' },
    ]);
    // The end of a turn whose start was not heard has nothing to take back.
    expect(evidence.notificationBatch(end, T0)).toBeNull();
  });

  it('degrades every observable family on rail loss without inventing lifecycle evidence', () => {
    const evidence = new CodexMonitorEvidence({ nativeSessionId: () => THREAD, epoch: 'test-epoch' });
    evidence.capabilitiesBatch(T0);
    const lost = evidence.railUnavailableBatch('2026-08-16T12:01:00.000Z', 'transport closed');
    expect(lost).toMatchObject({ readiness: 'degraded', completeness: 'unavailable', updates: [] });
    expect(lost.capabilities?.find(({ family }) => family === 'usage')).toMatchObject({ support: 'degraded' });
    expect(lost.coverage?.every(({ completeness }) => completeness === 'unavailable')).toBe(true);
  });
});

describe('the live price of a Codex turn', () => {
  const SOL = { modelId: 'gpt-6.1-sol', serviceTier: 'default' };
  const TERRA = { modelId: 'gpt-6.1-terra', serviceTier: 'default' };
  /** What one request of these conversations costs at a model. */
  const at = (model: object) => ({
    providerId: 'openai',
    ...model,
    inputTokens: 10,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 5,
    contextTokens: 10,
  });
  const MIX = { gap: 'model-change' };

  /** One conversation as Codex tells it: the settings, a turn's start, then a count for each request, naming its turn. */
  function conversation(began: 'thread/start' | 'thread/resume' = 'thread/start') {
    const evidence = new CodexMonitorEvidence({ nativeSessionId: () => THREAD });
    evidence.bootstrapResponseBatch(
      { thread: { id: THREAD }, model: 'gpt-6.1-sol', modelProvider: 'openai', serviceTier: null },
      T0,
      began,
      {},
      began === 'thread/start',
    );
    const tell = (method: string, params: Record<string, unknown>, phase: 'bootstrap' | 'live' = 'live') =>
      evidence.notificationBatch({ method, params: { threadId: THREAD, ...params } }, T0, phase);
    const compaction = (method: string) => () =>
      tell(method, { turnId: 'any', item: { type: 'contextCompaction', id: 'c' } });
    /** Ten tokens in and five out for each request, and the last one's own beside the total. */
    const used = (turnId: string | undefined, requests: number) => {
      const use = (times: number) => ({
        totalTokens: 15 * times,
        inputTokens: 10 * times,
        cachedInputTokens: 0,
        outputTokens: 5 * times,
      });
      return { turnId, tokenUsage: { total: use(requests), last: use(1) } };
    };
    return {
      /** A turn of the conversation's past, told while the run joins it. */
      history(id: string, requests: number) {
        tell('turn/started', { turn: { id } }, 'bootstrap');
        tell('thread/tokenUsage/updated', used(id, requests), 'bootstrap');
      },
      settings: (chosen: { modelId: string; serviceTier: string }) =>
        tell('thread/settings/updated', {
          threadSettings: { model: chosen.modelId, serviceTier: chosen.serviceTier },
        }),
      rerouted: (toModel: string) => tell('model/rerouted', { fromModel: 'gpt-6.1-sol', toModel }),
      turn: (id: string) => tell('turn/started', { turn: { id } }),
      compacts: compaction('item/started'),
      compacted: compaction('item/completed'),
      /** The price told with the count that comes when the conversation's requests are `requests` in all. */
      count(turnId: string | undefined, requests: number) {
        const batch = tell('thread/tokenUsage/updated', used(turnId, requests));
        const [usage] = batch ? family(batch, 'usage') : [];
        return usage?.operation === 'upsert' && usage.family === 'usage' ? usage.value.pricing : undefined;
      },
    };
  }

  it('is by the model the turn began at, whatever was chosen since the last count', () => {
    const { settings, turn, count } = conversation();
    // The start names no tier, and Codex's screen names one with the first words typed into it.
    settings(SOL);
    turn('one');
    expect(count('one', 1)).toEqual(at(SOL));
    // `/model` between two turns.
    settings(TERRA);
    turn('two');
    expect(count('two', 2)).toEqual(at(TERRA));
    expect(count('two', 3)).toEqual(at(TERRA));
    // There and back again.
    settings(SOL);
    settings(TERRA);
    turn('three');
    expect(count('three', 4)).toEqual(at(TERRA));
  });

  it('is by the model that answers after a resume, once the old count is known', () => {
    const known = conversation('thread/resume');
    // Codex tells the old count again at the resume, for a turn this run never saw begin.
    expect(known.count('an earlier one', 3)).toMatchObject({ gap: 'baseline' });
    known.settings(TERRA);
    known.turn('one');
    expect(known.count('one', 4)).toEqual(at(TERRA));

    // An older Codex does not. Its first count may be the old one, told again by a request that failed.
    const unknown = conversation('thread/resume');
    unknown.settings(TERRA);
    unknown.turn('one');
    expect(unknown.count('one', 3)).toMatchObject({ gap: 'baseline' });
    expect(unknown.count('one', 4)).toEqual(at(TERRA));
  });

  it.each([
    ['a model picked while it runs', (told: ReturnType<typeof conversation>) => told.settings(TERRA)],
    ['a model Codex went over to', (told: ReturnType<typeof conversation>) => told.rerouted('gpt-6.1-terra')],
  ])('is none for the rest of a turn after %s', (_, change) => {
    const told = conversation();
    told.settings(SOL);
    told.turn('one');
    expect(told.count('one', 1)).toEqual(at(SOL));
    change(told);
    expect(told.count('one', 2)).toMatchObject(MIX);
    // The same count again, as a request that fails tells it, says nothing of the model.
    expect(told.count('one', 2)).toBeUndefined();
    expect(told.count('one', 3)).toMatchObject(MIX);
    told.turn('two');
    expect(told.count('two', 4)).toEqual(at(TERRA));
  });

  it('is none for a count that holds more than the request it was told after', () => {
    const { settings, turn, count } = conversation();
    settings(SOL);
    turn('one'); // Its count was never told.
    settings(TERRA);
    turn('two');
    expect(count('two', 2)).toMatchObject(MIX);
    expect(count('two', 3)).toEqual(at(TERRA));
    // The rest of a turn whose model changed is no different.
    settings(SOL);
    expect(count('two', 4)).toMatchObject(MIX);
    turn('three');
    expect(count('three', 6)).toMatchObject(MIX);
  });

  it('is never by a later model for a count that comes after the next turn began', () => {
    const { settings, turn, count } = conversation();
    settings(SOL);
    turn('one');
    expect(count('one', 1)).toEqual(at(SOL));
    settings(TERRA);
    turn('two');
    expect(count('one', 1)).toBeUndefined();
    expect(count('one', 2)).toMatchObject(MIX);
    expect(count('one', 3)).toMatchObject(MIX);
    expect(count('two', 4)).toEqual(at(TERRA));
    // Where nothing was chosen in between there is nothing to tell apart.
    turn('three');
    expect(count('two', 5)).toEqual(at(TERRA));
  });

  it('is as before where a count names no turn whose start was told', () => {
    const { history, settings, turn, count } = conversation('thread/resume');
    history('an earlier one', 2);
    settings(SOL);
    expect(count('a running one', 3)).toMatchObject({ gap: 'baseline' });
    expect(count('a running one', 4)).toEqual(at(SOL));
    settings(TERRA);
    expect(count('a running one', 5)).toMatchObject(MIX);
    expect(count('a running one', 6)).toEqual(at(TERRA));
    // The same count again: nothing was used between the two, so what comes after is the new model's.
    settings(SOL);
    expect(count('a running one', 6)).toBeUndefined();
    expect(count('a running one', 7)).toEqual(at(SOL));
    turn('one');
    settings(TERRA);
    expect(count(undefined, 8)).toMatchObject(MIX);
    expect(count(undefined, 9)).toEqual(at(TERRA));
  });

  it("is none for the compaction a turn begins with, which Codex may run on the last turn's model", () => {
    const { settings, turn, compacts, compacted, count } = conversation();
    settings(SOL);
    turn('one');
    expect(count('one', 1)).toEqual(at(SOL));
    settings(TERRA);
    turn('two');
    compacts();
    expect(count('two', 2)).toMatchObject(MIX);
    compacted();
    expect(count('two', 3)).toEqual(at(TERRA));
    // One in the middle of a turn runs on the turn's own.
    compacts();
    expect(count('two', 4)).toEqual(at(TERRA));
    // Codex ends a turn whose compaction failed without a word about the compaction.
    settings(SOL);
    turn('three');
    expect(count('three', 5)).toEqual(at(SOL));
  });
});
