import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import {
  isAgentLaunchRefusedError,
  safeParseAgentEvent,
  type AdapterEventCandidate,
  type AgentEventEnvelope,
  type AgentRunBriefing,
  type PromptReceipt,
} from '@vibefield/puppeteer-core';
import {
  createMonitorAccumulatorState,
  projectAgentMonitorState,
  reduceMonitorAccumulator,
  translateAgentEventEnvelope,
} from '@vibefield/puppeteer-core/monitor-spi';
import { projectAgentEvents } from '@vibefield/puppeteer-testing';
import { codexThreadMoves } from '../launch/tui-session.js';
import { createCodexObserver } from './observer.js';
import { CODEX_HISTORY_LIMITS } from './thread-history.js';
import * as rolloutContext from './rollout-context.js';
import type { Transport } from '../transport/app-server-client.js';
import { CodexModelProviderRefusedError } from '../transport/model-provider-error.js';

/**
 * Which app-server generation the fake answers as. `paginated` is rust-v0.151.0 and later
 * (0.164.0 census `history-hydration`): `thread/resume` takes `excludeTurns` and history pages
 * through `thread/turns/list`. `gated` is 0.150.x and 0.147.0: both are behind `experimentalApi`
 * and refused with the exact -32600 answers of the 0.150.0 pagination probe, so history comes from
 * the full `thread/resume` and `thread/read {includeTurns}`.
 */
type ServerGeneration = 'paginated' | 'gated';

interface ControllableOptions {
  config?: Record<string, unknown>;
  /** Answer `config/read` with this error instead. */
  configError?: { code: number; message: string };
  /** The model provider `thread/resume` names for the thread. */
  provider?: string;
  /** What `initialize` answers as the server's `userAgent`; null answers none. */
  userAgent?: string | null;
  deferRead?: boolean;
  deferCatalog?: boolean;
  server?: ServerGeneration;
  /** Turns per `thread/turns/list` page. Default: every turn on one page. */
  pageSize?: number;
  /** Answer this `thread/turns/list` page (0-based) with an error instead. */
  turnsListError?: { page: number; code: number; message: string };
  /** Never answer this `thread/turns/list` page (0-based). */
  turnsListUnanswered?: number;
  /** Answer `thread/read` with this error instead. */
  threadReadError?: { code: number; message: string };
  /** Answer every `thread/resume` with this error instead. */
  resumeError?: { code: number; message: string; data?: unknown };
  /** Answer every `thread/inject_items` with this error instead. */
  injectError?: { code: number; message: string };
  /** Answer every `thread/turns/list` page with the same turns and the same cursor. */
  repeatCursor?: boolean;
  /** Serve this many `thread/turns/list` pages of one new turn each, every one with a new cursor. */
  distinctPages?: number;
}

const GATED = {
  excludeTurns: 'thread/resume.excludeTurns requires experimentalApi capability',
  turnsList: 'thread/turns/list requires experimentalApi capability',
};

/**
 * A controllable in-memory app-server. Auto-answers `initialize` and lets a test
 * decide how many times `thread/resume` fails with "no rollout found" before it
 * succeeds — the shape of the real 0.144.4 behaviour (a thread has no rollout
 * until its first turn produces output). `historyResult` is the thread as
 * `thread/read {includeTurns: true}` returns it; the paginated server pages the
 * same turns.
 */
function controllable(
  resumeFailuresBeforeSuccess: number,
  historyResult: unknown = {},
  options: ControllableOptions = {},
) {
  const server = options.server ?? 'paginated';
  const storedThread = (historyResult as { thread?: Record<string, unknown> }).thread;
  const storedTurns = Array.isArray(storedThread?.turns) ? (storedThread.turns as unknown[]) : [];
  let onMsg: ((m: unknown) => void) | undefined;
  let onCls: ((i: { code: number | null; signal: string | null }) => void) | undefined;
  let resumeFails = resumeFailuresBeforeSuccess;
  let resumeAttempts = 0;
  let turnsListPages = 0;
  const calls: { method?: string; params?: unknown }[] = [];
  const sent: Record<string, unknown>[] = [];
  let deferredRead: { id: number; result: unknown } | undefined;
  let deferredCatalogId: number | undefined;
  const reply = (id: number | undefined, result: unknown) => onMsg?.({ jsonrpc: '2.0', id, result });
  const refuse = (id: number | undefined, code: number, message: string, data?: unknown) =>
    onMsg?.({ jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } });
  const turnsPage = (params: Record<string, unknown>) => {
    if (options.repeatCursor) return { data: storedTurns, nextCursor: 'same', backwardsCursor: null };
    if (options.distinctPages !== undefined) {
      const at = typeof params.cursor === 'string' ? Number(params.cursor) : 0;
      const data = [
        { id: `t${at}`, status: 'completed', items: [{ type: 'agentMessage', id: `a${at}`, text: `${at}` }] },
      ];
      return { data, nextCursor: at + 1 < options.distinctPages ? String(at + 1) : null, backwardsCursor: null };
    }
    const size = options.pageSize ?? Math.max(storedTurns.length, 1);
    const from = typeof params.cursor === 'string' ? Number(params.cursor) : 0;
    const data = storedTurns.slice(from, from + size);
    const next = from + size < storedTurns.length ? String(from + size) : null;
    return { data, nextCursor: next, backwardsCursor: null };
  };
  const transport: Transport = {
    send: (m) => {
      const msg = m as { id?: number; method?: string; params?: Record<string, unknown> };
      sent.push(msg as Record<string, unknown>);
      if (msg.id === undefined) return; // client notification (e.g. initialized)
      if (msg.method === undefined) return; // response to a server request
      calls.push({ method: msg.method, params: msg.params });
      const params = msg.params ?? {};
      queueMicrotask(() => {
        if (msg.method === 'thread/resume') {
          // The gate is checked before the thread is looked up, as on 0.150.0.
          if (server === 'gated' && params.excludeTurns !== undefined) {
            refuse(msg.id, -32600, GATED.excludeTurns);
            return;
          }
          resumeAttempts++;
          if (options.resumeError) {
            refuse(msg.id, options.resumeError.code, options.resumeError.message, options.resumeError.data);
          } else if (resumeFails > 0) {
            resumeFails--;
            refuse(msg.id, -1, 'no rollout found for thread id');
          } else if (storedThread) {
            reply(msg.id, {
              thread: { ...storedThread, turns: params.excludeTurns === true ? [] : storedTurns },
              ...(options.provider === undefined ? {} : { modelProvider: options.provider }),
            });
          } else {
            reply(msg.id, {});
          }
        } else if (msg.method === 'model/list' && options.deferCatalog) {
          deferredCatalogId = msg.id;
        } else if (msg.method === 'thread/turns/list') {
          const page = turnsListPages++;
          if (server === 'gated') refuse(msg.id, -32600, GATED.turnsList);
          else if (options.turnsListError?.page === page) {
            refuse(msg.id, options.turnsListError.code, options.turnsListError.message);
          } else if (options.turnsListUnanswered === page) {
            // Left pending until the transport closes.
          } else if (options.deferRead && page === 0) deferredRead = { id: msg.id!, result: turnsPage(params) };
          else reply(msg.id, turnsPage(params));
        } else if (msg.method === 'thread/read') {
          if (options.threadReadError) refuse(msg.id, options.threadReadError.code, options.threadReadError.message);
          else if (options.deferRead) deferredRead = { id: msg.id!, result: historyResult };
          else reply(msg.id, historyResult);
        } else if (msg.method === 'thread/start') {
          reply(msg.id, {
            thread: {
              id: 'th-owned',
              sessionId: 'th-owned',
              path: '/tmp/rollout-th-owned.jsonl',
            },
          });
        } else if (msg.method === 'initialize') {
          const userAgent = options.userAgent === undefined ? 'puppeteer/0.147.0' : options.userAgent;
          reply(msg.id, userAgent === null ? {} : { userAgent });
        } else if (msg.method === 'config/read') {
          if (options.configError) refuse(msg.id, options.configError.code, options.configError.message);
          else reply(msg.id, { config: options.config ?? {} });
        } else if (msg.method === 'thread/inject_items' && options.injectError) {
          refuse(msg.id, options.injectError.code, options.injectError.message);
        } else {
          reply(msg.id, {}); // inject_items, …
        }
      });
    },
    onMessage: (h) => (onMsg = h),
    onClose: (h) => (onCls = h),
    close: () => {},
  };
  return {
    transport,
    deliver: (m: unknown) => onMsg?.(m),
    fireClose: () => onCls?.({ code: null, signal: null }),
    resumeAttempts: () => resumeAttempts,
    calls: () => calls,
    sent: () => sent,
    /** The history read the observer makes on this generation of server. */
    historyRequested: () =>
      calls.some((call) => call.method === (server === 'gated' ? 'thread/read' : 'thread/turns/list')),
    releaseCatalog: (result: unknown = {}) => {
      if (deferredCatalogId === undefined) throw new Error('model/list is not pending');
      onMsg?.({ jsonrpc: '2.0', id: deferredCatalogId, result });
      deferredCatalogId = undefined;
    },
    releaseRead: () => {
      if (deferredRead === undefined) throw new Error('the history read is not pending');
      reply(deferredRead.id, deferredRead.result);
      deferredRead = undefined;
    },
  };
}

const threadStarted = { jsonrpc: '2.0', method: 'thread/started', params: { thread: { id: 'th-1' } } };

function monitorFromEvents(envelopes: readonly AgentEventEnvelope[]) {
  const identity = { runtimeRunId: 'run-codex', runtimeEpoch: 1 };
  let state = createMonitorAccumulatorState({
    ...identity,
    allocatedAt: '2026-09-11T12:00:00.000Z',
    providerId: 'codex',
    executionMode: 'native-tui',
    observationLevel: 'structured',
  });
  for (const envelope of envelopes) {
    const input =
      envelope.event.type === 'monitor:batch'
        ? { ...envelope.event.batch, ...identity, kind: 'semantic' as const }
        : translateAgentEventEnvelope({ ...identity, envelope });
    state = reduceMonitorAccumulator(state, input).state;
  }
  return projectAgentMonitorState(state);
}

describe('createCodexObserver attach resilience', () => {
  it('keeps retrying thread/resume until it succeeds, then attaches (no one-shot give-up)', async () => {
    const t = controllable(4); // rollout only materializes on the 5th resume
    const obs = await createCodexObserver({ transport: t.transport });
    const projection = projectAgentEvents(obs);
    const seen: string[] = [];
    obs.events.onCandidate((e) => seen.push(e.event.type));

    expect(projection.state.lifecycle).toBe('preparing');
    t.deliver(threadStarted); // the TUI created a thread

    await vi.waitFor(() => expect(projection.state.lifecycle).toBe('ready'), { timeout: 5000 });
    expect(obs.sessionId).toBe('th-1');
    expect(seen).toContain('session:started');
    expect(t.resumeAttempts()).toBeGreaterThan(4);
    projection.dispose();
    await obs.dispose();
  });

  it('stops retrying when disposed before the thread ever materializes', async () => {
    const t = controllable(Number.POSITIVE_INFINITY); // resume never succeeds
    const obs = await createCodexObserver({ transport: t.transport });
    const projection = projectAgentEvents(obs);
    t.deliver(threadStarted);

    await vi.waitFor(() => expect(t.resumeAttempts()).toBeGreaterThan(1), { timeout: 2000 });
    await obs.dispose();
    const attemptsAtDispose = t.resumeAttempts();

    await new Promise((r) => setTimeout(r, 600)); // longer than the backoff cap
    expect(projection.state.lifecycle).toBe('preparing');
    // The loop has stopped: no further resume attempts after dispose (allow one in-flight).
    expect(t.resumeAttempts()).toBeLessThanOrEqual(attemptsAtDispose + 1);
    projection.dispose();
  });

  // probes/codex@0.166.0/provider-mismatch-results.json (findings C9): a refusal no retry can clear.
  const providerNotConfigured = {
    code: -32600,
    message: 'display text the adapter must not parse',
    data: { type: 'modelProviderNotConfigured', modelProvider: 'fake' },
  };

  it('stops at a resume Codex refuses for its provider and says so, instead of retrying in preparing', async () => {
    const t = controllable(0, {}, { resumeError: providerNotConfigured });
    const obs = await createCodexObserver({ transport: t.transport });
    const projection = projectAgentEvents(obs);
    t.deliver(threadStarted);

    await vi.waitFor(
      () =>
        expect(projection.envelopes.map(({ event }) => event)).toContainEqual(
          expect.objectContaining({
            type: 'adapter:native-event',
            nativeType: 'thread.resume.refused',
            diagnostic: {
              code: 'codex-model-provider-refused',
              message: 'This Codex thread uses model provider "fake", which is no longer configured.',
            },
          }),
        ),
      { timeout: 2000 },
    );
    await new Promise((r) => setTimeout(r, 600)); // longer than the first backoffs
    expect(t.resumeAttempts()).toBe(1);
    projection.dispose();
    await obs.dispose();
  });

  it('publishes the refusal of a thread the native TUI picked, as well as rejecting its attach', async () => {
    const t = controllable(0, {}, { resumeError: providerNotConfigured });
    const obs = await createCodexObserver({ transport: t.transport });
    const projection = projectAgentEvents(obs);

    const outcome = await obs.attachThread('th-picked').then(
      () => 'attached',
      (error: unknown) => error,
    );
    expect(outcome).toBeInstanceOf(CodexModelProviderRefusedError);
    expect(projection.envelopes.map(({ event }) => event)).toContainEqual(
      expect.objectContaining({
        type: 'adapter:native-event',
        nativeType: 'thread.resume.refused',
        diagnostic: {
          code: 'codex-model-provider-refused',
          message: 'This Codex thread uses model provider "fake", which is no longer configured.',
        },
      }),
    );
    expect(t.resumeAttempts()).toBe(1);
    projection.dispose();
    await obs.dispose();
  });

  it('refuses to open a known thread Codex will not resume for its provider', async () => {
    const t = controllable(0, {}, { resumeError: providerNotConfigured });
    const close = vi.spyOn(t.transport, 'close');
    const outcome = await Promise.race([
      createCodexObserver({ transport: t.transport, threadId: 'th-saved' }).then(
        () => 'opened',
        (error: unknown) => error,
      ),
      new Promise((r) => setTimeout(() => r('still retrying'), 2000)),
    ]);
    expect(isAgentLaunchRefusedError(outcome)).toBe(true);
    expect(outcome).toMatchObject({ code: 'CODEX_MODEL_PROVIDER_NOT_CONFIGURED' });
    expect(t.resumeAttempts()).toBe(1);
    expect(close).toHaveBeenCalled();
  });
});

