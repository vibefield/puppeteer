/**
 * Codex thread observer (M5 C6) — attach to a thread and feed the shared
 * normalizer and publish one normalized stream. Two attach modes:
 *
 * 1. **Passive (legacy Model B):** wait for `thread/started` from another
 *    connection (e.g. a bare `codex --remote` TUI), then `thread/resume` until
 *    the rollout materializes. Used by live tests that drive a separate
 *    `createCodexSession`.
 *
 * 2. **Controller-owned (desktop-host default):** this connection
 *    `thread/start`s (or resumes a known id), materializes with an empty
 *    `thread/inject_items` so resume/TUI work without a user prompt, then
 *    opens the live stream. Proven 2026-07-15
 *    (`packages/surface/vendors/codex/probes/codex@0.147.0/controller-owned-thread-probe.mjs`): empty inject writes
 *    the rollout without a model turn, so the panel can go `ready` immediately
 *    and the TUI joins via `codex resume <id> --remote`.
 *
 * Observe-from-attach replays the thread's completed turns before reducing live
 * notifications. A resumed native TUI must therefore project the conversation it
 * resumed, not appear as an empty new session. The history is read through
 * `thread-history.ts`: `thread/resume` with `excludeTurns`, then paged
 * `thread/turns/list`, and the deprecated full hydration only on an app-server that
 * predates them (0.150.x, 0.147.0). A history that cannot be read in full is
 * replayed as far as it was read and then reported as a `codex-history-incomplete`
 * diagnostic. Replayed history is Codex's persisted copy, so a replayed command
 * output can be capped at 64 KiB where the live one was not.
 */

import {
  pickAgentBriefing,
  validateAgentBriefing,
  withAgentBriefing,
  withholdUntilAccepted,
  type AgentBriefingRefusalPolicy,
  type AgentBriefingSettlement,
  type AgentBriefingWithheld,
  type AgentRunBriefing,
} from '@vibefield/puppeteer-core';
import {
  bringsToolServers,
  CODEX_BRIEFING_CAPABILITIES,
  codexBriefingParams,
  preflightCodexBriefing,
} from '../launch/briefing.js';
import type { CodexResumeOverrides } from './thread-history.js';
import {
  PUPPETEER_VERSION,
  type AgentAdapterEventSource,
  type AgentEvent,
  type AgentEventSource,
  type AgentModelIdentity,
  type AgentPromptService,
  type AgentTurnStopService,
  type ObservationLevel,
} from '@vibefield/puppeteer-core';
import type { AdapterMonitorObservationBatch } from '@vibefield/puppeteer-core/monitor-spi';
import { AppServerClient, type Transport } from '../transport/app-server-client.js';
import { CodexModelProviderRefusedError } from '../transport/model-provider-error.js';
import { codexServerAtLeast } from '../transport/server-version.js';
import { CodexApprovalService } from '../services/approvals.js';
import { CODEX_HAND_OVER_SINCE, CodexPromptService } from '../services/prompt.js';
import { CODEX_TURN_STOP_SINCE, CodexTurnStopService } from '../services/turn-stop.js';
import { CODEX_VOICE_SINCE } from '../services/voice.js';
import type { CodexApprovalDecision, CodexApprovalRequest } from '../driver.js';
import { CodexNotificationNormalizer } from '../normalization/pipeline.js';
import { CodexEventSource } from '../services/event-source.js';
import { readLastCodexContextWindow } from './rollout-context.js';
import { tellChangedBrief } from './thread-brief.js';
import { CodexThreadHistory, turnsOf } from './thread-history.js';
import { CodexMonitorEvidence, type CodexConfiguredIntent } from '../normalization/monitor.js';

const CLIENT_INFO = { name: 'puppeteer-observer', version: PUPPETEER_VERSION } as const;

/** The first 0.x release whose TUI asks for a reasoning summary with the turns it starts. */
const CODEX_TUI_SUMMARY_SINCE = 174;

/**
 * The first 0.x release whose TUI keeps to one connection for as long as it runs. An older one reads its list of
 * conversations over a second (read at the tags, 0.166.0 and 0.167.0).
 */
const CODEX_ONE_CONNECTION_SINCE = 167;

/** The first 0.x release whose TUI tells its thread at once what a person changes in it, and is told by the thread. */
const CODEX_TELLS_SETTINGS_SINCE = 133;

/** Empty inject materializes a rollout without a model turn (probe 3). */
const MATERIALIZE_ITEMS = [{ type: 'text', text: '' }] as const;

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const rec = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