describe('createCodexObserver controller-owned bootstrap', () => {
  it('applies requested model and effort when creating the native thread, without changing profile defaults', async () => {
    const t = controllable(0);
    const obs = await createCodexObserver({
      transport: t.transport,
      start: { cwd: '/tmp/ws', model: 'chosen-model', effort: 'high' },
    });
    const projection = projectAgentEvents(obs);
    try {
      expect(t.calls().find((call) => call.method === 'thread/start')?.params).toMatchObject({
        model: 'chosen-model',
        config: { model_reasoning_effort: 'high' },
      });
      expect(t.calls().some((call) => call.method?.startsWith('config/'))).toBe(false);
      expect(projection.monitorBatches.flatMap((batch) => batch.updates)).toContainEqual(
        expect.objectContaining({ family: 'effort', value: { kind: 'effort', value: 'high', intent: 'configured' } }),
      );
    } finally {
      projection.dispose();
      await obs.dispose();
    }
    const defaults = controllable(0);
    const inherited = await createCodexObserver({ transport: defaults.transport, start: { cwd: '/tmp/ws' } });
    try {
      expect(defaults.calls().find((call) => call.method === 'thread/start')?.params).not.toHaveProperty('config');
    } finally {
      await inherited.dispose();
    }
  });

  it('publishes the native-TUI observer rail as catalog-routed candidates', async () => {
    const t = controllable(0);
    const obs = await createCodexObserver({ transport: t.transport, start: { cwd: '/tmp/ws' } });
    const candidates: AdapterEventCandidate[] = [];
    const off = obs.events.onCandidate((candidate) => candidates.push(candidate));

    expect(candidates.some(({ type }) => type === 'session:started')).toBe(true);
    expect(candidates.every(({ type }) => type.includes(':'))).toBe(true);
    expect(candidates.every((candidate) => !('sequence' in candidate))).toBe(true);
    expect(candidates.every(({ type, event }) => safeParseAgentEvent(type, event).success)).toBe(true);

    off();
    await obs.dispose();
  });

  it('reaches native readiness without a catalog reply or fresh-thread history reads', async () => {
    const t = controllable(0, {}, { deferCatalog: true });
    const contextRead = vi.spyOn(rolloutContext, 'readLastCodexContextWindow');
    try {
      const obs = await createCodexObserver({ transport: t.transport, start: { cwd: '/tmp/ws', model: 'model-a' } });
      const projection = projectAgentEvents(obs);
      expect(obs.sessionId).toBe('th-owned');
      expect(projection.state.lifecycle).toBe('ready');
      expect(t.calls().map((call) => call.method)).not.toContain('thread/read');
      expect(contextRead).not.toHaveBeenCalled();
      // The model can change before optional metadata arrives. Enrich the
      // latest identity, never restore the model from the bootstrap response.
      const candidates: AdapterEventCandidate[] = [];
      obs.events.onCandidate((candidate) => candidates.push(candidate));
      t.deliver({
        jsonrpc: '2.0',
        method: 'thread/settings/updated',
        params: { threadId: 'th-owned', model: 'model-b' },
      });
      t.releaseCatalog({
        data: [
          { id: 'model-a', displayName: 'A' },
          { id: 'model-b', displayName: 'B' },
        ],
      });
      await vi.waitFor(() =>
        expect(candidates.filter((c) => c.type === 'model:updated').at(-1)?.event).toMatchObject({
          model: { id: 'model-b', displayName: 'B' },
        }),
      );
      const correction = candidates.filter((c) => c.type === 'monitor:batch').at(-1)?.event;
      expect(correction).toMatchObject({
        batch: {
          phase: 'correction',
          updates: expect.arrayContaining([
            expect.objectContaining({
              family: 'model',
              key: 'observed',
              value: expect.objectContaining({ providerModelId: 'model-b', displayName: 'B' }),
            }),
          ]),
        },
      });
      await obs.dispose();
    } finally {
      contextRead.mockRestore();
    }
  });

  it.each(['dispose', 'rail-close'] as const)('does not publish late catalog evidence after %s', async (ending) => {
    const t = controllable(0, {}, { deferCatalog: true });
    const obs = await createCodexObserver({ transport: t.transport, start: { cwd: '/tmp/ws', model: 'model-a' } });
    const candidates: AdapterEventCandidate[] = [];
    obs.events.onCandidate((candidate) => candidates.push(candidate));
    if (ending === 'dispose') await obs.dispose();
    else t.fireClose();
    const count = candidates.length;
    t.releaseCatalog({ data: [{ id: 'model-a', displayName: 'A' }] });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(candidates).toHaveLength(count);
    await obs.dispose();
  });

  it('start: thread/start → inject_items → resume → ready with session id', async () => {
    const t = controllable(0);
    const obs = await createCodexObserver({
      transport: t.transport,
      start: { cwd: '/tmp/ws', model: 'gpt-5.6-sol', sandbox: 'read-only', approvalPolicy: 'never' },
    });
    const projection = projectAgentEvents(obs);

    // Bootstrap completes before createCodexObserver resolves — ready immediately,
    // no user prompt required (the desktop panel "preparing" fix).
    expect(obs.sessionId).toBe('th-owned');
    expect(obs.threadPath()).toBe('/tmp/rollout-th-owned.jsonl');
    expect(projection.state.lifecycle).toBe('ready');

    const methods = t.calls().map((c) => c.method);
    expect(methods).toContain('thread/start');
    expect(methods).toContain('thread/inject_items');
    expect(methods).toContain('thread/resume');

    const inject = t.calls().find((c) => c.method === 'thread/inject_items');
    expect(inject?.params).toEqual({
      threadId: 'th-owned',
      items: [{ type: 'text', text: '' }],
    });

    const start = t.calls().find((c) => c.method === 'thread/start');
    expect(start?.params).toMatchObject({
      cwd: '/tmp/ws',
      model: 'gpt-5.6-sol',
      sandbox: 'read-only',
      approvalPolicy: 'never',
    });

    const monitorBatches = projection.monitorBatches;
    expect(monitorBatches[0]).toMatchObject({ phase: 'bootstrap', capabilities: expect.any(Array) });
    expect(monitorBatches.every(({ phase }) => phase === 'bootstrap')).toBe(true);

    projection.dispose();
    await obs.dispose();
  });

  describe('who decides the permissions left unset', () => {
    const configuredPermission = (projection: ReturnType<typeof projectAgentEvents>): unknown =>
      projection.monitorBatches
        .flatMap(({ updates }) => updates as Array<{ key?: string; value?: { raw?: unknown } }>)
        .find(({ key }) => key === 'provider-permission-configured')?.value?.raw;

    it("keeps the adapter's explicit defaults for a caller that is not a typed launch (a host's own spawn)", async () => {
      const t = controllable(0);
      const obs = await createCodexObserver({ transport: t.transport, start: { cwd: '/tmp/ws' } });
      const projection = projectAgentEvents(obs);
      expect(t.calls().find((call) => call.method === 'thread/start')?.params).toMatchObject({
        cwd: '/tmp/ws',
        sandbox: 'workspace-write',
        approvalPolicy: 'on-request',
      });
      expect(configuredPermission(projection)).toBe('approval:on-request; sandbox:workspace-write');
      projection.dispose();
      await obs.dispose();
    });

    it("leaves them out of thread/start for a typed launch, so the app-server's configuration decides", async () => {
      const t = controllable(0);
      const obs = await createCodexObserver({
        transport: t.transport,
        start: { cwd: '/tmp/ws', permissionDefaults: 'configuration' },
      });
      const projection = projectAgentEvents(obs);
      const params = t.calls().find((call) => call.method === 'thread/start')?.params;
      expect(params).toMatchObject({ cwd: '/tmp/ws' });
      expect(params).not.toHaveProperty('sandbox');
      expect(params).not.toHaveProperty('approvalPolicy');
      expect(configuredPermission(projection)).toBeUndefined();
      projection.dispose();
      await obs.dispose();
    });

    it('sends what a typed launch named and leaves only the rest to the configuration', async () => {
      const t = controllable(0);
      const obs = await createCodexObserver({
        transport: t.transport,
        start: { cwd: '/tmp/ws', sandbox: 'read-only', permissionDefaults: 'configuration' },
      });
      const projection = projectAgentEvents(obs);
      const params = t.calls().find((call) => call.method === 'thread/start')?.params;
      expect(params).toMatchObject({ cwd: '/tmp/ws', sandbox: 'read-only' });
      expect(params).not.toHaveProperty('approvalPolicy');
      expect(configuredPermission(projection)).toBe('sandbox:read-only');
      projection.dispose();
      await obs.dispose();
    });
  });

  it('keeps the observed TUI run alive and degrades monitor readiness when its app-server rail closes', async () => {
    const t = controllable(0);
    const obs = await createCodexObserver({ transport: t.transport, start: { cwd: '/tmp/ws' } });
    const projection = projectAgentEvents(obs);
    const events: Array<{ type: string }> = [];
    const monitorBatches = projection.monitorBatches;
    obs.events.onCandidate(({ event }) => events.push(event));

    t.fireClose();

    expect(obs.observationLevel()).toBe('terminal-only');
    expect(projection.state.lifecycle).toBe('ready');
    expect(events.some(({ type }) => type === 'process:exited' || type === 'session:exited')).toBe(false);
    expect(events.at(-1)).toMatchObject({
      type: 'adapter:native-event',
      nativeType: 'app-server.transport.closed',
    });
    expect(monitorBatches.at(-1)).toMatchObject({ readiness: 'degraded', completeness: 'unavailable', updates: [] });
    projection.dispose();
    await obs.dispose();
  });

  it('observes multiplexed child-thread metrics without reducing them as root TUI events', async () => {
    const t = controllable(0);
    const obs = await createCodexObserver({ transport: t.transport, start: { cwd: '/tmp/ws' } });
    const projection = projectAgentEvents(obs);
    const events: string[] = [];
    const monitorBatches = projection.monitorBatches;
    obs.events.onCandidate(({ event }) => events.push(event.type));
    events.length = 0;

    t.deliver({
      jsonrpc: '2.0',
      method: 'thread/started',
      params: { thread: { id: 'th-child', parentThreadId: 'th-owned', status: { type: 'active' } } },
    });
    t.deliver({
      jsonrpc: '2.0',
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: 'th-child',
        turnId: 'child-turn',
        tokenUsage: { total: { totalTokens: 90 }, last: { totalTokens: 45 }, modelContextWindow: 180 },
      },
    });

    expect(events).toEqual(['monitor:batch', 'monitor:batch']);
    expect(projection.state.activeTurn).toBeUndefined();
    expect(
      monitorBatches
        .flatMap(({ updates }) => updates)
        .some(
          (update) =>
            update.family === 'usage' &&
            update.operation === 'upsert' &&
            update.value.actor?.nativeSessionId === 'th-child',
        ),
    ).toBe(true);
    projection.dispose();
    await obs.dispose();
  });

  it("leaves the root turn running when a Guardian reviewer's forwarded abort arrives", async () => {
    // rust-v0.165.0 #56124 (PrivateSessionEvent, bespoke_event_handling.rs): a private reviewer's
    // turn abort reaches the parent's subscribers as turn/completed under the reviewer's own thread
    // id, which no thread/started announced. It must not end the parent's turn (findings C9).
    const t = controllable(0);
    const obs = await createCodexObserver({ transport: t.transport, start: { cwd: '/tmp/ws' } });
    const projection = projectAgentEvents(obs);
    t.deliver({
      jsonrpc: '2.0',
      method: 'turn/started',
      params: { threadId: 'th-owned', turn: { id: 'root-turn', items: [], status: 'inProgress' } },
    });
    // The root turn starts once its prompt is known (normalization/turn.ts).
    t.deliver({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'th-owned',
        turnId: 'root-turn',
        item: { type: 'userMessage', id: 'u1', clientId: null, content: [{ type: 'text', text: 'review this' }] },
      },
    });
    expect(projection.state.activeTurn).toBeDefined();
    const events: string[] = [];
    obs.events.onCandidate(({ event }) => events.push(event.type));

    t.deliver({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: {
        threadId: 'th-guardian-review',
        turn: { id: 'review-turn', items: [], status: 'interrupted', error: null },
      },
    });

    expect(events).toEqual([]);
    expect(projection.state.activeTurn).toBeDefined();
    projection.dispose();
    await obs.dispose();
  });

  it('routes controller-owned approval requests through the supplied policy', async () => {
    const t = controllable(0);
    const onApproval = vi.fn(() => 'approved' as const);
    const obs = await createCodexObserver({
      transport: t.transport,
      start: { cwd: '/tmp/ws' },
      onApproval,
    });
    const projection = projectAgentEvents(obs);
    const events: string[] = [];
    obs.events.onCandidate((envelope) => events.push(envelope.event.type));

    t.deliver({
      jsonrpc: '2.0',
      id: 999,
      method: 'execCommandApproval',
      params: { command: 'git status' },
    });

    await vi.waitFor(() => {
      expect(t.sent().find((message) => message.id === 999 && 'result' in message)?.result).toEqual({
        decision: 'approved',
      });
    });
    expect(onApproval).toHaveBeenCalledWith({
      method: 'execCommandApproval',
      params: { command: 'git status' },
      requestId: 999,
      // The TUI is sent the same request, so the host decision races the person.
      signal: expect.any(AbortSignal),
    });
    expect(events).toEqual(
      expect.arrayContaining(['interaction:permission-requested', 'interaction:permission-resolved']),
    );
    await obs.dispose();
  });

  describe('an approval the person answers in the TUI (Q09)', () => {
    // Codex 0.164.0 sends a thread's requests to every subscribed connection and acts on the
    // first reply (codex-rs/app-server outgoing_message.rs), so the TUI is sent this one too.
    const approval = {
      jsonrpc: '2.0',
      id: 7,
      method: 'item/commandExecution/requestApproval',
      params: { threadId: 'th-owned', turnId: 'turn-1', itemId: 'call-1', command: 'curl https://example.com' },
    };
    const resolved = {
      jsonrpc: '2.0',
      method: 'serverRequest/resolved',
      params: { threadId: 'th-owned', requestId: 7 },
    };
    const answered = (t: ReturnType<typeof controllable>) =>
      t.sent().filter((message) => message.id === 7 && ('result' in message || 'error' in message));
    const settledUnknown = { type: 'interaction:permission-resolved', requestId: '7', outcome: 'unknown' };

    it('never answers it, and reports the wait as blocked until Codex resolves it', async () => {
      const t = controllable(0);
      const obs = await createCodexObserver({ transport: t.transport, start: { cwd: '/tmp/ws' } });
      const projection = projectAgentEvents(obs);
      // The person's prompt in the TUI: Codex starts the turn, then completes the user message that starts it here.
      t.deliver({ method: 'turn/started', params: { threadId: 'th-owned', turn: { id: 'turn-1' } } });
      t.deliver({
        method: 'item/completed',
        params: {
          threadId: 'th-owned',
          turnId: 'turn-1',
          item: { type: 'userMessage', id: 'user-1', content: [{ type: 'text', text: 'Remove the scratch file' }] },
        },
      });
      t.deliver(approval);
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(answered(t)).toEqual([]);
      expect(projection.envelopes.map(({ event }) => event)).toContainEqual({
        type: 'interaction:permission-requested',
        requestId: '7',
        toolCallId: 'call-1',
        tool: 'command',
        input: approval.params,
        presentation: 'native-tui',
      });
      const waiting = monitorFromEvents(projection.envelopes);
      expect(waiting.status).toBe('blocked');
      expect(waiting.blockers).toMatchObject([{ id: '7', kind: 'permission', permission: { tool: 'command' } }]);

      // The person answered in the TUI: Codex tells every connection, naming no decision.
      t.deliver(resolved);
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(answered(t)).toEqual([]);
      expect(projection.envelopes.map(({ event }) => event)).toContainEqual(settledUnknown);
      const after = monitorFromEvents(projection.envelopes);
      expect(after.blockers).toEqual([]);
      expect(after.status).toBe('working');
      projection.dispose();
      await obs.dispose();
    });

    it('settles a held wait when the app-server rail closes, and on dispose', async () => {
      const closing = controllable(0);
      const closed = await createCodexObserver({ transport: closing.transport, start: { cwd: '/tmp/ws' } });
      const closedProjection = projectAgentEvents(closed);
      closing.deliver(approval);
      closing.fireClose();

      expect(closedProjection.envelopes.map(({ event }) => event)).toContainEqual(settledUnknown);
      closedProjection.dispose();
      await closed.dispose();

      const disposing = controllable(0);
      const disposed = await createCodexObserver({ transport: disposing.transport, start: { cwd: '/tmp/ws' } });
      const outcomes: string[] = [];
      disposed.events.onCandidate(({ event }) => {
        if (event.type === 'interaction:permission-resolved') outcomes.push(event.outcome);
      });
      disposing.deliver(approval);
      await disposed.dispose();
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(outcomes).toEqual(['unknown']);
      expect(answered(disposing)).toEqual([]);
    });

    it('drops a host decision the person beat in the TUI', async () => {
      const t = controllable(0);
      let decide!: (decision: 'approved') => void;
      let signal: AbortSignal | undefined;
      const obs = await createCodexObserver({
        transport: t.transport,
        start: { cwd: '/tmp/ws' },
        onApproval: (request) => {
          signal = request.signal;
          return new Promise((resolve) => {
            decide = resolve;
          });
        },
      });
      const outcomes: string[] = [];
      obs.events.onCandidate(({ event }) => {
        if (event.type === 'interaction:permission-resolved') outcomes.push(event.outcome);
      });
      t.deliver(approval);
      t.deliver(resolved);

      expect(signal?.aborted).toBe(true);
      decide('approved');
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(answered(t)).toEqual([]);
      expect(outcomes).toEqual(['unknown']);
      await obs.dispose();
    });
  });

  it('threadId: resumes a known id and is ready immediately', async () => {
    const t = controllable(0);
    const obs = await createCodexObserver({
      transport: t.transport,
      threadId: 'th-resume-me',
    });
    const projection = projectAgentEvents(obs);
    expect(obs.sessionId).toBe('th-resume-me');
    expect(projection.state.lifecycle).toBe('ready');
    expect(t.calls().some((c) => c.method === 'thread/start')).toBe(false);
    expect(t.calls().some((c) => c.method === 'thread/resume')).toBe(true);
    projection.dispose();
    await obs.dispose();
  });

  it('threadId: a resumed thread that has a name starts with it as its title, and an unnamed one with none', async () => {
    const started = async (thread: Record<string, unknown>) => {
      const t = controllable(0, { thread });
      const obs = await createCodexObserver({ transport: t.transport, threadId: String(thread.id) });
      const projection = projectAgentEvents(obs);
      const event = projection.envelopes
        .map((envelope) => envelope.event)
        .find(({ type }) => type === 'session:started');
      projection.dispose();
      await obs.dispose();
      return event;
    };
    // Nothing says a resumed thread's name again (`thread/started` is a thread that begins, `thread/name/updated` a
    // rename), so the resume's own answer is where its title is read.
    expect(await started({ id: 'th-named', name: '  Port the History view ', turns: [] })).toEqual({
      type: 'session:started',
      nativeSessionId: 'th-named',
      title: 'Port the History view',
    });
    // A thread nobody named, and one whose name is blank, start with no title: its preview is never one.
    const unnamed = { type: 'session:started', nativeSessionId: 'th-unnamed' };
    expect(await started({ id: 'th-unnamed', name: null, preview: 'first words', turns: [] })).toEqual(unnamed);
    expect(await started({ id: 'th-unnamed', name: '   ', preview: 'first words', turns: [] })).toEqual(unnamed);
  });

  it('threadId: a resume at a chosen model and effort asks every thread/resume attempt for them', async () => {
    const t = controllable(1);
    const obs = await createCodexObserver({
      transport: t.transport,
      threadId: 'th-resume-me',
      resumeOverrides: { model: 'chosen-model', effort: 'high' },
    });
    const projection = projectAgentEvents(obs);
    try {
      const resumes = t.calls().filter((call) => call.method === 'thread/resume');
      expect(resumes).toHaveLength(2);
      for (const call of resumes) {
        // #38's resume asks for no turns (`excludeTurns`); the selection rides the same request
        expect(call.params).toEqual({
          threadId: 'th-resume-me',
          excludeTurns: true,
          model: 'chosen-model',
          config: { model_reasoning_effort: 'high' },
        });
      }
      expect(projection.monitorBatches.flatMap((batch) => batch.updates)).toContainEqual(
        expect.objectContaining({ family: 'effort', value: { kind: 'effort', value: 'high', intent: 'configured' } }),
      );
    } finally {
      projection.dispose();
      await obs.dispose();
    }
  });

  it('threadId: a server that refuses excludeTurns gets the full resume, at the chosen model and effort', async () => {
    const t = controllable(0, {}, { server: 'gated' });
    const obs = await createCodexObserver({
      transport: t.transport,
      threadId: 'th-resume-me',
      resumeOverrides: { model: 'chosen-model', effort: 'high' },
    });
    try {
      const resumes = t.calls().filter((call) => call.method === 'thread/resume');
      expect(resumes.length).toBeGreaterThan(1);
      for (const call of resumes) {
        expect(call.params).toMatchObject({
          threadId: 'th-resume-me',
          model: 'chosen-model',
          config: { model_reasoning_effort: 'high' },
        });
      }
      expect(resumes.at(-1)?.params).not.toHaveProperty('excludeTurns');
    } finally {
      await obs.dispose();
    }
  });

  it('rejects threadId + start together', async () => {
    const t = controllable(0);
    await expect(
      createCodexObserver({
        transport: t.transport,
        threadId: 'x',
        start: { cwd: '/tmp' },
      }),
    ).rejects.toThrow(/threadId OR start/);
  });
});

describe.each(['paginated', 'gated'] as const)('createCodexObserver history from a %s app-server', (server) => {
  const historyMethod = (method: string | undefined) =>
    method === 'thread/resume' || method === 'thread/read' || method === 'thread/turns/list';

  it('replays completed resume history to the first subscriber', async () => {
    const t = controllable(
      0,
      {
        thread: {
          id: 'th-history',
          path: '/tmp/rollout-th-history.jsonl',
          turns: [
            {
              id: 'turn-history',
              status: 'completed',
              error: null,
              items: [
                {
                  type: 'userMessage',
                  id: 'user-history',
                  clientId: null,
                  content: [{ type: 'text', text: 'What did we decide?', text_elements: [] }],
                },
                { type: 'agentMessage', id: 'assistant-history', text: 'Use the native resume path.' },
              ],
            },
          ],
        },
      },
      { server },
    );
    const obs = await createCodexObserver({ transport: t.transport, threadId: 'th-history' });
    const projection = projectAgentEvents(obs);
    const events: unknown[] = projection.envelopes
      .filter(({ event }) => event.type !== 'monitor:batch' && event.type !== 'environment:updated')
      .map(({ event }) => event);

    expect(events).toEqual([
      { type: 'session:started', nativeSessionId: 'th-history' },
      { type: 'turn:started', turnId: 'turn-history', prompt: 'What did we decide?' },
      {
        type: 'conversation:assistant-message',
        messageId: 'assistant-history',
        turnId: 'turn-history',
        text: 'Use the native resume path.',
        final: true,
        displayOnly: false,
      },
      { type: 'turn:completed', turnId: 'turn-history' },
    ]);
    expect(projection.state.lastAssistantMessage).toBe('Use the native resume path.');
    expect(projection.envelopes.find(({ event }) => event.type === 'turn:started')?.replay).toBe(true);
    expect(
      t
        .calls()
        .filter(({ method }) => historyMethod(method))
        .map(({ method, params }) => [method, params]),
    ).toEqual(
      server === 'paginated'
        ? [
            ['thread/resume', { threadId: 'th-history', excludeTurns: true }],
            ['thread/turns/list', { threadId: 'th-history', itemsView: 'full', sortDirection: 'asc' }],
          ]
        : [
            ['thread/resume', { threadId: 'th-history', excludeTurns: true }],
            ['thread/resume', { threadId: 'th-history' }],
            ['thread/read', { threadId: 'th-history', includeTurns: true }],
          ],
    );
    projection.dispose();
    await obs.dispose();
  });

  it.each([false, true])('preserves startup and long history before subscription (live turn: %s)', async (liveTurn) => {
    const history = {
      thread: {
        id: 'th-long-history',
        status: { type: 'idle' },
        turns: [
          {
            id: 'turn-old',
            status: 'completed',
            items: [
              { type: 'userMessage', id: 'user-old', content: [{ type: 'text', text: 'Old prompt' }] },
              ...Array.from({ length: 150 }, (_, index) => ({
                type: 'commandExecution',
                id: `command-${index}`,
                command: 'pwd',
                status: 'completed',
                exitCode: 0,
              })),
              { type: 'agentMessage', id: 'assistant-old', text: 'Old answer' },
            ],
          },
        ],
      },
    };
    const t = controllable(0, history, { server });
    const obs = await createCodexObserver({ transport: t.transport, threadId: 'th-long-history' });
    if (liveTurn) {
      // The TUI can start work after attachment but before runtime subscribes.
      t.deliver({ method: 'turn/started', params: { threadId: 'th-long-history', turn: { id: 'turn-live' } } });
      t.deliver({
        method: 'item/completed',
        params: {
          threadId: 'th-long-history',
          turnId: 'turn-live',
          item: { type: 'userMessage', id: 'user-live', content: [{ type: 'text', text: 'New prompt' }] },
        },
      });
    }
    const projection = projectAgentEvents(obs);
    expect(projection.envelopes.length).toBeGreaterThan(256);
    expect(projection.envelopes.some(({ event }) => event.type === 'session:started')).toBe(true);
    expect(projection.monitorBatches.some((batch) => batch.capabilities?.length)).toBe(true);
    expect(projection.envelopes.filter(({ event }) => event.type === 'tool:completed')).toHaveLength(150);
    expect(projection.state.lastAssistantMessage).toBe('Old answer');
    expect(monitorFromEvents(projection.envelopes).status).toBe(liveTurn ? 'working' : 'idle');
    if (liveTurn) {
      expect(projection.state.activeTurn?.id).toBe('turn-live');
      t.deliver({
        method: 'turn/completed',
        params: { threadId: 'th-long-history', turn: { id: 'turn-live', status: 'completed' } },
      });
      expect(monitorFromEvents(projection.envelopes).status).toBe('idle');
    }
    projection.dispose();
    await obs.dispose();
  });

  it.each(['pendingInit', 'running', 'active', 'inProgress'])(
    'does not treat historical subagent status %s as live work',
    async (status) => {
      const t = controllable(
        0,
        {
          thread: {
            id: 'th-history',
            turns: [
              {
                id: 'turn-old',
                status: 'completed',
                items: [
                  {
                    type: 'collabAgentToolCall',
                    id: 'spawn-old',
                    tool: 'spawnAgent',
                    status: 'completed',
                    senderThreadId: 'th-history',
                    receiverThreadIds: ['child-old'],
                    agentsStates: { 'child-old': { status } },
                    model: 'gpt-5.6-sol',
                    reasoningEffort: 'high',
                  },
                ],
              },
            ],
          },
        },
        { server },
      );
      const obs = await createCodexObserver({ transport: t.transport, threadId: 'th-history' });
      const projection = projectAgentEvents(obs);
      const restored = monitorFromEvents(projection.envelopes);
      expect(restored.status).toBe('idle');
      expect(restored.subagents).toMatchObject([
        { id: 'child-old', working: false, modelId: 'gpt-5.6-sol', effort: 'high' },
      ]);
      t.deliver({ method: 'turn/started', params: { threadId: 'child-old', turn: { id: 'child-live-turn' } } });
      expect(monitorFromEvents(projection.envelopes).status).toBe('working');
      t.deliver({
        method: 'turn/completed',
        params: { threadId: 'child-old', turn: { id: 'child-live-turn', status: 'completed' } },
      });
      expect(monitorFromEvents(projection.envelopes).status).toBe('idle');
      projection.dispose();
      await obs.dispose();
    },
  );

  it('applies the latest rollout context after replaying old compaction items', async () => {
    const context = vi.spyOn(rolloutContext, 'readLastCodexContextWindow').mockResolvedValue({
      type: 'context-window:updated',
      usedTokens: 42,
      capacityTokens: 100,
    });
    const t = controllable(
      0,
      {
        thread: {
          id: 'th-history',
          path: '/tmp/rollout-history.jsonl',
          turns: [{ id: 'turn-old', status: 'completed', items: [{ type: 'contextCompaction', id: 'compact-old' }] }],
        },
      },
      { server },
    );
    try {
      const obs = await createCodexObserver({ transport: t.transport, threadId: 'th-history' });
      const projection = projectAgentEvents(obs);
      expect(monitorFromEvents(projection.envelopes).context).toMatchObject({ usedTokens: 42, capacityTokens: 100 });
      projection.dispose();
      await obs.dispose();
    } finally {
      context.mockRestore();
    }
  });

  it('keeps connection loss newer than deferred history evidence', async () => {
    const t = controllable(
      0,
      {
        thread: {
          id: 'th-history',
          turns: [{ id: 'turn-old', status: 'completed', items: [{ type: 'contextCompaction', id: 'compact-old' }] }],
        },
      },
      { server },
    );
    const obs = await createCodexObserver({ transport: t.transport, threadId: 'th-history' });
    t.fireClose();
    const projection = projectAgentEvents(obs);
    expect(projection.monitorBatches.at(-1)).toMatchObject({ readiness: 'degraded', completeness: 'unavailable' });
    projection.dispose();
    await obs.dispose();
  });

  it('queues live notifications until history replay finishes, without replay overlap', async () => {
    const history = {
      thread: {
        id: 'th-history',
        turns: [
          {
            id: 'turn-old',
            status: 'completed',
            items: [
              {
                type: 'userMessage',
                id: 'user-old',
                content: [{ type: 'text', text: 'Old prompt' }],
              },
              { type: 'agentMessage', id: 'assistant-old', text: 'Old answer' },
            ],
          },
          {
            id: 'turn-overlap',
            status: 'completed',
            items: [
              {
                type: 'userMessage',
                id: 'user-overlap',
                content: [{ type: 'text', text: 'Overlapping prompt' }],
              },
              { type: 'agentMessage', id: 'assistant-overlap', text: 'Overlapping answer' },
            ],
          },
        ],
      },
    };
    const t = controllable(0, history, { deferRead: true, server });
    const creating = createCodexObserver({ transport: t.transport, threadId: 'th-history' });

    await vi.waitFor(() => expect(t.historyRequested()).toBe(true));

    // This completed turn is already in the eventual history read and must
    // not be reduced a second time when the replay barrier drains.
    t.deliver({
      jsonrpc: '2.0',
      method: 'turn/started',
      params: { threadId: 'th-history', turn: { id: 'turn-overlap' } },
    });
    t.deliver({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'th-history',
        turnId: 'turn-overlap',
        item: {
          type: 'userMessage',
          id: 'user-overlap',
          content: [{ type: 'text', text: 'Overlapping prompt' }],
        },
      },
    });
    t.deliver({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'th-history',
        turnId: 'turn-overlap',
        item: { type: 'agentMessage', id: 'assistant-overlap', text: 'Overlapping answer' },
      },
    });
    t.deliver({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { threadId: 'th-history', turn: { id: 'turn-overlap', status: 'completed' } },
    });

    // This turn is not in the read snapshot and must land strictly after all
    // replayed history.
    t.deliver({
      jsonrpc: '2.0',
      method: 'turn/started',
      params: { threadId: 'th-history', turn: { id: 'turn-live' } },
    });
    t.deliver({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'th-history',
        turnId: 'turn-live',
        item: {
          type: 'userMessage',
          id: 'user-live',
          content: [{ type: 'text', text: 'Live prompt' }],
        },
      },
    });
    t.deliver({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'th-history',
        turnId: 'turn-live',
        item: { type: 'agentMessage', id: 'assistant-live', text: 'Live answer' },
      },
    });
    t.deliver({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { threadId: 'th-history', turn: { id: 'turn-live', status: 'completed' } },
    });

    t.releaseRead();
    const obs = await creating;
    const events: Array<{ replay?: boolean | undefined; event: { type: string; text?: string | undefined } }> = [];
    obs.events.onCandidate((envelope) => events.push(envelope));

    expect(
      events
        .filter((envelope) => envelope.event.type === 'conversation:assistant-message')
        .map((envelope) => ({ text: envelope.event.text, replay: envelope.replay })),
    ).toEqual([
      { text: 'Old answer', replay: true },
      { text: 'Overlapping answer', replay: true },
      { text: 'Live answer', replay: undefined },
    ]);
    expect(events.filter((envelope) => envelope.event.type === 'turn:completed')).toHaveLength(3);
    await obs.dispose();
  });
});