export interface CreateCodexObserverOptions {
  transport: Transport;
  /**
   * Decide approval requests beside the person. Without it, this connection
   * answers none of the requests a person answers: Codex sends a turn's requests
   * to every client on its thread, whichever of them started the turn, and the
   * TUI asks the person (see `services/approvals.ts`). The wait is published as
   * a pending permission until Codex resolves it. With it, the first answer
   * wins, the host's or the person's in the TUI; a host decision that loses is
   * dropped and its request's `signal` aborts.
   */
  onApproval?: ((req: CodexApprovalRequest) => CodexApprovalDecision | Promise<CodexApprovalDecision>) | undefined;
  /** Choose which thread to attach to when several appear. Default: the first. */
  selectThread?: ((threadId: string) => boolean) | undefined;
  /**
   * Attach immediately to this existing thread (resume path) instead of waiting
   * for `thread/started`. The thread must already be materializable (has a
   * rollout) — real Codex resumes always do.
   */
  threadId?: string | undefined;
  /**
   * The model and effort a resume of {@link threadId} starts at. They ride every
   * `thread/resume` this connection sends for it: the app-server applies a
   * resume's overrides when it loads a thread it does not yet hold, and a TUI
   * that joins it later adopts the thread's settings, never its own (C7). Omit
   * to keep the thread's own.
   */
  resumeOverrides?: CodexResumeOverrides | undefined;
  /** The directory whose effective configuration the preflight reads when a resume names none of its own. */
  configCwd?: string | undefined;
  /**
   * What the preflight does with a field it cannot honour. Under `withhold` the field leaves and the thread starts
   * without it, on this same connection and app-server, and {@link CodexObserver.briefingWithheld} says so.
   */
  briefingRefusal?: AgentBriefingRefusalPolicy | undefined;
  /**
   * Create + materialize a fresh thread on this connection so the session is
   * ready before any TUI attaches. Mutually exclusive with {@link threadId}.
   */
  start?:
    | (AgentRunBriefing & {
        cwd: string;
        model?: string | undefined;
        effort?: string | undefined;
        sandbox?: 'read-only' | 'workspace-write' | 'danger-full-access' | undefined;
        approvalPolicy?: 'never' | 'on-request' | 'untrusted' | undefined;
        /**
         * Who decides a sandbox or approval policy left unset here: `'adapter'` (the
         * default) starts the thread with workspace-write and on-request; `'configuration'`
         * leaves it out of `thread/start`, and the app-server takes it from its own
         * configuration, as it does for a typed `codex`.
         */
        permissionDefaults?: 'adapter' | 'configuration' | undefined;
      })
    | undefined;
}

export interface CodexThreadInfo {
  threadId: string;
  path?: string | undefined;
}

/**
 * How a TUI came to another thread, by the request that named it: `new` (`thread/start`, the TUI's `/new`), `resume`
 * (`thread/resume`), `fork` (`thread/fork`). It is `session:started`'s `startSource`, for display.
 */
export type CodexThreadMove = 'new' | 'resume' | 'fork';

/** A thread as the app-server's answer to that request names it (`Thread`): its id, and how it relates to others. */
export interface CodexFollowedThread {
  id: string;
  /** Set only for a sub-agent's thread. */
  parentThreadId?: string | null | undefined;
  /** `{subAgent: …}` for a sub-agent's thread. */
  source?: unknown;
  forkedFromId?: string | null | undefined;
  name?: string | null | undefined;
  path?: string | null | undefined;
  [key: string]: unknown;
}

export interface CodexObserver {
  /** The observed thread's native correlation id (undefined until one attaches). */
  readonly sessionId: string | undefined;
  observationLevel(): ObservationLevel;
  threadPath(): string | undefined;
  readonly events: AgentAdapterEventSource;
  /** The run's briefing as the preflight left it, which the thread it launched with was started or resumed with. */
  readonly briefing?: AgentRunBriefing | undefined;
  /** Fields the preflight withheld under `briefingRefusal: 'withhold'`. */
  readonly briefingWithheld?: readonly AgentBriefingWithheld[] | undefined;
  /** Whether a TUI of this Codex has one connection at a time, so that anyone who comes beside it is somebody else. */
  readonly oneConnection: boolean;
  /** Whether a thread of this Codex says what it runs at whenever that changes, by a person in the pane too. */
  readonly tellsSettings: boolean;
  /**
   * Whether the observed thread can hold a call now (`services/voice.ts`): false while {@link turnStop} is undefined
   * for want of a thread or a connection, and on a Codex older than `CODEX_VOICE_SINCE`.
   */
  readonly holdsCalls: boolean;
  /** Fires once a thread is picked up and its live stream is open. */
  onThread(listener: (info: CodexThreadInfo) => void): () => void;
  /**
   * Fires as the TUI moves off the observed thread, before the next one is attached: a `/new` thread attaches only
   * with its first prompt.
   */
  onThreadLeft(listener: () => void): () => void;
  /**
   * Bind a thread discovered by a native TUI resume request. Rejects with
   * `CodexModelProviderRefusedError` when Codex refuses the thread for its model
   * provider, after publishing the `codex-model-provider-refused` diagnostic.
   */
  attachThread(threadId: string): Promise<void>;
  /**
   * Follow the thread the TUI moved to (`thread/start`, `thread/resume` or `thread/fork`, as the app-server answered
   * it): the observer leaves the thread it observes, attaches the new one with its history, and publishes
   * `session:started` with `rebind` and the move as `startSource`, as a Claude `/clear` is reported. A sub-agent's
   * thread, or the observed thread itself, moves nothing. Before any thread is attached (a picker that has not
   * chosen) it is the binding, as `attachThread` is. Resolves once the new thread is attached or the move is
   * superseded.
   */
  followThread(thread: CodexFollowedThread, move: CodexThreadMove): Promise<void>;
  /**
   * The TUI left a thread (`thread/unsubscribe`). In a run whose threads hold tool servers it brought, this connection
   * leaves it too (`bringsToolServers`): at once, or with the move away from it when it is the observed one. In every
   * other run it stays subscribed, as it always did.
   */
  leaveThread(threadId: string): void;
  /**
   * Take the app-server's own `thread/settings/updated` as another connection of this session heard it. Codex sends
   * that notification only to a connection that opted into its experimental API, which this one does not
   * (`services/model-switch.ts`), so without it a changed model or effort is never observed here. It is read as a
   * notification of this connection's own is: after the history, and only for the observed thread.
   */
  settingsUpdated(params: Record<string, unknown>): void;
  /**
   * The app-server behind this connection is gone, which a closed connection alone does not say. What ran there ended
   * with it and says no end of its own, so a turn that was running is published as failed for `reason`, once all that
   * Codex still said before it went is read.
   */
  serverGone(reason: string): void;
  /**
   * The stop of the observed thread's running turn (`services/turn-stop.ts`). Undefined while no thread is attached
   * (a picker that has not chosen, a thread the TUI is moving to), once the connection closed, and on a Codex older
   * than the check the stop relies on.
   */
  readonly turnStop: AgentTurnStopService | undefined;
  /**
   * Hands a prompt to the observed thread itself (`services/prompt.ts`), and never to the TUI's composer. Undefined
   * while {@link turnStop} is for want of a thread or a connection, and on a Codex older than `CODEX_HAND_OVER_SINCE`.
   */
  readonly prompt: AgentPromptService | undefined;
  dispose(): Promise<void>;
}