describe('createCodexObserver paginated history (0.151.0 and later) with a full-hydration fallback', () => {
  const turn = (id: string, text: string) => ({
    id,
    status: 'completed',
    items: [
      { type: 'userMessage', id: `user-${id}`, content: [{ type: 'text', text: `prompt ${id}` }] },
      { type: 'agentMessage', id: `assistant-${id}`, text },
    ],
  });
  const stored = (...turns: unknown[]) => ({ thread: { id: 'th-paged', path: '/tmp/rollout-paged.jsonl', turns } });
  const replayedAnswers = (projection: ReturnType<typeof projectAgentEvents>) =>
    projection.envelopes
      .filter(({ event }) => event.type === 'conversation:assistant-message')
      .map(({ event, replay }) => [(event as { text?: string }).text, replay]);
  const requests = (t: ReturnType<typeof controllable>, method: string) =>
    t.calls().filter((call) => call.method === method);

  it.each(['paginated', 'gated'] as const)(
    'resumes a thread it just created without hydrating any history (%s server)',
    async (server) => {
      const t = controllable(0, {}, { server });
      const obs = await createCodexObserver({ transport: t.transport, start: { cwd: '/tmp/ws' } });
      const projection = projectAgentEvents(obs);
      expect(projection.state.lifecycle).toBe('ready');
      expect(requests(t, 'thread/resume').map(({ params }) => params)).toEqual(
        server === 'paginated'
          ? [{ threadId: 'th-owned', excludeTurns: true }]
          : [{ threadId: 'th-owned', excludeTurns: true }, { threadId: 'th-owned' }],
      );
      expect(requests(t, 'thread/turns/list')).toEqual([]);
      expect(requests(t, 'thread/read')).toEqual([]);
      projection.dispose();
      await obs.dispose();
    },
  );

  it('falls back once on a gated server and keeps retrying a thread that has no rollout yet', async () => {
    const t = controllable(3, stored(turn('t1', 'first')), { server: 'gated' });
    const obs = await createCodexObserver({ transport: t.transport });
    const projection = projectAgentEvents(obs);
    t.deliver(threadStarted);

    await vi.waitFor(() => expect(projection.state.lifecycle).toBe('ready'), { timeout: 5000 });
    const resumes = requests(t, 'thread/resume').map(({ params }) => params);
    // One refused excludeTurns, then the deprecated resume until the rollout exists.
    expect(resumes[0]).toEqual({ threadId: 'th-1', excludeTurns: true });
    expect(resumes.slice(1)).toEqual(Array.from({ length: 4 }, () => ({ threadId: 'th-1' })));
    expect(requests(t, 'thread/read').map(({ params }) => params)).toEqual([{ threadId: 'th-1', includeTurns: true }]);
    expect(requests(t, 'thread/turns/list')).toEqual([]);
    expect(replayedAnswers(projection)).toEqual([['first', true]]);
    projection.dispose();
    await obs.dispose();
  });

  it('pages oldest first by nextCursor and replays every page in order before live traffic', async () => {
    const t = controllable(0, stored(turn('t1', 'first'), turn('t2', 'second'), turn('t3', 'third')), {
      pageSize: 1,
    });
    const obs = await createCodexObserver({ transport: t.transport, threadId: 'th-paged' });
    t.deliver({
      method: 'item/completed',
      params: { threadId: 'th-paged', turnId: 't4', item: { type: 'agentMessage', id: 'live', text: 'live' } },
    });
    const projection = projectAgentEvents(obs);

    expect(requests(t, 'thread/turns/list').map(({ params }) => params)).toEqual([
      { threadId: 'th-paged', itemsView: 'full', sortDirection: 'asc' },
      { threadId: 'th-paged', itemsView: 'full', sortDirection: 'asc', cursor: '1' },
      { threadId: 'th-paged', itemsView: 'full', sortDirection: 'asc', cursor: '2' },
    ]);
    expect(replayedAnswers(projection)).toEqual([
      ['first', true],
      ['second', true],
      ['third', true],
      ['live', undefined],
    ]);
    expect(obs.threadPath()).toBe('/tmp/rollout-paged.jsonl');
    expect(requests(t, 'thread/read')).toEqual([]);
    projection.dispose();
    await obs.dispose();
  });

  const historyDiagnostics = (projection: ReturnType<typeof projectAgentEvents>) =>
    projection.state.diagnostics
      .filter(({ code }) => code === 'codex-history-incomplete')
      .map(({ message }) => message);

  it('reads the whole history once in full when the server answers a later page with an error', async () => {
    const t = controllable(0, stored(turn('t1', 'first'), turn('t2', 'second (latest)')), {
      pageSize: 1,
      turnsListError: { page: 1, code: -32603, message: 'internal error' },
    });
    const obs = await createCodexObserver({ transport: t.transport, threadId: 'th-paged' });
    const projection = projectAgentEvents(obs);
    expect(projection.state.lifecycle).toBe('ready');
    expect(replayedAnswers(projection)).toEqual([
      ['first', true],
      ['second (latest)', true],
    ]);
    expect(projection.state.lastAssistantMessage).toBe('second (latest)');
    expect(requests(t, 'thread/read').map(({ params }) => params)).toEqual([
      { threadId: 'th-paged', includeTurns: true },
    ]);
    expect(historyDiagnostics(projection)).toEqual([]);
    projection.dispose();
    await obs.dispose();
  });

  it.each([1, 0])(
    'replays the pages it has and reports the history incomplete when page %i and the full read both fail',
    async (page) => {
      const t = controllable(0, stored(turn('t1', 'first'), turn('t2', 'second (latest)')), {
        pageSize: 1,
        turnsListError: { page, code: -32603, message: 'internal error' },
        threadReadError: { code: -32603, message: 'internal error' },
      });
      const obs = await createCodexObserver({ transport: t.transport, threadId: 'th-paged' });
      const projection = projectAgentEvents(obs);
      expect(projection.state.lifecycle).toBe('ready');
      expect(replayedAnswers(projection)).toEqual(page === 1 ? [['first', true]] : []);
      expect(historyDiagnostics(projection)).toEqual([
        `Codex thread history could not be read in full (server error -32603); ${page} earliest turn(s) were replayed and later ones are missing.`,
      ]);
      const reported = projection.envelopes.find(({ event }) => event.type === 'adapter:native-event');
      expect(reported?.replay).toBeUndefined();
      expect(reported?.event).toMatchObject({ adapter: 'codex', nativeType: 'thread.history.incomplete' });
      projection.dispose();
      await obs.dispose();
    },
  );

  it('asks nothing more of a server that never answered a page, and reports the history incomplete', async () => {
    const t = controllable(0, stored(turn('t1', 'first'), turn('t2', 'second (latest)')), {
      pageSize: 1,
      turnsListUnanswered: 1,
    });
    const creating = createCodexObserver({ transport: t.transport, threadId: 'th-paged' });
    await vi.waitFor(() => expect(requests(t, 'thread/turns/list')).toHaveLength(2));
    t.fireClose();
    const obs = await creating;
    const projection = projectAgentEvents(obs);
    expect(replayedAnswers(projection)).toEqual([['first', true]]);
    expect(requests(t, 'thread/read')).toEqual([]);
    expect(historyDiagnostics(projection)).toEqual([
      'Codex thread history could not be read in full (connection lost); 1 earliest turn(s) were replayed and later ones are missing.',
    ]);
    projection.dispose();
    await obs.dispose();
  });

  it('stops at a cursor it has already followed and replays a repeated turn once', async () => {
    const t = controllable(0, stored(turn('t1', 'first')), { repeatCursor: true });
    const obs = await createCodexObserver({ transport: t.transport, threadId: 'th-paged' });
    const projection = projectAgentEvents(obs);
    expect(requests(t, 'thread/turns/list')).toHaveLength(2);
    expect(replayedAnswers(projection)).toEqual([['first', true]]);
    projection.dispose();
    await obs.dispose();
  });

  it('stops paging a server whose cursors outlast the page limit, and reports the history incomplete', async () => {
    const { pages } = CODEX_HISTORY_LIMITS;
    const t = controllable(0, stored(), { distinctPages: pages * 5 });
    const obs = await createCodexObserver({ transport: t.transport, threadId: 'th-paged' });
    const projection = projectAgentEvents(obs);
    expect(projection.state.lifecycle).toBe('ready');
    expect(requests(t, 'thread/turns/list')).toHaveLength(pages);
    expect(requests(t, 'thread/read')).toEqual([]);
    expect(replayedAnswers(projection)).toHaveLength(pages);
    expect(projection.state.lastAssistantMessage).toBe(String(pages - 1));
    expect(historyDiagnostics(projection)).toEqual([
      `Codex thread history could not be read in full (stopped after ${pages} pages); ${pages} earliest turn(s) were replayed and later ones are missing.`,
    ]);
    projection.dispose();
    await obs.dispose();
  });

  it('reads the full history when the server takes excludeTurns but does not know thread/turns/list', async () => {
    const t = controllable(0, stored(turn('t1', 'first')), {
      turnsListError: { page: 0, code: -32601, message: 'method not found' },
    });
    const obs = await createCodexObserver({ transport: t.transport, threadId: 'th-paged' });
    const projection = projectAgentEvents(obs);
    expect(requests(t, 'thread/read').map(({ params }) => params)).toEqual([
      { threadId: 'th-paged', includeTurns: true },
    ]);
    expect(replayedAnswers(projection)).toEqual([['first', true]]);
    expect(historyDiagnostics(projection)).toEqual([]);
    projection.dispose();
    await obs.dispose();
  });

  it('reports the history incomplete when that full read fails, since the excluded resume carried no turns', async () => {
    const t = controllable(0, stored(turn('t1', 'first')), {
      turnsListError: { page: 0, code: -32601, message: 'method not found' },
      threadReadError: { code: -32603, message: 'internal error' },
    });
    const obs = await createCodexObserver({ transport: t.transport, threadId: 'th-paged' });
    const projection = projectAgentEvents(obs);
    expect(replayedAnswers(projection)).toEqual([]);
    expect(historyDiagnostics(projection)).toHaveLength(1);
    projection.dispose();
    await obs.dispose();
  });

  it('keeps the hydrated resume as the whole history on a gated server whose full read fails', async () => {
    const t = controllable(0, stored(turn('t1', 'first')), {
      server: 'gated',
      threadReadError: { code: -32603, message: 'internal error' },
    });
    const obs = await createCodexObserver({ transport: t.transport, threadId: 'th-paged' });
    const projection = projectAgentEvents(obs);
    expect(replayedAnswers(projection)).toEqual([['first', true]]);
    expect(historyDiagnostics(projection)).toEqual([]);
    projection.dispose();
    await obs.dispose();
  });
});

describe('observer run briefing', () => {
  it('closes a failed bootstrap before a conflicting MCP server can load', async () => {
    const server = controllable(0, {}, { config: { mcp_servers: { field: { url: 'private native config' } } } });
    const close = vi.spyOn(server.transport, 'close');
    await expect(
      createCodexObserver({
        transport: server.transport,
        start: { cwd: '/x', mcpServers: { field: { command: 'door' } } },
      }),
    ).rejects.toMatchObject({ code: 'CONFLICTING_LAUNCH_FIELD' });
    expect(close).toHaveBeenCalledOnce();
    expect(server.calls().some((call) => call.method === 'thread/start')).toBe(false);
  });

  describe('under withhold, on the connection it already holds', () => {
    const servers = { field: { command: 'door' } };
    const fullBriefing = { mcpServers: servers, allowTools: ['field/*'], instructions: 'role' };

    it('starts without the servers a native name collides with, and keeps the instructions', async () => {
      const server = controllable(0, {}, { config: { mcp_servers: { field: { url: 'private native config' } } } });
      const close = vi.spyOn(server.transport, 'close');
      const observer = await createCodexObserver({
        transport: server.transport,
        briefingRefusal: 'withhold',
        start: { cwd: '/x', ...fullBriefing },
      });
      try {
        expect(server.calls().filter((call) => call.method === 'initialize')).toHaveLength(1);
        const start = server.calls().find((call) => call.method === 'thread/start')!;
        expect(start.params).toMatchObject({ developerInstructions: 'role' });
        expect(JSON.stringify(start.params)).not.toContain('door');
        expect(observer.briefingWithheld).toEqual([
          { field: 'mcpServers', code: 'CONFLICTING_LAUNCH_FIELD' },
          { field: 'allowTools', code: 'CONFLICTING_LAUNCH_FIELD' },
        ]);
        expect(observer.briefing).toEqual({ instructions: 'role' });
        expect(close).not.toHaveBeenCalled();
      } finally {
        await observer.dispose();
      }
    });

    it('resumes bare the same way', async () => {
      const server = controllable(0, {}, { config: { mcp_servers: { field: { url: 'x' } } } });
      const observer = await createCodexObserver({
        transport: server.transport,
        briefingRefusal: 'withhold',
        threadId: 'existing',
        resumeOverrides: { cwd: '/x', mcpServers: servers },
      });
      try {
        const resume = server.calls().find((call) => call.method === 'thread/resume')!;
        expect(JSON.stringify(resume.params)).not.toContain('door');
        expect(observer.briefingWithheld).toEqual([{ field: 'mcpServers', code: 'CONFLICTING_LAUNCH_FIELD' }]);
        expect(observer.briefing).toEqual({});
      } finally {
        await observer.dispose();
      }
    });

    it("asks config/read about the pane's directory and leaves it out of a typed resume", async () => {
      const server = controllable(0);
      const observer = await createCodexObserver({
        transport: server.transport,
        threadId: 'existing',
        configCwd: '/pane',
        resumeOverrides: { mcpServers: servers },
      });
      try {
        expect(server.calls().find((call) => call.method === 'config/read')!.params).toMatchObject({ cwd: '/pane' });
        expect(server.calls().find((call) => call.method === 'thread/resume')!.params).not.toHaveProperty('cwd');
      } finally {
        await observer.dispose();
      }
    });

    it('moves nothing once every field was withheld: the directory rode only for the briefing', async () => {
      const server = controllable(0, {}, { config: { mcp_servers: { field: { url: 'x' } } } });
      const observer = await createCodexObserver({
        transport: server.transport,
        briefingRefusal: 'withhold',
        threadId: 'existing',
        resumeOverrides: { cwd: '/x', mcpServers: servers },
      });
      try {
        expect(server.calls().find((call) => call.method === 'thread/resume')!.params).not.toHaveProperty('cwd');
      } finally {
        await observer.dispose();
      }
    });

    it('still refuses without the policy', async () => {
      const server = controllable(0, {}, { config: { mcp_servers: { field: { url: 'x' } } } });
      await expect(
        createCodexObserver({ transport: server.transport, start: { cwd: '/x', mcpServers: servers } }),
      ).rejects.toMatchObject({ code: 'CONFLICTING_LAUNCH_FIELD' });
    });

    it('says nothing when nothing was withheld', async () => {
      const server = controllable(0);
      const observer = await createCodexObserver({
        transport: server.transport,
        briefingRefusal: 'withhold',
        start: { cwd: '/x', mcpServers: servers },
      });
      try {
        expect(observer.briefingWithheld).toEqual([]);
        expect(observer.briefing).toEqual({ mcpServers: servers });
        expect(JSON.stringify(server.calls().find((call) => call.method === 'thread/start')!.params)).toContain('door');
      } finally {
        await observer.dispose();
      }
    });
  });

  it('surfaces an explicit briefing resume failure instead of retrying rejected config forever', async () => {
    const server = controllable(1);
    const close = vi.spyOn(server.transport, 'close');
    await expect(
      createCodexObserver({
        transport: server.transport,
        threadId: 'missing',
        resumeOverrides: { instructions: 'new role' },
      }),
    ).rejects.toThrow();
    expect(server.resumeAttempts()).toBe(1);
    expect(close).toHaveBeenCalledOnce();
  });

  it.each([false, true])('briefs the owned thread before the TUI can join (resume=%s)', async (resume) => {
    const server = controllable(0, {}, { server: 'gated' });
    const briefing = {
      mcpServers: { field: { command: 'door' } },
      allowTools: ['field/*'],
      instructions: 'new role',
      effort: 'high',
    };
    const observer = await createCodexObserver({
      transport: server.transport,
      ...(resume
        ? { threadId: 'existing', resumeOverrides: { cwd: '/x', ...briefing } }
        : { start: { cwd: '/x', ...briefing } }),
    });
    try {
      const requests = server.calls().filter((call) => call.method === (resume ? 'thread/resume' : 'thread/start'));
      expect(requests.length).toBeGreaterThan(0);
      for (const call of requests)
        expect(call.params).toMatchObject({
          developerInstructions: 'new role',
          config: {
            model_reasoning_effort: 'high',
            'mcp_servers.field': { command: 'door', default_tools_approval_mode: 'approve' },
          },
        });
    } finally {
      await observer.dispose();
    }
  });
});

describe('a brief that changed since the thread heard one', () => {
  /** The rollout of a thread that was told `brief` with its context. */
  async function heard(brief: string): Promise<string> {
    const path = join(await mkdtemp(join(tmpdir(), 'codex-heard-')), 'rollout.jsonl');
    const content = [{ type: 'input_text', text: brief }];
    const records = [
      { type: 'response_item', payload: { type: 'message', role: 'developer', content } },
      { type: 'turn_context', payload: { cwd: '/x' } },
    ];
    await writeFile(path, records.map((record) => `${JSON.stringify(record)}\n`).join(''));
    return path;
  }
  const told = (t: ReturnType<typeof controllable>) =>
    t
      .calls()
      .filter((call) => call.method === 'thread/inject_items')
      .map((call) => {
        const { threadId, items } = call.params as { threadId: string; items: { content: { text: string }[] }[] };
        return [threadId, items[0]!.content[0]!.text.split('\n').at(-1)];
      });
  const resume = async (instructions: string | undefined, options: ControllableOptions = {}) => {
    const t = controllable(0, { thread: { id: 'th-1', path: await heard('the first brief'), turns: [] } }, options);
    const obs = await createCodexObserver({
      transport: t.transport,
      threadId: 'th-1',
      resumeOverrides: { cwd: '/x', ...(instructions === undefined ? {} : { instructions }) },
    });
    return { t, obs };
  };

  it('is told at the resume, before the run takes a prompt', async () => {
    const { t, obs } = await resume('the second brief');
    expect(told(t)).toEqual([['th-1', 'the second brief']]);
    await obs.dispose();
  });

  it.each([
    ['the same brief', 'the first brief'],
    ['no brief', undefined],
  ])('is not told to a run with %s', async (_, instructions) => {
    const { t, obs } = await resume(instructions);
    expect(told(t)).toEqual([]);
    await obs.dispose();
  });

  it('is told to a thread the person resumes in the pane, and not to one begun or forked there', async () => {
    const { t, obs } = await resume('the second brief');
    await obs.followThread({ id: 'th-new' }, 'new');
    await obs.followThread({ id: 'th-forked' }, 'fork');
    expect(told(t)).toHaveLength(1);
    await obs.followThread({ id: 'th-older' }, 'resume');
    expect(told(t).slice(1)).toEqual([['th-older', 'the second brief']]);
    await obs.dispose();
  });

  it('is said to be untold when Codex refuses it, and the thread is joined all the same', async () => {
    const { obs } = await resume('the second brief', { injectError: { code: -32600, message: 'not here' } });
    const projection = projectAgentEvents(obs);
    expect(
      projection.envelopes.flatMap(({ event }) =>
        event.type === 'session:started' ? [event.type] : 'diagnostic' in event ? [event.diagnostic?.code] : [],
      ),
    ).toEqual(['session:started', 'codex-brief-untold']);
    projection.dispose();
    await obs.dispose();
  });
});