interface CodexRunningTurn {
  readonly id: string;
  readonly items: readonly unknown[];
}

/**
 * The turn a thread was running when it was resumed, from the resume's answer and the history read after it. Codex
 * lists every unfinished turn of a thread that is active as `inProgress`, one a killed session left behind too, so only
 * the last can be running; on a thread that is not active it lists them as `interrupted`.
 */
function runningTurn(
  resumed: Record<string, unknown> | undefined,
  turns: readonly unknown[],
): CodexRunningTurn | undefined {
  if (str(rec(rec(resumed?.thread)?.status)?.type) !== 'active') return undefined;
  const last = rec(turns.at(-1));
  const id = str(last?.id);
  if (!last || !id || last.status !== 'inProgress') return undefined;
  return { ...last, id, items: Array.isArray(last.items) ? last.items : [] };
}

/** A resume's overrides after its preflight. The directory rides only for a briefing, so it leaves with the last field. */
function settledResumeOverrides(
  overrides: CodexResumeOverrides,
  settled: AgentBriefingSettlement,
): CodexResumeOverrides {
  const kept = withAgentBriefing(overrides, settled.briefing);
  if (settled.withheld.length === 0 || Object.keys(settled.briefing).length > 0) return kept;
  const { cwd: _cwd, ...unmoved } = kept;
  return unmoved;
}