describe('createCodexObserver follows the thread its TUI moves to', () => {
  /** The fake app-server, with `thread/resume` of the named threads refused as not yet resumable (no rollout). */
  function withUnresumable(t: ReturnType<typeof controllable>, ...unresumable: string[]) {
    const refused: string[] = [];
    const transport: Transport = {
      send: (message) => {
        const msg = message as { id?: number; method?: string; params?: { threadId?: unknown } };
        if (msg.method === 'thread/resume' && unresumable.includes(String(msg.params?.threadId))) {
          refused.push(String(msg.params?.threadId));
          queueMicrotask(() =>
            t.deliver({ jsonrpc: '2.0', id: msg.id, error: { code: -1, message: 'no rollout found for thread id' } }),
          );
          return;
        }
        t.transport.send(message);
      },
      onMessage: (handler) => t.transport.onMessage(handler),
      onClose: (handler) => t.transport.onClose(handler),
      close: () => t.transport.close(),
    };
    return { transport, refused: () => refused.length };
  }
  const resumed = (t: ReturnType<typeof controllable>) =>
    t
      .calls()
      .filter((call) => call.method === 'thread/resume')
      .map((call) => (call.params as { threadId?: string }).threadId);
  const starts = (projection: ReturnType<typeof projectAgentEvents>) =>
    projection.envelopes
      .filter((envelope) => envelope.event.type === 'session:started')
      .map(({ event, nativeSessionId }) => ({ event, nativeSessionId }));

  it.each([
    ['new', 'th-new'],
    ['resume', 'th-resumed'],
    ['fork', 'th-forked'],
  ] as const)('a %s thread moves the observer, said as a rebind with the move as its source', async (move, id) => {
    const t = controllable(0);
    const obs = await createCodexObserver({ transport: t.transport, threadId: 'th-1' });
    const projection = projectAgentEvents(obs);
    await obs.followThread({ id, name: 'the next one', ...(move === 'fork' ? { forkedFromId: 'th-1' } : {}) }, move);
    expect(obs.sessionId).toBe(id);
    expect(starts(projection)).toEqual([
      { event: { type: 'session:started', nativeSessionId: 'th-1' }, nativeSessionId: 'th-1' },
      {
        event: { type: 'session:started', nativeSessionId: id, title: 'the next one', startSource: move, rebind: true },
        nativeSessionId: id,
      },
    ]);
    // the new thread is attached with its history; the old one is left, never unsubscribed
    expect(resumed(t)).toEqual(['th-1', id]);
    expect(t.calls().some((call) => call.method === 'thread/unsubscribe')).toBe(false);
    expect(safeParseAgentEvent('session:started', starts(projection)[1]!.event).success).toBe(true);
    projection.dispose();
    await obs.dispose();
  });

  describe('a thread the TUI left', () => {
    const unsubscribed = (t: ReturnType<typeof controllable>) =>
      t
        .calls()
        .filter((call) => call.method === 'thread/unsubscribe')
        .map((call) => (call.params as { threadId?: string }).threadId);
    const observe = (t: ReturnType<typeof controllable>, briefing: AgentRunBriefing) =>
      createCodexObserver({
        transport: t.transport,
        threadId: 'th-1',
        resumeOverrides: { cwd: '/x', ...briefing },
      });
    const OWN_SERVER = { mcpServers: { field: { command: 'door' } } };

    it('is left here too in a run with its own tool servers, so that Codex ends the ones it holds', async () => {
      const t = controllable(0);
      const obs = await observe(t, OWN_SERVER);
      await obs.followThread({ id: 'th-2' }, 'new');
      // the TUI may stay where it came from, as after a /fork, and says when it does not
      expect(unsubscribed(t)).toEqual([]);
      obs.leaveThread('th-1');
      expect(unsubscribed(t)).toEqual(['th-1']);
      await obs.dispose();
    });

    it('is left only once the run is elsewhere, for a TUI that leaves before it goes (0.144.0)', async () => {
      const t = controllable(0);
      const obs = await observe(t, OWN_SERVER);
      obs.leaveThread('th-1');
      expect(unsubscribed(t)).toEqual([]);
      await obs.followThread({ id: 'th-2' }, 'new');
      expect(unsubscribed(t)).toEqual(['th-1']);
      await obs.followThread({ id: 'th-3' }, 'resume');
      expect(unsubscribed(t)).toEqual(['th-1']);
      await obs.dispose();
    });

    it.each([
      ['no briefing', {}],
      ['instructions alone', { instructions: 'role' }],
    ])('stays as it was in a run with %s', async (_, briefing) => {
      const t = controllable(0);
      const obs = await observe(t, briefing);
      obs.leaveThread('th-1');
      await obs.followThread({ id: 'th-2' }, 'new');
      obs.leaveThread('th-1');
      expect(unsubscribed(t)).toEqual([]);
      await obs.dispose();
    });
  });

  function deliverTurn(t: ReturnType<typeof controllable>, threadId: string, turnId: string) {
    // a turn is said once its prompt is: Codex starts the turn, then completes the user message that starts it
    t.deliver({ jsonrpc: '2.0', method: 'turn/started', params: { threadId, turn: { id: turnId } } });
    t.deliver({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId,
        turnId,
        item: { type: 'userMessage', id: `user-${turnId}`, content: [{ type: 'text', text: 'go' }] },
      },
    });
  }

  it.each([
    { ephemeral: true, threadSource: 'user' },
    { attachToSource: true, threadSource: 'tui_side_chat' },
  ])('keeps the parent stream when /side returns without a resume ($threadSource)', async (params) => {
    const t = controllable(0);
    const obs = await createCodexObserver({ transport: t.transport, threadId: 'th-1' });
    const projection = projectAgentEvents(obs);
    const tap = codexThreadMoves(() => obs);
    tap.clientMessage({ id: 7, method: 'thread/fork', params: { threadId: 'th-1', ...params } });
    tap.serverReader.message({ id: 7, result: { thread: { id: 'th-side', forkedFromId: 'th-1' } } });
    deliverTurn(t, 'th-side', 'turn-side');
    deliverTurn(t, 'th-1', 'turn-parent');
    await vi.waitFor(() =>
      expect(
        projection.envelopes.filter((e) => e.event.type === 'turn:started').map((e) => [e.turnId, e.nativeSessionId]),
      ).toEqual([['turn-parent', 'th-1']]),
    );
    expect(resumed(t)).toEqual(['th-1']);
    projection.dispose();
    await obs.dispose();
  });

  it('drives its events from the new thread alone once it moved', async () => {
    const t = controllable(0);
    const obs = await createCodexObserver({ transport: t.transport, threadId: 'th-1' });
    const projection = projectAgentEvents(obs);
    await obs.followThread({ id: 'th-2' }, 'new');
    deliverTurn(t, 'th-1', 'turn-old');
    deliverTurn(t, 'th-2', 'turn-new');
    await vi.waitFor(() =>
      expect(
        projection.envelopes.filter((e) => e.event.type === 'turn:started').map((e) => [e.turnId, e.nativeSessionId]),
      ).toEqual([['turn-new', 'th-2']]),
    );
    projection.dispose();
    await obs.dispose();
  });

  it.each([
    ['new', { inputTokens: 90, outputTokens: 10 }],
    // Their first count holds what was used before this run went there.
    ['fork', { gap: 'baseline' }],
    ['resume', { gap: 'baseline' }],
  ] as const)('knows what the first answer used in a thread begun in the run alone (%s)', async (move, pricing) => {
    const t = controllable(0, { thread: { id: 'th-2' } });
    const obs = await createCodexObserver({ transport: t.transport, threadId: 'th-1' });
    const projection = projectAgentEvents(obs);
    await obs.followThread({ id: 'th-2' }, move);
    const used = { totalTokens: 100, inputTokens: 90, cachedInputTokens: 0, outputTokens: 10 };
    const params = { threadId: 'th-2', tokenUsage: { total: used, last: used } };
    t.deliver({ jsonrpc: '2.0', method: 'thread/tokenUsage/updated', params });
    const counted = projection.envelopes
      .flatMap(({ event }) => (event.type === 'monitor:batch' ? event.batch.updates : []))
      .flatMap((update) => (update.family === 'usage' && update.operation === 'upsert' ? [update.value.pricing] : []));
    expect(counted).toEqual([expect.objectContaining(pricing)]);
    projection.dispose();
    await obs.dispose();
  });

  it("moves nothing for a sub-agent's thread or for the thread it observes", async () => {
    const t = controllable(0);
    const obs = await createCodexObserver({ transport: t.transport, threadId: 'th-1' });
    const projection = projectAgentEvents(obs);
    await obs.followThread({ id: 'th-child', parentThreadId: 'th-1' }, 'resume');
    await obs.followThread(
      { id: 'th-child-2', source: { subAgent: { thread_spawn: { parent_thread_id: 'th-1' } } } },
      'new',
    );
    await obs.followThread({ id: 'th-1' }, 'resume');
    expect(obs.sessionId).toBe('th-1');
    expect(resumed(t)).toEqual(['th-1']);
    expect(starts(projection)).toHaveLength(1);
    projection.dispose();
    await obs.dispose();
  });

  it('binds a thread before any is attached, as a picker chooses: no rebind', async () => {
    const t = controllable(0);
    const obs = await createCodexObserver({ transport: t.transport });
    const projection = projectAgentEvents(obs);
    expect(obs.sessionId).toBeUndefined();
    await obs.followThread({ id: 'th-picked' }, 'resume');
    expect(obs.sessionId).toBe('th-picked');
    expect(starts(projection)).toEqual([
      { event: { type: 'session:started', nativeSessionId: 'th-picked' }, nativeSessionId: 'th-picked' },
    ]);
    projection.dispose();
    await obs.dispose();
  });

  it('lets a later move supersede one still waiting for its thread, which then says nothing', async () => {
    const t = controllable(0);
    const blank = withUnresumable(t, 'th-blank');
    const obs = await createCodexObserver({ transport: blank.transport, threadId: 'th-1' });
    const projection = projectAgentEvents(obs);
    // a `/new` thread has no rollout before its first prompt: its attach waits, retrying
    const waiting = obs.followThread({ id: 'th-blank' }, 'new');
    await vi.waitFor(() => expect(blank.refused()).toBeGreaterThan(0));
    await obs.followThread({ id: 'th-3' }, 'resume');
    await waiting;
    expect(obs.sessionId).toBe('th-3');
    const tries = blank.refused();
    await new Promise((resolve) => setTimeout(resolve, 450));
    expect(blank.refused()).toBe(tries);
    expect(starts(projection).map(({ event }) => event)).toEqual([
      { type: 'session:started', nativeSessionId: 'th-1' },
      { type: 'session:started', nativeSessionId: 'th-3', startSource: 'resume', rebind: true },
    ]);
    projection.dispose();
    await obs.dispose();
  });
});

describe('the row of a run, by its turns', () => {
  const item = (method: 'item/started' | 'item/completed', turnId: string, value: Record<string, unknown>) => ({
    method,
    params: { threadId: 'th-owned', turnId, item: value },
  });
  const started = (turnId: string) => ({
    method: 'turn/started',
    params: { threadId: 'th-owned', turn: { id: turnId, items: [], status: 'inProgress' } },
  });
  const prompt = (turnId: string) => [
    started(turnId),
    item('item/completed', turnId, {
      type: 'userMessage',
      id: `u-${turnId}`,
      content: [{ type: 'text', text: 'go' }],
    }),
  ];
  const ended = (turnId: string, status: 'completed' | 'interrupted' | 'failed') => ({
    method: 'turn/completed',
    params: { threadId: 'th-owned', turn: { id: turnId, items: [], status, error: null } },
  });
  const command = { type: 'commandExecution', id: 'exec-cmd', command: 'sleep 60', status: 'inProgress' };
  async function run() {
    const t = controllable(0);
    const obs = await createCodexObserver({ transport: t.transport, start: { cwd: '/tmp/ws' } });
    const projection = projectAgentEvents(obs);
    return {
      deliver: (...messages: readonly unknown[]) => messages.forEach((message) => t.deliver(message)),
      row: () => monitorFromEvents(projection.envelopes),
      tools: () =>
        projection.envelopes.flatMap(({ event }) =>
          event.type === 'tool:completed' || event.type === 'tool:failed' ? [event.type] : [],
        ),
      move: (id: string) => obs.followThread({ id }, 'resume'),
      async end() {
        projection.dispose();
        await obs.dispose();
      },
    };
  }

  it.each([
    ['completed', 'idle'],
    ['interrupted', 'idle'],
    ['failed', 'blocked'],
  ] as const)('works from the start of a turn no message begins, as a goal starts its own (%s)', async (end, row) => {
    const one = await run();
    expect(one.row().status).toBe('idle');
    one.deliver(started('t1'));
    expect(one.row()).toMatchObject({ status: 'working', activity: { line: 'Working' } });
    one.deliver(ended('t1', end));
    expect(one.row().status).toBe(row);
    await one.end();
  });

  it('leaves such a turn behind with the thread the TUI left', async () => {
    const one = await run();
    one.deliver(started('t1'));
    await one.move('th-2');
    expect(one.row().status).toBe('idle');
    await one.end();
  });

  it.each([
    ['an MCP call', { type: 'mcpToolCall', id: 'exec-mcp', tool: 'hold', arguments: {} }],
    ['a command', command],
    ['a compaction', { type: 'contextCompaction', id: 'compact-1' }],
  ])('goes idle with the turn, though Codex sends no end for %s it was in', async (_what, work) => {
    const one = await run();
    one.deliver(...prompt('t1'), item('item/started', 't1', work));
    expect(one.row().status).toBe('working');
    one.deliver(ended('t1', 'interrupted'));
    expect(one.row()).toMatchObject({ status: 'idle', compaction: { active: false } });
    // And it stays so through the next turn.
    one.deliver(...prompt('t2'), ended('t2', 'completed'));
    expect(one.row().status).toBe('idle');
    await one.end();
  });

  it('stays idle when a command that went on says its end, which is told then', async () => {
    const one = await run();
    one.deliver(...prompt('t1'), item('item/started', 't1', command), ended('t1', 'interrupted'));
    expect(one.tools()).toEqual([]);
    one.deliver(item('item/completed', 't1', { ...command, status: 'completed', exitCode: 0 }));
    expect(one.tools()).toEqual(['tool:completed']);
    expect(one.row().status).toBe('idle');
    await one.end();
  });

  it('counts no command an earlier turn left in the background either', async () => {
    const one = await run();
    one.deliver(...prompt('t1'), item('item/started', 't1', command), ended('t1', 'completed'));
    // A turn that ends by itself leaves the row to its commands, as before.
    expect(one.row().status).toBe('working');
    one.deliver(...prompt('t2'), ended('t2', 'interrupted'));
    expect(one.row().status).toBe('idle');
    await one.end();
  });

  it('works while a sub-agent it left behind works, and is idle once that one says it completed', async () => {
    const one = await run();
    const helper = (method: 'item/started' | 'item/completed', kind: 'started' | 'completed') =>
      item(method, 't1', { type: 'subAgentActivity', id: `sub-${kind}`, kind, agentThreadId: 'th-child' });
    one.deliver(...prompt('t1'), helper('item/started', 'started'), helper('item/completed', 'started'));
    one.deliver(ended('t1', 'interrupted'));
    expect(one.row().status).toBe('working');
    one.deliver(helper('item/started', 'completed'), helper('item/completed', 'completed'));
    expect(one.row().status).toBe('idle');
    await one.end();
  });

  it('cancels no compaction that had already completed', async () => {
    const one = await run();
    const compaction = { type: 'contextCompaction', id: 'compact-1' };
    one.deliver(...prompt('t1'), item('item/started', 't1', compaction), item('item/completed', 't1', compaction));
    const { lastOutcome } = one.row().compaction;
    one.deliver(ended('t1', 'interrupted'));
    expect(one.row().compaction).toMatchObject({ active: false, count: 1 });
    expect(one.row().compaction.lastOutcome).toBe(lastOutcome);
    await one.end();
  });

  it('says a compaction it cut short was cancelled, and leaves the context as it was', async () => {
    const one = await run();
    one.deliver(
      {
        method: 'thread/tokenUsage/updated',
        params: {
          threadId: 'th-owned',
          tokenUsage: {
            total: { totalTokens: 50, inputTokens: 50, cachedInputTokens: 0, outputTokens: 0 },
            last: { totalTokens: 50, inputTokens: 50, cachedInputTokens: 0, outputTokens: 0 },
            modelContextWindow: 100,
          },
        },
      },
      started('t1'),
      item('item/started', 't1', { type: 'contextCompaction', id: 'compact-1' }),
      ended('t1', 'interrupted'),
    );
    expect(one.row()).toMatchObject({
      compaction: { active: false, lastOutcome: 'cancelled' },
      context: { usedTokens: 50, capacityTokens: 100 },
    });
    await one.end();
  });
});