export async function createCodexObserver(opts: CreateCodexObserverOptions): Promise<CodexObserver> {
  if (opts.threadId && opts.start) {
    throw new Error('createCodexObserver: pass threadId OR start, not both');
  }

  opts = {
    ...opts,
    ...(opts.start
      ? { start: { ...opts.start, ...validateAgentBriefing(opts.start, CODEX_BRIEFING_CAPABILITIES, 'Codex') } }
      : {}),
    ...(opts.resumeOverrides
      ? {
          resumeOverrides: {
            ...opts.resumeOverrides,
            ...validateAgentBriefing(opts.resumeOverrides, CODEX_BRIEFING_CAPABILITIES, 'Codex'),
          },
        }
      : {}),
  };
  let briefing: AgentRunBriefing = {};
  let briefingWithheld: readonly AgentBriefingWithheld[] = [];
  const client = new AppServerClient(opts.transport);
  const history = new CodexThreadHistory(client);
  const modelNames = new Map<string, string>();
  let currentModel: AgentModelIdentity | null = null;
  const normalizer = new CodexNotificationNormalizer((modelId) => modelNames.get(modelId));
  const monitorEvidence = new CodexMonitorEvidence({
    nativeSessionId: () => sessionId,
    pendingModelCatalog: true,
    modelDisplayName: (modelId) => modelNames.get(modelId),
  });
  let sessionId: string | undefined;
  let threadPath: string | undefined;
  let currentTurnId: string | undefined;
  let attached = false;
  let attaching = false;
  let attachGeneration = 0;
  let disposed = false;
  let railClosed = false;
  let contextWindowObserved = false;
  let observation: ObservationLevel = 'structured';
  let stopsByTurnId = false;
  const turnStop = new CodexTurnStopService({
    request: (method, params) => client.request(method, params),
    threadId: () => sessionId,
    isDisposed: () => disposed,
  });
  let takesPrompts = false;
  let asksForSummary = false;
  let oneConnection = false;
  let tellsSettings = false;
  let servesCalls = false;
  /** Where the observed thread runs, and on whose models, as its last answer said. */
  let threadCwd: string | undefined;
  let threadProvider: string | undefined;
  const prompts = new CodexPromptService({
    request: (method, params) => client.request(method, params),
    runtimeSessionId: () => sessionId ?? '',
    isDisposed: () => disposed,
    turnSettings: typedTurnSettings,
  });
  const events = new CodexEventSource({
    sessionId: () => sessionId ?? '',
    turnId: () => currentTurnId,
  });
  const threadListeners = new Set<(info: CodexThreadInfo) => void>();
  const threadLeftListeners = new Set<() => void>();
  const queuedLiveNotifications: Array<{ method: string; params: Record<string, unknown> }> = [];
  let hasEventSubscriber = false;
  let historyReplayed = false;
  let pendingHistoryReplay: (() => void) | undefined;
  /** What waits for the replay to end, in its order. */
  const behindReplay: Array<() => void> = [];
  let goneReason: string | undefined;
  /** The observed thread once the TUI has left it. 0.144.0 leaves before it asks for the next thread, 0.179.0 after. */
  let leftByTui: string | undefined;

  /**
   * What the TUI asks for with every turn a person types and the thread itself does not keep: a reasoning summary, when
   * the configuration chooses none, on OpenAI's own models. The models' default is no summary, so a thread that never
   * had a typed turn would show the person nothing of what Codex thinks.
   */
  async function typedTurnSettings(): Promise<Record<string, unknown>> {
    if (!asksForSummary || threadProvider !== 'openai') return {};
    const read = await client
      .request('config/read', { includeLayers: false, ...(threadCwd ? { cwd: threadCwd } : {}) })
      .catch(() => undefined);
    const config = rec(rec(read)?.config);
    return config && (config.model_reasoning_summary ?? null) === null ? { summary: 'auto' } : {};
  }

  function flushHistoryReplay(): void {
    if (!hasEventSubscriber || !pendingHistoryReplay) return;
    const replay = pendingHistoryReplay;
    pendingHistoryReplay = undefined;
    replay();
  }

  function emitMonitorBatch(batch: AdapterMonitorObservationBatch | null): void {
    if (!batch) return;
    apply({ type: 'monitor:batch', batch }, 'native-protocol', batch);
  }

  const capabilitiesBatch = monitorEvidence.capabilitiesBatch(new Date().toISOString());
  emitMonitorBatch(capabilitiesBatch);

  function apply(event: AgentEvent, source: AgentEventSource, nativeEvent?: unknown, replay = false): void {
    if (event.type === 'model:updated') currentModel = event.model;
    if (event.type === 'context-window:updated') contextWindowObserved = true;
    if (event.type === 'context-window:invalidated') contextWindowObserved = false;
    events.publish(event, source, nativeEvent, 'authoritative', replay);
  }

  // Codex sends a turn's requests to every client on its thread, one this
  // connection started too, so in a managed session the TUI asks the person.
  const approvals = new CodexApprovalService({
    decide: opts.onApproval,
    unhandled: 'defer',
    publish: (event, nativeEvent) => apply(event, 'native-hook', nativeEvent),
    isDisposed: () => disposed,
  });

  function enrichCurrentModelName(): void {
    const model = currentModel;
    const displayName = model && modelNames.get(model.id);
    if (model && displayName && model.displayName !== displayName) {
      apply({ type: 'model:updated', model: { ...model, displayName } }, 'native-protocol', { method: 'model/list' });
    }
  }

  function consumeNotification(method: string, params: Record<string, unknown>, replayed = false): void {
    // Request ids are the app-server's own, so a resolution settles whichever thread's request it names.
    if (!replayed) approvals.observe(method, params);
    const observedAt = new Date().toISOString();
    emitMonitorBatch(
      monitorEvidence.notificationBatch({ method, params }, observedAt, replayed ? 'bootstrap' : 'live'),
    );
    const tid = str(params.threadId) ?? str(rec(params.thread)?.id);
    if (tid && tid !== sessionId) return;
    const norm = normalizer.normalize({ method, params });
    if (norm.turnId) currentTurnId = norm.turnId;
    for (const event of norm.events) {
      const source =
        event.type.startsWith('context-window:') ||
        ['environment:updated', 'model:updated', 'effort:updated', 'mode:updated'].includes(event.type)
          ? 'native-protocol'
          : 'native-hook';
      apply(event, source, replayed ? { method, params, replayed: true } : { method, params }, replayed);
    }
  }

  function notificationTurnId(params: Record<string, unknown>): string | undefined {
    return str(params.turnId) ?? str(rec(params.turn)?.id);
  }

  function isTurnStreamNotification(method: string): boolean {
    return method === 'turn/started' || method === 'turn/completed' || method.startsWith('item/');
  }

  function applyEnvironmentFromResponse(
    response: Record<string, unknown> | undefined,
    fallbackCwd?: string,
    fallbackModel?: string,
    configured: CodexConfiguredIntent = {},
    usageStartsAtZero = false,
  ): void {
    const thread = rec(response?.thread);
    const currentCwd = str(response?.cwd) ?? str(thread?.cwd) ?? fallbackCwd;
    const modelId = str(response?.model) ?? fallbackModel;
    const provider = str(response?.modelProvider);
    threadCwd = currentCwd ?? threadCwd;
    threadProvider = provider ?? threadProvider;
    emitMonitorBatch(
      monitorEvidence.bootstrapResponseBatch(
        { ...response, ...(currentCwd ? { cwd: currentCwd } : {}) },
        new Date().toISOString(),
        'thread-response',
        configured,
        usageStartsAtZero,
      ),
    );
    if (!currentCwd && !modelId) return;
    const evidence = { response, bootstrap: 'thread-response' };
    if (currentCwd) apply({ type: 'environment:updated', currentCwd }, 'native-protocol', evidence);
    if (modelId) {
      apply(
        {
          type: 'model:updated',
          model: {
            id: modelId,
            ...(modelNames.get(modelId) ? { displayName: modelNames.get(modelId) } : {}),
            ...(provider ? { provider } : {}),
          },
        },
        'native-protocol',
        evidence,
      );
    }
  }

  /** Whether the live stream said the turn's start while its thread's history was read, so that it tells the turn. */
  function beganMeanwhile(turnId: string): boolean {
    return queuedLiveNotifications.some(
      ({ method, params }) => method === 'turn/started' && notificationTurnId(params) === turnId,
    );
  }

  function replayCompletedTurns(turns: readonly unknown[]): Set<string> {
    const replayedTurnIds = new Set<string>();
    for (const value of turns) {
      const turn = rec(value);
      const turnId = str(turn?.id);
      const status = str(turn?.status);
      // A turn still in progress is no history: `sayRunning` says its start. One already replayed is not replayed twice.
      if (!turn || !turnId || status === 'inProgress' || replayedTurnIds.has(turnId)) continue;
      // Codex records a turn before it says that the thread is active, and lists it as interrupted until then.
      if (status === 'interrupted' && beganMeanwhile(turnId)) continue;
      replayedTurnIds.add(turnId);
      consumeNotification('turn/started', { threadId: sessionId, turn }, true);
      for (const value of Array.isArray(turn.items) ? turn.items : []) {
        const item = rec(value);
        if (!item) continue;
        const params = { threadId: sessionId, turnId, item };
        consumeNotification('item/started', params, true);
        consumeNotification('item/completed', params, true);
      }
      consumeNotification('turn/completed', { threadId: sessionId, turn }, true);
    }
    return replayedTurnIds;
  }

  /**
   * The start of the turn a thread was already running when it was joined, as the live stream would have said it: a
   * `/new` thread can be resumed only once its first prompt runs. What the turn did before the join stays unsaid.
   */
  function sayRunning(turn: CodexRunningTurn): void {
    if (beganMeanwhile(turn.id)) return;
    consumeNotification('turn/started', { threadId: sessionId, turn });
    const prompt = turn.items.find((item) => str(rec(item)?.type) === 'userMessage');
    if (prompt) consumeNotification('item/completed', { threadId: sessionId, turnId: turn.id, item: prompt });
  }

  /**
   * Open the live stream for `threadId` via `thread/resume`, then mark ready.
   * Retries while the rollout is missing (passive mode: TUI's first turn is
   * still writing it). Controller-owned mode materializes first so this is a
   * single success.
   */
  async function attach(
    threadId: string,
    thread: Record<string, unknown> | undefined,
    fresh = false,
    overrides: CreateCodexObserverOptions['resumeOverrides'] = undefined,
    move: CodexThreadMove | undefined = undefined,
  ): Promise<void> {
    if (attached || attaching) return;
    attaching = true;
    // A later move supersedes this attach wherever it waits (a `/new` thread is not resumable before its first prompt).
    const generation = ++attachGeneration;
    const current = (): boolean => generation === attachGeneration;
    sessionId = threadId;
    threadPath = str(thread?.path) ?? threadPath;
    // A moved-to thread says where it runs from its resume's answer, once it can be resumed: before that, nothing is
    // published under its id.
    if (thread && move === undefined) applyEnvironmentFromResponse({ thread });
    const configured: CodexConfiguredIntent = {
      ...(overrides?.model ? { model: overrides.model } : {}),
      ...(overrides?.effort ? { effort: overrides.effort } : {}),
    };
    // A thread isn't materializable until it has a rollout. Passive-created threads
    // only write one on the first user message; controller-owned threads write
    // one via empty inject_items before calling attach. Retry until it takes,
    // the connection drops, or we're disposed — a bounded one-shot was the
    // "stuck at preparing, no messages" bug when a slow first turn missed it.
    let delay = 200;
    while (!attached && !disposed && !railClosed && current()) {
      try {
        const resumed = await history.resume(threadId, overrides); // opens the live stream
        if (!current()) return;
        threadPath = str(rec(resumed?.thread)?.path) ?? threadPath;
        // A thread begun in this run has used nothing before it. A forked or resumed one counts on from what it had.
        applyEnvironmentFromResponse(resumed, undefined, undefined, configured, move === 'new');
        let turns = turnsOf(resumed);
        let incomplete: { readonly reason: string } | undefined;
        let running: CodexRunningTurn | undefined;
        if (!fresh) {
          // Never throws: history enrichment must never prevent live resume attachment.
          const read = await history.read(threadId, resumed);
          if (!current()) return;
          turns = read.turns;
          incomplete = read.incomplete;
          threadPath = read.path ?? threadPath;
          // A history that is not whole keeps its oldest turns, so its last one says nothing about now.
          running = incomplete ? undefined : runningTurn(resumed, turns);
          if (running) turnStop.learn(running.id);
        }
        // A thread this connection just created has no prior turns or usage.
        // Existing and externally discovered threads retain the replay barrier.
        const contextWindow = !fresh && threadPath ? await readLastCodexContextWindow(threadPath) : undefined;
        if (!current()) return;
        // Before the run takes a prompt. A thread begun or forked in this run has heard its brief.
        const untold =
          fresh || move === 'new' || move === 'fork'
            ? undefined
            : await tellChangedBrief(client, threadId, threadPath, briefing.instructions);
        if (!current()) return;
        // The thread's name is its title (`normalization/session.ts`). A thread that is resumed already has the name
        // Codex or a person gave it, and nothing says it again: `thread/started` is for a thread that begins, and
        // `thread/name/updated` for a rename. So the resume's own answer is where a resumed session's title is read,
        // else the thread this attach was handed. An unnamed thread starts with no title, as before.
        const name = (str(rec(resumed?.thread)?.name) ?? str(thread?.name))?.trim();
        // A move the TUI made is said as a Claude `/clear` is: a session started in the same run, `rebind`.
        apply(
          {
            type: 'session:started',
            nativeSessionId: threadId,
            ...(name ? { title: name } : {}),
            ...(move === undefined ? {} : { startSource: move, rebind: true }),
          },
          'native-hook',
        );
        if (untold) apply(untold, 'runtime', { threadId });
        // A resumed history can exceed the event source's 256-event startup
        // buffer and evict session:started (leaving the monitor "Starting").
        // Replay only once the runtime has subscribed, so history streams
        // directly to its consumer without dropping bootstrap metadata.
        pendingHistoryReplay = () => {
          const replayedTurnIds = replayCompletedTurns(turns);
          if (incomplete) {
            // The replay above is the oldest part of the thread, so the latest answer and turn the
            // projection now shows may be older than the real ones. Say so rather than look complete.
            apply(
              {
                type: 'adapter:native-event',
                adapter: 'codex',
                nativeType: 'thread.history.incomplete',
                diagnostic: {
                  code: 'codex-history-incomplete',
                  message:
                    `Codex thread history could not be read in full (${incomplete.reason}); ` +
                    `${replayedTurnIds.size} earliest turn(s) were replayed and later ones are missing.`,
                },
              },
              'runtime',
              { reason: incomplete.reason, turnsReplayed: replayedTurnIds.size },
            );
          }
          if (contextWindow && !contextWindowObserved) {
            emitMonitorBatch(
              monitorEvidence.contextBootstrapBatch(contextWindow, new Date().toISOString(), 'rollout-token-count'),
            );
            apply(contextWindow, 'native-log', { path: threadPath, bootstrap: 'rollout-token-count' });
          }
          historyReplayed = true;
          if (running) sayRunning(running);
          // Keep live traffic behind the replay barrier, including traffic
          // received between attachment and the first runtime subscription.
          // A completed turn already in the history read must not be reduced twice.
          for (const notification of queuedLiveNotifications.splice(0)) {
            const turnId = notificationTurnId(notification.params);
            if (turnId && replayedTurnIds.has(turnId) && isTurnStreamNotification(notification.method)) continue;
            consumeNotification(notification.method, notification.params);
          }
          for (const publish of behindReplay.splice(0)) publish();
        };
        attached = true;
        attaching = false;
        flushHistoryReplay();
      } catch (error) {
        if (!current()) return;
        // An explicit briefing resume must surface rejected native config instead of retrying it forever,
        // and so must a provider admission refusal (0.166.0): it lasts until the configuration changes.
        if (Object.keys(pickAgentBriefing(overrides ?? {})).length || error instanceof CodexModelProviderRefusedError) {
          attaching = false;
          throw error;
        }
        if (disposed || railClosed) break;
        await new Promise((r) => setTimeout(r, delay));
        delay = Math.min(Math.floor(delay * 1.5), 2000);
      }
    }
    if (!current()) return;
    if (!attached) {
      attaching = false; // disposed before the thread ever materialized
      return;
    }
    for (const l of threadListeners) l({ threadId, path: threadPath });
  }

  /** A thread the TUI moved to, as {@link CodexObserver.followThread} says. */
  async function followThread(thread: CodexFollowedThread, move: CodexThreadMove): Promise<void> {
    const threadId = str(thread.id);
    if (disposed || !threadId || threadId === sessionId) return;
    // A sub-agent's thread is the run's own child, which the monitor's actor rail already carries: the pane is where
    // it was. Codex sets `parentThreadId` only for one, and its `source` says `subAgent`.
    const source = rec(thread.source);
    if (str(thread.parentThreadId) !== undefined || (source !== undefined && 'subAgent' in source)) return;
    // A picker that has chosen nothing yet: this is its binding, not a move.
    if (sessionId === undefined) return attachThreadOrPublish(threadId, thread);
    // Filtering by id is enough here: this connection leaves the old thread only as `leaveThread` says.
    if (leftByTui === sessionId) unsubscribe(sessionId);
    leftByTui = undefined;
    emitMonitorBatch(monitorEvidence.leaveThreadBatch(new Date().toISOString()));
    attached = false;
    attaching = false;
    historyReplayed = false;
    pendingHistoryReplay = undefined;
    queuedLiveNotifications.length = 0;
    currentTurnId = undefined;
    turnStop.reset();
    contextWindowObserved = false;
    threadPath = undefined;
    for (const l of threadLeftListeners) l();
    // `fresh` stays false: a `/new` thread is resumable only from its first prompt, which is then replayed.
    await attachThreadOrPublish(threadId, thread, move);
  }

  function unsubscribe(threadId: string): void {
    client.request('thread/unsubscribe', { threadId }).catch(() => undefined);
  }

  /** A thread the TUI left, as {@link CodexObserver.leaveThread} says. */
  function leaveThread(threadId: string): void {
    if (disposed || !bringsToolServers(briefing)) return;
    if (threadId === sessionId) leftByTui = threadId;
    else unsubscribe(threadId);
  }

  /** Attach with no caller left to hear a provider refusal: it is published, and the attach goes no further. */
  async function attachThreadOrPublish(
    threadId: string,
    thread: Record<string, unknown> | undefined,
    move?: CodexThreadMove,
  ): Promise<void> {
    try {
      await attach(threadId, thread, false, undefined, move);
    } catch (error) {
      if (!(error instanceof CodexModelProviderRefusedError)) throw error;
      publishProviderRefusal(threadId, error);
    }
  }

  /** No caller awaits a passive or TUI-requested attach, so a provider refusal is published, not only thrown. */
  function publishProviderRefusal(threadId: string, error: CodexModelProviderRefusedError): void {
    apply(
      {
        type: 'adapter:native-event',
        adapter: 'codex',
        nativeType: 'thread.resume.refused',
        diagnostic: { code: 'codex-model-provider-refused', message: error.message },
      },
      'runtime',
      { threadId, refusal: error.refusal },
    );
  }

  function receive(method: string, params: Record<string, unknown> | undefined): void {
    // Before anything below holds it back: a stop is for the turn that runs now, wherever the replay has got to, and a
    // prompt is confirmed by the thread it was handed to, wherever the TUI has gone since.
    if (params) {
      turnStop.observe(method, params);
      prompts.observe(method, params);
    }
    if (!attached) {
      const notificationParams = params ?? {};
      if (attaching) {
        queuedLiveNotifications.push({ method, params: notificationParams });
        return;
      }
      // Passive mode only: wait for another client (the TUI) to create a thread.
      // Controller-owned start/resume never relies on this path.
      if (!opts.threadId && !opts.start && method === 'thread/started') {
        const thread = rec(params?.thread);
        const tid = str(thread?.id);
        if (tid && (!opts.selectThread || opts.selectThread(tid))) {
          void attach(tid, thread).catch((error: unknown) => {
            if (!(error instanceof CodexModelProviderRefusedError)) throw error;
            publishProviderRefusal(tid, error);
          });
        }
      }
      return; // ignore everything until we've attached to a thread
    }
    if (!historyReplayed) {
      queuedLiveNotifications.push({ method, params: params ?? {} });
      return;
    }
    // Only our thread's notifications drive the normalized stream (avoid cross-thread bleed).
    consumeNotification(method, params ?? {});
  }

  function afterReplay(publish: () => void): void {
    if (attached && !historyReplayed) behindReplay.push(publish);
    else publish();
  }

  /** Both must have come, in either order: the server's exit, and the close that ends what it had still sent. */
  function sayServerGone(): void {
    const reason = goneReason;
    if (reason === undefined || !railClosed) return;
    afterReplay(() => {
      emitMonitorBatch(monitorEvidence.serverGoneBatch(new Date().toISOString()));
      for (const event of normalizer.serverGone(reason)) apply(event, 'runtime', { reason });
    });
  }

  client.onNotification(receive);

  client.onServerRequest((method, params, id) => approvals.handle(method, params, id));

  client.onClose(({ code, signal }) => {
    if (disposed) return;
    prompts.transportClosed();
    // The TUI may still answer, but no resolution can reach this connection any more.
    approvals.settleAll('unknown', { transport: 'closed', code, signal });
    railClosed = true; // let any in-flight attach retry loop exit without ending the host process
    observation = 'terminal-only';
    const observedAt = new Date().toISOString();
    const detail = signal ? `signal:${signal}` : code === null ? 'transport closed' : `exit:${code}`;
    afterReplay(() => {
      emitMonitorBatch(monitorEvidence.railUnavailableBatch(observedAt, detail));
      if (attached) {
        apply(
          { type: 'adapter:native-event', adapter: 'codex', nativeType: 'app-server.transport.closed' },
          'runtime',
          {
            code,
            signal,
          },
        );
      }
    });
    sayServerGone();
  });

  try {
    const initialized = await client.request('initialize', { clientInfo: CLIENT_INFO, capabilities: {} });
    client.notify('initialized');
    stopsByTurnId = codexServerAtLeast(initialized, CODEX_TURN_STOP_SINCE);
    takesPrompts = codexServerAtLeast(initialized, CODEX_HAND_OVER_SINCE);
    asksForSummary = codexServerAtLeast(initialized, CODEX_TUI_SUMMARY_SINCE);
    oneConnection = codexServerAtLeast(initialized, CODEX_ONE_CONNECTION_SINCE);
    tellsSettings = codexServerAtLeast(initialized, CODEX_TELLS_SETTINGS_SINCE);
    servesCalls = codexServerAtLeast(initialized, CODEX_VOICE_SINCE);
    const { settled } = await withholdUntilAccepted(
      { briefing: pickAgentBriefing(opts.start ?? opts.resumeOverrides ?? {}), withheld: [] },
      opts.briefingRefusal,
      (briefing) =>
        preflightCodexBriefing(
          briefing,
          initialized,
          opts.start?.cwd ?? opts.configCwd ?? opts.resumeOverrides?.cwd,
          (method, params) => client.request(method, params),
        ),
    );
    briefing = settled.briefing;
    briefingWithheld = settled.withheld;
    opts = {
      ...opts,
      ...(opts.start ? { start: withAgentBriefing(opts.start, settled.briefing) } : {}),
      ...(opts.resumeOverrides ? { resumeOverrides: settledResumeOverrides(opts.resumeOverrides, settled) } : {}),
    };
    // Display names are optional metadata. Neither a slow catalog nor its request
    // timeout belongs on the native thread's ready path.
    void (async () => {
      try {
        const catalog = rec(await client.request('model/list', {}));
        const models = Array.isArray(catalog?.data)
          ? catalog.data
          : Array.isArray(catalog?.models)
            ? catalog.models
            : [];
        for (const value of models) {
          const model = rec(value);
          const displayName = str(model?.displayName);
          if (!displayName) continue;
          const id = str(model?.id);
          const wireModel = str(model?.model);
          if (id) modelNames.set(id, displayName);
          if (wireModel) modelNames.set(wireModel, displayName);
        }
      } catch {
        // A missing/older model-list method must not prevent session attachment.
      }
      // Release retained claims even when the transport closed during lookup.
      const catalogBatch = monitorEvidence.modelCatalogBatch(new Date().toISOString());
      if (disposed || railClosed) return;
      emitMonitorBatch(catalogBatch);
      enrichCurrentModelName();
    })();

    // Controller-owned bootstrap: create + materialize, or resume a known id,
    // before returning so callers can spawn `codex resume <id> --remote` with a
    // ready join key and the panel can leave `preparing` immediately.
    if (opts.start) {
      // The one place a managed thread's unset permissions are decided. Left out of
      // thread/start, they come from the app-server's own configuration, and the model is
      // told exactly what a typed `codex` tells it (0.157.1 probes S24/S25 and S27/S28:
      // identical permission text). The explicit defaults override a config.toml (S26
      // measured it), so they stay only for a caller that is not a typed launch.
      const fromConfiguration = opts.start.permissionDefaults === 'configuration';
      const sandbox = opts.start.sandbox ?? (fromConfiguration ? undefined : 'workspace-write');
      const approvalPolicy = opts.start.approvalPolicy ?? (fromConfiguration ? undefined : 'on-request');
      const startResult = await client.request('thread/start', {
        cwd: opts.start.cwd,
        model: opts.start.model,
        ...codexBriefingParams(opts.start, opts.start.effort),
        ...(sandbox ? { sandbox } : {}),
        ...(approvalPolicy ? { approvalPolicy } : {}),
      });
      const thread = rec(rec(startResult)?.thread);
      const tid = str(thread?.id) ?? str(thread?.sessionId);
      if (!tid) {
        await client.close();
        throw new Error('codex thread/start returned no thread id');
      }
      threadPath = str(thread?.path);
      // Empty text item materializes the rollout without a model turn (probe 3).
      // Without this, thread/resume and `codex resume --remote` fail with
      // "no rollout found" until the user types.
      await client.request('thread/inject_items', { threadId: tid, items: [...MATERIALIZE_ITEMS] });
      await attach(tid, thread, true);
      if (!attached) {
        await client.close();
        throw new Error(`codex observer failed to attach to owned thread ${tid}`);
      }
      applyEnvironmentFromResponse(
        rec(startResult),
        opts.start.cwd,
        opts.start.model,
        {
          ...(opts.start.model ? { model: opts.start.model } : {}),
          ...(opts.start.effort ? { effort: opts.start.effort } : {}),
          ...(approvalPolicy ? { approvalPolicy } : {}),
          ...(sandbox ? { sandboxPolicy: sandbox } : {}),
        },
        true,
      );
    } else if (opts.threadId) {
      await attach(opts.threadId, undefined, false, opts.resumeOverrides);
      if (!attached) {
        await client.close();
        throw new Error(`codex observer failed to attach to thread ${opts.threadId}`);
      }
    }
  } catch (error) {
    await client.close();
    throw error;
  }

  return {
    get sessionId() {
      return sessionId;
    },
    observationLevel: () => observation,
    threadPath: () => threadPath,
    briefing,
    briefingWithheld,
    oneConnection,
    tellsSettings,
    events: {
      onCandidate(listener) {
        const unsubscribe = events.onCandidate(listener);
        hasEventSubscriber = true;
        flushHistoryReplay();
        return unsubscribe;
      },
    },
    onThread(listener) {
      threadListeners.add(listener);
      return () => threadListeners.delete(listener);
    },
    onThreadLeft(listener) {
      threadLeftListeners.add(listener);
      return () => threadLeftListeners.delete(listener);
    },
    attachThread: (threadId) =>
      attach(threadId, undefined).catch((error: unknown) => {
        if (error instanceof CodexModelProviderRefusedError) publishProviderRefusal(threadId, error);
        throw error;
      }),
    followThread,
    leaveThread,
    get holdsCalls() {
      return servesCalls && attached && !railClosed;
    },
    get turnStop() {
      return stopsByTurnId && attached && !railClosed ? turnStop : undefined;
    },
    get prompt() {
      return takesPrompts && attached && !railClosed ? prompts : undefined;
    },
    settingsUpdated(params) {
      if (disposed) return;
      receive('thread/settings/updated', params);
    },
    serverGone(reason) {
      goneReason = reason;
      sayServerGone();
    },
    async dispose() {
      approvals.settleAll('unknown', { lifecycle: 'dispose' });
      disposed = true; // stop the attach retry loop if it is still running
      prompts.dispose();
      pendingHistoryReplay = undefined;
      queuedLiveNotifications.length = 0;
      events.close();
      await client.close();
    },
  };
}