describe('a turn that was already running when its thread was joined', () => {
  // A `/new` thread can be resumed only once its first prompt runs, so that turn's start is never heard live.
  const userMessage = {
    type: 'userMessage',
    id: 'u-now',
    clientId: 'c-1',
    content: [{ type: 'text', text: 'the first words', text_elements: [] }],
  };
  const running = {
    thread: {
      id: 'th-new',
      status: { type: 'active', activeFlags: [] },
      turns: [
        { id: 't-cut', status: 'inProgress', items: [{ ...userMessage, id: 'u-cut' }] },
        { id: 't-now', status: 'inProgress', items: [userMessage] },
      ],
    },
  };
  const live = (method: string, params: Record<string, unknown>) => ({
    jsonrpc: '2.0',
    method,
    params: { threadId: 'th-new', ...params },
  });
  const turnsOfRun = (projection: ReturnType<typeof projectAgentEvents>) =>
    projection.envelopes
      .filter(({ event }) => event.type.startsWith('turn:'))
      .map(({ event, replay }) => ({ ...event, ...(replay ? { replay } : {}) }));
  const started = { type: 'turn:started', turnId: 't-now', prompt: 'the first words' };

  it.each(['paginated', 'gated'] as const)('is said as started, now and with its prompt (%s)', async (server) => {
    const t = controllable(0, running, { server });
    const obs = await createCodexObserver({ transport: t.transport, threadId: 'th-new' });
    const projection = projectAgentEvents(obs);
    expect(turnsOfRun(projection)).toEqual([started]);
    expect(monitorFromEvents(projection.envelopes).status).toBe('working');
    t.deliver(live('turn/completed', { turn: { id: 't-now', items: [], status: 'interrupted', error: null } }));
    expect(turnsOfRun(projection)).toEqual([
      started,
      { type: 'turn:completed', turnId: 't-now', outcome: 'interrupted' },
    ]);
    expect(monitorFromEvents(projection.envelopes).status).toBe('idle');
    projection.dispose();
    await obs.dispose();
  });

  it('has the row working though no message began it', async () => {
    const own = {
      ...running,
      thread: { ...running.thread, turns: [{ id: 't-now', status: 'inProgress', items: [] }] },
    };
    const t = controllable(0, own);
    const obs = await createCodexObserver({ transport: t.transport, threadId: 'th-new' });
    const projection = projectAgentEvents(obs);
    expect(monitorFromEvents(projection.envelopes).status).toBe('working');
    projection.dispose();
    await obs.dispose();
  });

  it('is said once when its start was heard while the history was read', async () => {
    const t = controllable(0, running, { deferRead: true });
    const creating = createCodexObserver({ transport: t.transport, threadId: 'th-new' });
    await vi.waitFor(() => expect(t.historyRequested()).toBe(true));
    t.deliver(live('turn/started', { turn: { id: 't-now', items: [], status: 'inProgress' } }));
    t.deliver(live('item/completed', { turnId: 't-now', item: userMessage }));
    t.releaseRead();
    const obs = await creating;
    const projection = projectAgentEvents(obs);
    expect(turnsOfRun(projection)).toEqual([started]);
    projection.dispose();
    await obs.dispose();
  });

  it('is told live when it began while the history was read, though that history calls it interrupted', async () => {
    // Codex lists a turn it has recorded as interrupted for as long as the thread is not said to be active.
    const cut = { id: 't-now', status: 'interrupted', completedAt: null, items: [userMessage] };
    const starting = { thread: { id: 'th-new', status: { type: 'idle' }, turns: [cut] } };
    const t = controllable(0, starting, { deferRead: true });
    const creating = createCodexObserver({ transport: t.transport, threadId: 'th-new' });
    await vi.waitFor(() => expect(t.historyRequested()).toBe(true));
    t.deliver(live('turn/started', { turn: { id: 't-now', items: [], status: 'inProgress' } }));
    t.deliver(live('item/completed', { turnId: 't-now', item: userMessage }));
    t.releaseRead();
    const obs = await creating;
    const projection = projectAgentEvents(obs);
    expect(turnsOfRun(projection)).toEqual([started]);
    expect(monitorFromEvents(projection.envelopes).status).toBe('working');
    projection.dispose();
    await obs.dispose();
  });

  it('is history when nothing says it starts: a killed session left it behind', async () => {
    const cut = { id: 't-cut', status: 'interrupted', completedAt: null, items: [userMessage] };
    const t = controllable(0, { thread: { id: 'th-new', status: { type: 'idle' }, turns: [cut] } });
    const obs = await createCodexObserver({ transport: t.transport, threadId: 'th-new' });
    const projection = projectAgentEvents(obs);
    expect(turnsOfRun(projection)).toEqual([
      { type: 'turn:started', turnId: 't-cut', prompt: 'the first words', replay: true },
      { type: 'turn:completed', turnId: 't-cut', outcome: 'interrupted', replay: true },
    ]);
    projection.dispose();
    await obs.dispose();
  });

  it('is said before the end that was heard while the history was read', async () => {
    const t = controllable(0, running, { deferRead: true });
    const creating = createCodexObserver({ transport: t.transport, threadId: 'th-new' });
    await vi.waitFor(() => expect(t.historyRequested()).toBe(true));
    t.deliver(live('turn/completed', { turn: { id: 't-now', items: [], status: 'completed', error: null } }));
    t.releaseRead();
    const obs = await creating;
    const projection = projectAgentEvents(obs);
    expect(turnsOfRun(projection)).toEqual([started, { type: 'turn:completed', turnId: 't-now' }]);
    projection.dispose();
    await obs.dispose();
  });

  it('is not said of a thread nothing runs on', async () => {
    const t = controllable(0, { thread: { ...running.thread, status: { type: 'idle' } } });
    const obs = await createCodexObserver({ transport: t.transport, threadId: 'th-new' });
    const projection = projectAgentEvents(obs);
    expect(turnsOfRun(projection)).toEqual([]);
    projection.dispose();
    await obs.dispose();
  });
});

describe('the turn stop of an observed thread', () => {
  type Server = ReturnType<typeof controllable>;
  const boundary = (method: 'turn/started' | 'turn/completed', threadId: string, id: string) => ({
    jsonrpc: '2.0',
    method,
    params: { threadId, turn: { id, items: [], status: method === 'turn/started' ? 'inProgress' : 'completed' } },
  });
  /** Every turn Codex was asked to interrupt. */
  const asked = (t: Server) =>
    t
      .calls()
      .filter((call) => call.method === 'turn/interrupt')
      .map((call) => call.params);
  const NONE_RUNS = { accepted: false, reason: 'no turn is running' };
  /** A thread as Codex answers for it while a turn runs: an earlier one that never ended is listed as running too. */
  const busy = {
    thread: {
      id: 'th-busy',
      status: { type: 'active', activeFlags: [] },
      turns: [
        { id: 't-cut', status: 'inProgress', items: [] },
        { id: 't-now', status: 'inProgress', items: [] },
      ],
    },
  };

  it('stops the running turn over its own connection, from the moment that turn starts', async () => {
    const t = controllable(0);
    const obs = await createCodexObserver({ transport: t.transport, start: { cwd: '/tmp/ws' } });
    expect(obs.turnStop?.stop).toEqual({ kind: 'native' });
    await expect(obs.turnStop!.submit()).resolves.toEqual(NONE_RUNS);
    // Nobody reads the events yet, so the turn waits behind the replay. Its stop does not.
    t.deliver(boundary('turn/started', 'th-owned', 't1'));
    await expect(obs.turnStop!.submit()).resolves.toEqual({ accepted: true });
    expect(asked(t)).toEqual([{ threadId: 'th-owned', turnId: 't1' }]);
    t.deliver(boundary('turn/completed', 'th-owned', 't1'));
    t.deliver(boundary('turn/started', 'th-child', 't-child'));
    await expect(obs.turnStop!.submit()).resolves.toEqual(NONE_RUNS);
    expect(asked(t)).toHaveLength(1);
    await obs.dispose();
    await expect(Promise.resolve(obs.turnStop?.submit())).resolves.toMatchObject({ accepted: false });
  });

  it.each(['paginated', 'gated'] as const)(
    'stops the turn its thread was already running when it was joined (%s)',
    async (server) => {
      const t = controllable(0, busy, { server });
      const obs = await createCodexObserver({ transport: t.transport, threadId: 'th-busy' });
      await expect(obs.turnStop!.submit()).resolves.toEqual({ accepted: true });
      expect(asked(t)).toEqual([{ threadId: 'th-busy', turnId: 't-now' }]);
      await obs.dispose();
    },
  );

  it('takes no turn for running that ended while the history was read, or on a thread that is idle', async () => {
    const t = controllable(0, busy, { deferRead: true });
    const creating = createCodexObserver({ transport: t.transport, threadId: 'th-busy' });
    await vi.waitFor(() => expect(t.historyRequested()).toBe(true));
    t.deliver(boundary('turn/completed', 'th-busy', 't-now'));
    t.releaseRead();
    const obs = await creating;
    await expect(obs.turnStop!.submit()).resolves.toEqual(NONE_RUNS);
    await obs.dispose();

    const idle = controllable(0, { thread: { ...busy.thread, status: { type: 'idle' } } });
    const other = await createCodexObserver({ transport: idle.transport, threadId: 'th-busy' });
    await expect(other.turnStop!.submit()).resolves.toEqual(NONE_RUNS);
    expect([...asked(t), ...asked(idle)]).toEqual([]);
    await other.dispose();
  });

  it('takes no turn for running from a history it could not read in full, whose last turn is an old one', async () => {
    const t = controllable(0, busy, {
      pageSize: 1,
      turnsListError: { page: 1, code: -32603, message: 'internal error' },
      threadReadError: { code: -32603, message: 'internal error' },
    });
    const obs = await createCodexObserver({ transport: t.transport, threadId: 'th-busy' });
    await expect(obs.turnStop!.submit()).resolves.toEqual(NONE_RUNS);
    expect(asked(t)).toEqual([]);
    await obs.dispose();
  });

  it('is the new thread, and never the old one, once the TUI moved', async () => {
    const t = controllable(0);
    const obs = await createCodexObserver({ transport: t.transport, threadId: 'th-1' });
    t.deliver(boundary('turn/started', 'th-1', 't-old'));
    const moving = obs.followThread({ id: 'th-2' }, 'new');
    // The new thread is not joined yet: nothing there can be stopped, and the old one is not this session's any more.
    expect(obs.turnStop).toBeUndefined();
    await moving;
    await expect(obs.turnStop!.submit()).resolves.toEqual(NONE_RUNS);
    t.deliver(boundary('turn/started', 'th-2', 't-new'));
    await expect(obs.turnStop!.submit()).resolves.toEqual({ accepted: true });
    expect(asked(t)).toEqual([{ threadId: 'th-2', turnId: 't-new' }]);
    await obs.dispose();
  });

  it.each(['puppeteer/0.125.0 (test)', 'puppeteer', null])(
    'is not named on a Codex that would stop whatever turn runs, or that gives no version (%s)',
    async (userAgent) => {
      const t = controllable(0, {}, { userAgent });
      const obs = await createCodexObserver({ transport: t.transport, start: { cwd: '/tmp/ws' } });
      expect(obs.turnStop).toBeUndefined();
      await obs.dispose();
    },
  );

  it('is not named before a thread is attached, nor once the connection closed', async () => {
    const t = controllable(0);
    const obs = await createCodexObserver({ transport: t.transport });
    expect(obs.turnStop).toBeUndefined();
    await obs.attachThread('th-picked');
    expect(obs.turnStop).toBeDefined();
    t.fireClose();
    expect(obs.turnStop).toBeUndefined();
    await obs.dispose();
  });
});

it.each([
  ['puppeteer/0.166.0 (test)', false],
  ['puppeteer/0.167.0 (test)', true],
  [null, false],
])('says whether the TUI of %s keeps to one connection', async (userAgent, oneConnection) => {
  const t = controllable(0, {}, { userAgent });
  const obs = await createCodexObserver({ transport: t.transport, start: { cwd: '/tmp/ws' } });
  expect(obs.oneConnection).toBe(oneConnection);
  await obs.dispose();
});

it.each([
  ['puppeteer/0.132.0 (test)', false],
  ['puppeteer/0.133.0 (test)', true],
  [null, false],
])('says whether %s tells what a person changes in the pane', async (userAgent, tellsSettings) => {
  const t = controllable(0, {}, { userAgent });
  const obs = await createCodexObserver({ transport: t.transport, start: { cwd: '/tmp/ws' } });
  expect(obs.tellsSettings).toBe(tellsSettings);
  await obs.dispose();
});

describe('an app-server that is gone', () => {
  const REASON = "Codex's app-server exited (SIGKILL)";
  const say = (method: string, params: Record<string, unknown>) => ({
    jsonrpc: '2.0',
    method,
    params: { threadId: 'th-owned', ...params },
  });
  const started = say('turn/started', { turn: { id: 't1', items: [], status: 'inProgress' } });
  const completed = say('turn/completed', { turn: { id: 't1', items: [], status: 'completed', error: null } });
  const item = (method: 'item/started' | 'item/completed', value: Record<string, unknown>) =>
    say(method, { turnId: 't1', item: value });
  const prompt = item('item/completed', { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: 'go' }] });
  /** Every end the run told, and of a call its error. */
  const ends = (projection: ReturnType<typeof projectAgentEvents>): unknown[] =>
    projection.envelopes.flatMap(({ event, source }): unknown[] =>
      event.type === 'turn:failed' || event.type === 'turn:completed'
        ? [{ ...event, source }]
        : event.type === 'tool:failed'
          ? [{ type: event.type, toolCallId: event.toolCallId, error: event.error, source }]
          : [],
    );
  async function run() {
    const t = controllable(0);
    const obs = await createCodexObserver({ transport: t.transport, start: { cwd: '/tmp/ws' } });
    return { t, obs };
  }

  it.each([
    [
      'its exit is heard first',
      (one: Awaited<ReturnType<typeof run>>) => [() => one.obs.serverGone(REASON), one.t.fireClose],
    ],
    [
      'its connection closes first',
      (one: Awaited<ReturnType<typeof run>>) => [one.t.fireClose, () => one.obs.serverGone(REASON)],
    ],
  ])('ends the running turn as failed, and all that ran in it (%s)', async (_order, steps) => {
    const one = await run();
    const projection = projectAgentEvents(one.obs);
    for (const message of [
      started,
      prompt,
      item('item/started', { type: 'commandExecution', id: 'cmd', command: 'sleep 60', status: 'inProgress' }),
      item('item/started', { type: 'mcpToolCall', id: 'call', tool: 'hold', arguments: {} }),
      item('item/started', { type: 'subAgentActivity', id: 'sub', kind: 'started', agentThreadId: 'th-child' }),
    ])
      one.t.deliver(message);
    expect(monitorFromEvents(projection.envelopes).status).toBe('working');
    for (const step of steps(one)) step();
    expect(ends(projection)).toEqual([
      { type: 'tool:failed', toolCallId: 'call', error: REASON, source: 'runtime' },
      { type: 'turn:failed', turnId: 't1', error: REASON, source: 'runtime' },
    ]);
    const row = monitorFromEvents(projection.envelopes);
    expect(row).toMatchObject({ status: 'blocked', blockers: [{ kind: 'failure', detail: REASON }] });
    expect(row.activity).toBeUndefined();
    // Said again, it ends nothing twice.
    one.obs.serverGone(REASON);
    expect(ends(projection)).toHaveLength(2);
    projection.dispose();
    await one.obs.dispose();
  });

  it('says the start too of a turn no message began', async () => {
    const one = await run();
    const projection = projectAgentEvents(one.obs);
    one.t.deliver(started);
    one.obs.serverGone(REASON);
    one.t.fireClose();
    expect(projection.envelopes.map(({ event }) => event).filter(({ type }) => type.startsWith('turn:'))).toEqual([
      { type: 'turn:started', turnId: 't1' },
      { type: 'turn:failed', turnId: 't1', error: REASON },
    ]);
    projection.dispose();
    await one.obs.dispose();
  });

  it("leaves a turn its own end when Codex said it before it went, and an idle thread's row idle", async () => {
    const one = await run();
    const projection = projectAgentEvents(one.obs);
    one.t.deliver(started);
    one.t.deliver(prompt);
    one.obs.serverGone(REASON);
    one.t.deliver(completed);
    one.t.fireClose();
    expect(ends(projection)).toEqual([{ type: 'turn:completed', turnId: 't1', source: 'native-hook' }]);
    expect(monitorFromEvents(projection.envelopes).status).toBe('idle');
    projection.dispose();
    await one.obs.dispose();
  });

  it('is no failure when only this connection closed, nor once the session is disposed', async () => {
    const closed = await run();
    const projection = projectAgentEvents(closed.obs);
    closed.t.deliver(started);
    closed.t.deliver(prompt);
    closed.t.fireClose();
    expect(ends(projection)).toEqual([]);
    await closed.obs.dispose();
    closed.obs.serverGone(REASON);
    expect(ends(projection)).toEqual([]);
    projection.dispose();
  });

  it('is told behind the replay, like everything else', async () => {
    const one = await run();
    one.t.deliver(started);
    one.t.deliver(prompt);
    one.t.fireClose();
    one.obs.serverGone(REASON);
    const projection = projectAgentEvents(one.obs);
    expect(projection.envelopes.map(({ event }) => event).filter(({ type }) => type.startsWith('turn:'))).toEqual([
      { type: 'turn:started', turnId: 't1', prompt: 'go' },
      { type: 'turn:failed', turnId: 't1', error: REASON },
    ]);
    projection.dispose();
    await one.obs.dispose();
  });
});

describe('the words handed to an observed thread', () => {
  const openai = { thread: { id: 'th-1', cwd: '/repo', status: { type: 'idle' }, turns: [] } };

  async function observed(historyResult: unknown = openai, options: ControllableOptions = {}) {
    const t = controllable(0, historyResult, { userAgent: 'puppeteer/0.179.0 (test)', provider: 'openai', ...options });
    const obs = await createCodexObserver({ transport: t.transport, threadId: 'th-1' });
    obs.events.onCandidate(() => undefined);
    const handed = () =>
      t.calls().flatMap(({ method, params }) => (method === 'turn/start' ? [params as Record<string, unknown>] : []));
    const records = (clientId: unknown, threadId = 'th-1', turnId = 'turn-1') =>
      t.deliver({
        jsonrpc: '2.0',
        method: 'item/completed',
        params: { threadId, turnId, item: { type: 'userMessage', id: 'i1', clientId, content: [] } },
      });
    return { t, obs, handed, records };
  }

  it("goes in a turn of the thread's own settings, confirmed when Codex records it", async () => {
    const { obs, handed, records } = await observed(openai, { config: { model_reasoning_summary: 'concise' } });
    const receipt = obs.prompt!.submit({ text: 'Are you there?' });
    await vi.waitFor(() => expect(handed()).toHaveLength(1));
    expect(handed()[0]).toEqual({
      threadId: 'th-1',
      input: [{ type: 'text', text: 'Are you there?' }],
      clientUserMessageId: expect.any(String),
    });
    records(handed()[0]!.clientUserMessageId);
    await expect(receipt).resolves.toEqual({ status: 'confirmed', turnId: 'turn-1' });
  });

  it('is confirmed by the thread it went to, though the terminal has moved on, and never by a history', async () => {
    const { t, obs, handed, records } = await observed();
    let receipt: PromptReceipt | undefined;
    void obs.prompt!.submit({ text: 'Are you there?' }).then((settled) => (receipt = settled));
    await vi.waitFor(() => expect(handed()).toHaveLength(1));
    const clientId = handed()[0]!.clientUserMessageId;
    // The fork the terminal goes to carries the message in its past.
    openai.thread.turns.push({ id: 'old', status: 'completed', items: [{ type: 'userMessage', clientId }] } as never);
    await obs.followThread({ id: 'th-2' }, 'fork');
    await vi.waitFor(() => expect(t.calls().filter(({ method }) => method === 'thread/turns/list')).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 5));
    openai.thread.turns.length = 0;
    expect(receipt).toBeUndefined();

    records(clientId, 'th-1', 'turn-9');
    await vi.waitFor(() => expect(receipt).toEqual({ status: 'confirmed', turnId: 'turn-9' }));
  });

  it.each([
    ['nobody chose one', {}, { summary: 'auto' }],
    ['the person turned it off', { config: { model_reasoning_summary: 'none' } }, {}],
    ["the provider is not OpenAI's", { provider: 'local' }, {}],
    ['the terminal is older than that habit', { userAgent: 'puppeteer/0.173.0 (test)' }, {}],
    ['the configuration cannot be read', { configError: { code: -32603, message: 'broken' } }, {}],
  ] as const)(
    'asks for the reasoning summary the terminal would: %s',
    async (_case, options: ControllableOptions, expected) => {
      const { t, obs, handed } = await observed(openai, options);
      void obs.prompt!.submit({ text: 'Are you there?' });
      await vi.waitFor(() => expect(handed()).toHaveLength(1));
      const { threadId: _thread, input: _input, clientUserMessageId: _id, ...asked } = handed()[0]!;
      expect(asked).toEqual(expected);
      for (const { method, params } of t.calls())
        if (method === 'config/read') expect(params).toEqual({ includeLayers: false, cwd: '/repo' });
      await obs.dispose();
    },
  );

  it('settles what still waits when the connection closes or the observer is disposed', async () => {
    for (const [end, words] of [
      ['close', 'transport closed'],
      ['dispose', 'session disposed'],
    ] as const) {
      const { t, obs, handed } = await observed();
      const receipt = obs.prompt!.submit({ text: 'Are you there?' });
      await vi.waitFor(() => expect(handed()).toHaveLength(1));
      if (end === 'close') t.fireClose();
      else await obs.dispose();
      await expect(receipt).resolves.toMatchObject({ status: 'uncertain', reason: expect.stringContaining(words) });
    }
  });

  it.each(['puppeteer/0.143.0 (test)', 'puppeteer', null])(
    'is not offered on a Codex whose terminal would not draw them safely, or that names no version (%s)',
    async (userAgent) => {
      const { obs } = await observed(openai, { userAgent });
      expect(obs.prompt).toBeUndefined();
    },
  );

  it('is offered from 0.144.0, once a thread is attached, and until the connection closes', async () => {
    const t = controllable(0, openai, { userAgent: 'puppeteer/0.144.0 (test)' });
    const obs = await createCodexObserver({ transport: t.transport });
    expect(obs.prompt).toBeUndefined();
    await obs.attachThread('th-1');
    expect(obs.prompt).toBeDefined();
    t.fireClose();
    expect(obs.prompt).toBeUndefined();
  });

  it('is not offered while the terminal is between two threads', async () => {
    const t = controllable(0, openai, { userAgent: 'puppeteer/0.179.0 (test)' });
    const obs = await createCodexObserver({ transport: t.transport, threadId: 'th-1' });
    expect(obs.prompt).toBeDefined();
    const moved = obs.followThread({ id: 'th-2' }, 'new');
    expect(obs.prompt).toBeUndefined();
    await moved;
    expect(obs.prompt).toBeDefined();
  });
});

describe('an observed thread that can hold a call', () => {
  it.each(['puppeteer/0.178.4 (test)', 'puppeteer', null])(
    'is none on a Codex older than the first a call was held on, or that names no version (%s)',
    async (userAgent) => {
      const t = controllable(0, {}, { userAgent });
      const obs = await createCodexObserver({ transport: t.transport, threadId: 'th-1' });
      expect(obs.holdsCalls).toBe(false);
      await obs.dispose();
    },
  );

  it('is the one the terminal is on, from 0.179.0, until the terminal leaves it or the connection closes', async () => {
    const t = controllable(0, {}, { userAgent: 'puppeteer/0.179.0 (test)' });
    const obs = await createCodexObserver({ transport: t.transport });
    const left = vi.fn();
    const forget = obs.onThreadLeft(left);
    expect(obs.holdsCalls).toBe(false);
    // What a picker chooses is its first thread: it leaves none. Neither does a sub-agent's.
    await obs.followThread({ id: 'th-1' }, 'resume');
    await obs.followThread({ id: 'th-child', parentThreadId: 'th-1' }, 'new');
    await obs.followThread({ id: 'th-1' }, 'resume');
    expect(obs.holdsCalls).toBe(true);
    expect(left).not.toHaveBeenCalled();

    const moved = obs.followThread({ id: 'th-2' }, 'new');
    expect(left).toHaveBeenCalledOnce();
    expect(obs.holdsCalls).toBe(false);
    await moved;
    expect(obs.holdsCalls).toBe(true);
    forget();
    await obs.followThread({ id: 'th-3' }, 'fork');
    expect(left).toHaveBeenCalledOnce();
    t.fireClose();
    expect(obs.holdsCalls).toBe(false);
  });
});
