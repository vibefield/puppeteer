import { DEFAULT_MONITOR_FRESHNESS_POLICY, type AgentMonitorState } from '@vibefield/puppeteer-core';
import {
  compareMonitorRows,
  type AgentStatus,
  type MonitorAgentRow,
  type MonitorCost,
  type MonitorDeviceRef,
  type MonitorModelChange,
  type MonitorModelSnapshot,
  type MonitorSpawnMenu,
} from '@vibefield/puppeteer-view-sdk/model';
import { createAgentMonitorStore } from '../store.js';
import {
  agentStatus,
  carriedAmount,
  classifyTerminalStatus,
  deriveAgentRow,
  deriveTerminalRow,
  folderName,
  isStale,
  personaSets,
  projectKey,
  resolveProfileSet,
} from './derive.js';
import { deepEqual, freezeTree } from './equal.js';
import { clampPastWindow, derivePast, PAST_SILENCE_MS, unavailablePast, type PastLiveRun } from './past.js';
import { blockedProfileSets, spawnMenuOf } from './spawn.js';
import { EMPTY_UNREAD_LEDGER, reconcileUnread, type UnreadCandidate, type UnreadLedger } from './unread.js';
import { USAGE_STEP_MS, UsageLedger, type UsageHistory } from './usage-ledger.js';
import type {
  CreateMonitorBackendOptions,
  MonitorBackend,
  MonitorCarriedUsage,
  MonitorClock,
  MonitorHostProfileSet,
  MonitorHostRun,
  MonitorHostTerminal,
  MonitorScheduler,
  MonitorSelectTarget,
} from './ports.js';

export const DEFAULT_RECENCY_INTERVAL_MS = 10_000;

const defaultClock: MonitorClock = {
  now: () => Date.now(),
  schedule(delayMs, task) {
    const timer = setTimeout(task, delayMs);
    return () => clearTimeout(timer);
  },
};

/** One emission per macrotask: every push inside a turn lands in one change. */
const defaultScheduler: MonitorScheduler = (task) => {
  const timer = setTimeout(task, 0);
  return () => clearTimeout(timer);
};

/** The inputs a row was derived from; the same inputs mean the same row without deriving it again. */
interface AgentInputs {
  readonly kind: 'agent';
  readonly host: MonitorHostRun;
  readonly state: AgentMonitorState | undefined;
  readonly device: MonitorDeviceRef;
  readonly seq: number | undefined;
  readonly profileSet: string;
  readonly stale: boolean;
  readonly cost: MonitorCost | undefined;
  readonly unread: boolean;
}

interface TerminalInputs {
  readonly kind: 'terminal';
  readonly host: MonitorHostTerminal;
  readonly device: MonitorDeviceRef;
  readonly statusSince: number;
}

type RowInputs = AgentInputs | TerminalInputs;

interface RowEntry {
  readonly row: MonitorAgentRow;
  readonly inputs: RowInputs;
}

function sameInputs(previous: RowInputs, next: RowInputs): boolean {
  if (previous.kind !== next.kind) return false;
  if (previous.kind === 'agent' && next.kind === 'agent') {
    return (
      previous.state === next.state &&
      previous.seq === next.seq &&
      previous.profileSet === next.profileSet &&
      previous.stale === next.stale &&
      previous.cost === next.cost &&
      previous.unread === next.unread &&
      deepEqual(previous.device, next.device) &&
      deepEqual(previous.host, next.host)
    );
  }
  if (previous.kind === 'terminal' && next.kind === 'terminal') {
    return (
      previous.statusSince === next.statusSince &&
      deepEqual(previous.device, next.device) &&
      deepEqual(previous.host, next.host)
    );
  }
  return false;
}

/** Urgent: what a person waits on. Everything else coalesces to the next tick. */
function isUrgentTransition(previous: AgentMonitorState | undefined, next: AgentMonitorState): boolean {
  if (!previous) return true;
  return (
    previous.alive !== next.alive ||
    previous.status !== next.status ||
    JSON.stringify(previous.blockers) !== JSON.stringify(next.blockers)
  );
}

const EMPTY_ROWS: readonly MonitorAgentRow[] = Object.freeze([]);

/**
 * One backend per desktop, beside the runtime. It joins the runtime's run table
 * (the store, fed subscribe-before-list) with the host's facts, derives every
 * row once, and emits revisioned changes with structural sharing: a row whose
 * facts did not change keeps its object, and an idle model emits nothing.
 */
export function createMonitorBackend(options: CreateMonitorBackendOptions): MonitorBackend {
  const { runs: source, host, identity } = options;
  const clock = options.clock ?? defaultClock;
  const scheduler = options.scheduler ?? defaultScheduler;
  // M21: no bound of the backend's own; Core already bounds the mirror's text. A host may still pass one.
  const replyMaxLength = options.replyMaxLength ?? Number.POSITIVE_INFINITY;
  const staleAfterMs = options.staleAfterMs ?? DEFAULT_MONITOR_FRESHNESS_POLICY.staleAfterMs;
  const recencyIntervalMs = options.recencyIntervalMs ?? DEFAULT_RECENCY_INTERVAL_MS;
  const accumulateAcrossEpochs = (options.cost?.acrossEpochs ?? 'accumulate') === 'accumulate';
  const withholdUnobserved = (options.unobservedAgents ?? 'row') === 'terminal';
  const report = (error: unknown): void => {
    try {
      options.onError?.(error);
    } catch {
      // a diagnostic hook cannot interrupt the backend
    }
  };
  /** A verb's outcome is the host's to say; here a sink that throws or rejects is only reported. */
  const route = (call: () => void | Promise<void>): void => {
    try {
      Promise.resolve(call()).catch(report);
    } catch (error) {
      report(error);
    }
  };

  const store = createAgentMonitorStore({
    ...(options.notificationCapacity === undefined ? {} : { notificationCapacity: options.notificationCapacity }),
    onListenerError: report,
  });
  /** The model id each run carries, for the backend's lifetime. */
  const idByRun = new Map<string, string>();
  /**
   * The previous assembly's terminal ids by session, so a run named in the very tick its shell left the list still
   * finds it. One tick only: across more, the host contract (keep the PTY listed until its run is named) carries it.
   */
  let terminalIdBySession: ReadonlyMap<string, string> = new Map();
  const terminalStatus = new Map<string, { status: AgentStatus; since: number }>();
  /** The usage ledger, by run; a run's reading is taken once per state object. */
  const ledger = new UsageLedger();
  const observed = new Map<string, AgentMonitorState | undefined>();
  const costCache = new Map<
    string,
    {
      history: UsageHistory | undefined;
      ratePerMin: number | undefined;
      carriedUsd: number | undefined;
      carriedCoverage: 'complete' | 'partial' | undefined;
      unpriced: boolean;
      cost: MonitorCost | undefined;
    }
  >();
  let entries = new Map<string, RowEntry>();
  /** Unread (L5): the fold, and what each screen reports it shows in its active pane. */
  let unread: UnreadLedger = EMPTY_UNREAD_LEDGER;
  const shownByScreen = new Map<string, ReadonlySet<string>>();
  /** Q05: the host's seeded last sights, each taken at the fold that first names its row, then the ledger's. */
  const seededSeenAt = new Map(options.seenAt ?? []);
  /** The spawn menu as last emitted; a recompute carries a new one only when it differs. */
  let lastSpawn: MonitorSpawnMenu | undefined;
  let personasOf: { sets: readonly MonitorHostProfileSet[] | null; personas: ReadonlyMap<string, string> } | undefined;

  let snapshot: MonitorModelSnapshot = Object.freeze({ revision: 0, rows: EMPTY_ROWS });
  const listeners = new Set<(change: MonitorModelChange) => void>();
  /** Listeners are hearing a change; a flush asked for meanwhile is held until they have all heard it. */
  let emitting = false;
  let flushHeld = false;
  let cancelTick: (() => void) | undefined;
  let cancelRecency: (() => void) | undefined;
  let cancelStep: (() => void) | undefined;
  let disposed = false;

  /**
   * The row's cost from the ledger's history and core's live rate, on top of what the host carried from the session's
   * earlier runs (`MonitorHostRun.carried`); the same object while none of them moved. The carried total is priced
   * work: with it the row has a cost before the run has priced anything of its own, and work the run could not price
   * (`unpriced`) makes the whole a floor.
   */
  const costOf = (
    runtimeRunId: string,
    history: UsageHistory | undefined,
    ratePerMin: number | undefined,
    carried: MonitorCarriedUsage | undefined,
    unpriced: boolean,
  ): MonitorCost | undefined => {
    const carriedUsd = carriedAmount(carried?.usd);
    const carriedCoverage = carriedUsd === undefined ? undefined : (carried?.coverage ?? 'complete');
    const cached = costCache.get(runtimeRunId);
    if (
      cached &&
      cached.history === history &&
      cached.ratePerMin === ratePerMin &&
      cached.carriedUsd === carriedUsd &&
      cached.carriedCoverage === carriedCoverage &&
      cached.unpriced === unpriced
    )
      return cached.cost;
    const own = history?.total;
    const cost =
      own === undefined && carriedUsd === undefined
        ? undefined
        : freezeTree({
            usd: (own ?? 0) + (carriedUsd ?? 0),
            coverage:
              carriedCoverage === undefined
                ? (history?.coverage ?? 'unavailable')
                : carriedCoverage === 'partial' || (own === undefined ? unpriced : history?.coverage !== 'complete')
                  ? 'partial'
                  : 'complete',
            ...(ratePerMin === undefined ? {} : { burnPerHour: ratePerMin * 60 }),
            ...(history?.series === undefined ? {} : { series: history.series }),
          });
    costCache.set(runtimeRunId, { history, ratePerMin, carriedUsd, carriedCoverage, unpriced, cost });
    return cost;
  };

  const personas = (sets: readonly MonitorHostProfileSet[] | null): ReadonlyMap<string, string> => {
    if (personasOf?.sets !== sets) personasOf = { sets, personas: personaSets(sets) };
    return personasOf.personas;
  };

  const schedule = (): void => {
    if (disposed || cancelTick) return;
    let ran = false;
    const cancel = scheduler(() => {
      ran = true;
      cancelTick = undefined;
      flush();
    });
    // A scheduler may run the tick before it returns; then nothing is left to cancel, and holding its cancel would
    // stall every later tick.
    if (!ran) cancelTick = cancel;
  };

  const flush = (): void => {
    if (disposed) return;
    // A flush asked for while the listeners hear a change (a screen reporting what it shows, an urgent push, a tick
    // run at once) waits for the loop to end, so every listener hears revision n before n + 1.
    if (emitting) {
      flushHeld = true;
      return;
    }
    do {
      flushHeld = false;
      cancelTick?.();
      cancelTick = undefined;
      const change = recompute();
      if (change) emit(change);
    } while (flushHeld && !disposed);
  };

  const emit = (
    change: Omit<MonitorModelChange, 'since' | 'revision'> & { rows: readonly MonitorAgentRow[] },
  ): void => {
    const since = snapshot.revision;
    const revision = since + 1;
    const spawn = change.spawn ?? snapshot.spawn;
    snapshot = Object.freeze({
      revision,
      rows: Object.freeze(change.rows),
      ...(spawn ? { spawn } : {}),
    });
    const published: MonitorModelChange = Object.freeze({
      since,
      revision,
      upserts: Object.freeze(change.upserts),
      removed: Object.freeze(change.removed),
      ...(change.spawn ? { spawn: change.spawn } : {}),
    });
    emitting = true;
    try {
      for (const listener of [...listeners]) {
        try {
          listener(published);
        } catch (error) {
          report(error);
        }
      }
    } finally {
      emitting = false;
    }
  };

  /** Every row some screen shows: in front of the user. */
  const shownIds = (): ReadonlySet<string> => {
    if (shownByScreen.size === 1) return shownByScreen.values().next().value ?? new Set<string>();
    const union = new Set<string>();
    for (const ids of shownByScreen.values()) for (const id of ids) union.add(id);
    return union;
  };

  /** The ledger with the seeded last sight of each row this fold names for the first time (Q05). */
  const withSeeds = (ledger: UnreadLedger, candidates: readonly UnreadCandidate[]): UnreadLedger => {
    if (seededSeenAt.size === 0) return ledger;
    let seenAtById: Map<string, number> | undefined;
    for (const { id } of candidates) {
      const seenAt = seededSeenAt.get(id);
      if (seenAt === undefined) continue;
      // Taken once: from here the ledger carries the row, and drops it when the row leaves, as it drops any row.
      seededSeenAt.delete(id);
      seenAtById ??= new Map(ledger.seenAtById);
      seenAtById.set(id, seenAt);
    }
    return seenAtById === undefined ? ledger : { seenAtById, unreadIds: ledger.unreadIds };
  };

  /** Keeps the previous frozen row when the newly derived one says the same thing (MV-D21). */
  const settle = (previous: RowEntry | undefined, row: MonitorAgentRow, inputs: RowInputs): RowEntry => {
    if (previous && deepEqual(previous.row, row)) return { row: previous.row, inputs };
    return { row: freezeTree(row), inputs };
  };

  const recompute = ():
    | { upserts: MonitorAgentRow[]; removed: string[]; rows: MonitorAgentRow[]; spawn?: MonitorSpawnMenu }
    | undefined => {
    const facts = host.getFacts();
    const nowMs = clock.now();
    const device = facts.device;
    const sets = personas(facts.profileSets);
    const next = new Map<string, RowEntry>();
    const upserts: MonitorAgentRow[] = [];

    // 1. The bare terminals, by the id each would be a row under.
    const liveTerminals = facts.terminals.filter((terminal) => terminal.exited !== true);
    const tidBySession = new Map(
      liveTerminals.map((terminal) => [terminal.sessionId, terminal.identity ?? terminal.sessionId]),
    );

    // 2. The runs, each under the id it carries: a run promoted from a shell takes the shell row's id;
    //    otherwise its runtimeRunId, which already survives epochs and PTY swaps. No id is held twice.
    const taken = new Set<string>();
    const agents: Array<{ host: MonitorHostRun; state: AgentMonitorState | undefined; id: string }> = [];
    for (const run of facts.runs) {
      const state = store.getState(run.runtimeRunId);
      // M25: one record of removals, the store's capped seal. A run the runtime removed and nothing has revived is
      // no row, even while the host names it again, as long as its seal is within the cap.
      if (!state && store.isSealed(run.runtimeRunId)) continue;
      // M17 — Godview's reading: until the runtime's first state the run is no row and claims nothing, so its
      // terminal stands in; at that state the run takes the terminal row's id below, and the shell keeps its body.
      if (!state && withholdUnobserved) continue;
      let id = idByRun.get(run.runtimeRunId);
      if (id === undefined || taken.has(id)) {
        const terminalId = (session: string | undefined): string | undefined =>
          session === undefined ? undefined : (tidBySession.get(session) ?? terminalIdBySession.get(session));
        const candidates = [
          run.terminalIdentity,
          terminalId(run.terminalSessionId),
          terminalId(run.replacedTerminalSessionId),
          run.runtimeRunId,
        ];
        id = candidates.find((candidate) => candidate !== undefined && !taken.has(candidate)) ?? run.runtimeRunId;
        idByRun.set(run.runtimeRunId, id);
      }
      taken.add(id);
      agents.push({ host: run, state, id });
    }

    // 3. The terminals no agent speaks for (its PTY, the one it replaced, or its very id), each on its status clock.
    const claimedSessions = new Set<string>();
    for (const agent of agents) {
      if (agent.host.terminalSessionId !== undefined) claimedSessions.add(agent.host.terminalSessionId);
      if (agent.host.replacedTerminalSessionId !== undefined) claimedSessions.add(agent.host.replacedTerminalSessionId);
    }
    const terminals: Array<{ host: MonitorHostTerminal; id: string; statusSince: number }> = [];
    const liveTerminalIds = new Set<string>();
    for (const terminal of liveTerminals) {
      const id = tidBySession.get(terminal.sessionId) ?? terminal.sessionId;
      if (claimedSessions.has(terminal.sessionId) || taken.has(id) || liveTerminalIds.has(id)) continue;
      liveTerminalIds.add(id);
      const status = classifyTerminalStatus(terminal.activity);
      let known = terminalStatus.get(id);
      if (!known || known.status !== status) {
        known = { status, since: known ? nowMs : terminal.createdAt || nowMs };
        terminalStatus.set(id, known);
      }
      terminals.push({ host: terminal, id, statusSince: known.since });
    }
    for (const id of [...terminalStatus.keys()]) if (!liveTerminalIds.has(id)) terminalStatus.delete(id);

    // 4. Unread (L5): the single-window fold over every row, "active" being "some screen reports it shown". The
    //    ledger lives as long as the backend (Q05, ruled by James 2026-10-27; it lived only while a screen was open,
    //    M20): with no screen open nothing is shown, so a turn that ends meanwhile is marked, and the next screen to
    //    open (a reload, Godview opened again) finds the mark. A row is seen for the first time at the fold that first
    //    names it, or at the time the host seeded for it (`seenAt`).
    const shown = shownIds();
    const candidates: UnreadCandidate[] = [
      ...agents.map((agent): UnreadCandidate => {
        const since = agent.state ? Date.parse(agent.state.statusSince) : Number.NaN;
        return {
          id: agent.id,
          status: agentStatus(agent.host, agent.state),
          active: shown.has(agent.id),
          hasAgent: true,
          ...(Number.isFinite(since) ? { statusSinceMs: since } : {}),
        };
      }),
      ...terminals.map((terminal): UnreadCandidate => ({
        id: terminal.id,
        status: classifyTerminalStatus(terminal.host.activity),
        active: shown.has(terminal.id),
        hasAgent: false,
      })),
    ];
    unread = reconcileUnread(withSeeds(unread, candidates), candidates, nowMs);

    // 5. Agent rows.
    for (const agent of agents) {
      const { runtimeRunId } = agent.host;
      const key = projectKey(agent.host, agent.state);
      const seq = key === undefined ? undefined : (identity.seq(key) ?? identity.deal(key));
      if (agent.state !== observed.get(runtimeRunId) || !observed.has(runtimeRunId)) {
        // M15 — `accumulate` is Godview's reading: the run is `${runtimeRunId}:${epoch}` (a new epoch is a new run)
        // and the conversation the provider plus the native session id, so a resume adds up and a new conversation
        // resets. `current` is VibeField's: the run alone, so a new epoch replaces the total.
        observed.set(runtimeRunId, agent.state);
        const nativeSessionId = agent.state?.session.nativeSessionId ?? agent.host.nativeSessionId;
        ledger.observe(
          {
            id: runtimeRunId,
            ...(agent.state
              ? {
                  ...(accumulateAcrossEpochs ? { runId: `${runtimeRunId}:${agent.state.runtimeEpoch}` } : {}),
                  revision: agent.state.revision,
                  usage: agent.state.usage,
                }
              : {}),
            ...(accumulateAcrossEpochs && nativeSessionId
              ? { session: { providerId: agent.host.provider.id, nativeSessionId } }
              : {}),
          },
          nowMs,
        );
      }
      const inputs: AgentInputs = {
        kind: 'agent',
        host: agent.host,
        state: agent.state,
        device,
        seq,
        profileSet: resolveProfileSet(agent.host, sets),
        stale: isStale(agent.host, agent.state, nowMs, staleAfterMs),
        cost: costOf(
          runtimeRunId,
          ledger.history(runtimeRunId),
          agent.state?.usage.costRatePerMin,
          agent.host.carried,
          (agent.state?.usage.cumulativeTokens ?? 0) > 0,
        ),
        unread: unread.unreadIds.has(agent.id),
      };
      const previous = entries.get(agent.id);
      const entry =
        previous && sameInputs(previous.inputs, inputs)
          ? { row: previous.row, inputs }
          : settle(previous, deriveAgentRow({ id: agent.id, replyMaxLength, ...inputs }), inputs);
      next.set(agent.id, entry);
      if (entry.row !== previous?.row) upserts.push(entry.row);
    }

    // 6. Terminal rows.
    for (const terminal of terminals) {
      const inputs: TerminalInputs = {
        kind: 'terminal',
        host: terminal.host,
        device,
        statusSince: terminal.statusSince,
      };
      const previous = entries.get(terminal.id);
      const entry =
        previous && sameInputs(previous.inputs, inputs)
          ? { row: previous.row, inputs }
          : settle(
              previous,
              deriveTerminalRow({ id: terminal.id, host: terminal.host, device, statusSince: terminal.statusSince }),
              inputs,
            );
      next.set(terminal.id, entry);
      if (entry.row !== previous?.row) upserts.push(entry.row);
    }

    // 7. What left, and what to forget.
    const removed = [...entries.keys()].filter((id) => !next.has(id));
    const named = new Set(facts.runs.map((run) => run.runtimeRunId));
    for (const runtimeRunId of new Set([...idByRun.keys(), ...observed.keys()])) {
      if (named.has(runtimeRunId) || store.getState(runtimeRunId) !== undefined) continue;
      idByRun.delete(runtimeRunId);
      observed.delete(runtimeRunId);
      costCache.delete(runtimeRunId);
      ledger.forget(runtimeRunId);
    }
    terminalIdBySession = tidBySession;
    entries = next;

    // 8. The spawn menu, from the host's device and profiles and the rows' blocked dots; carried only when it changed.
    const unsorted = [...next.values()].map((entry) => entry.row);
    const menu = spawnMenuOf(facts, blockedProfileSets(unsorted));
    const spawn = lastSpawn && deepEqual(lastSpawn, menu) ? undefined : freezeTree(menu);
    if (spawn) lastSpawn = spawn;
    if (upserts.length === 0 && removed.length === 0 && !spawn) return undefined;
    const rows = unsorted.sort(compareMonitorRows);
    return { upserts, removed, rows, ...(spawn ? { spawn } : {}) };
  };

  // The run table, fed subscribe-before-list over the runtime's push bus.
  const unsubscribeState = source.onState((state) => {
    if (disposed) return;
    const previous = store.getState(state.runtimeRunId);
    if (!store.acceptState(state)) return;
    if (isUrgentTransition(previous, state)) flush();
    else schedule();
  });
  const unsubscribeNotification = source.onNotification((notification) => {
    if (!disposed) store.acceptNotification(notification);
  });
  const unsubscribeRemoved = source.onRemoved((removal) => {
    if (disposed) return;
    if (!store.remove(removal)) return;
    flush();
  });
  const ready = source
    .listStates()
    .then((states) => {
      if (disposed) return;
      store.acceptStates(states);
      schedule();
    })
    .catch((error: unknown) => {
      report(error);
    });
  const unsubscribeHost = host.subscribe(() => schedule());

  // The 10 s clock: recency is re-read, and only a row whose staleness flipped is rebuilt.
  const armRecency = (): void => {
    cancelRecency = clock.schedule(recencyIntervalMs, () => {
      cancelRecency = undefined;
      if (disposed) return;
      schedule();
      armRecency();
    });
  };
  armRecency();

  // The 30 s step, aligned to the boundaries so every row's bars shift together; a row whose window holds spend
  // re-emits once per step.
  const armStep = (): void => {
    cancelStep = clock.schedule(USAGE_STEP_MS - (clock.now() % USAGE_STEP_MS), () => {
      cancelStep = undefined;
      if (disposed) return;
      if (ledger.step(clock.now()).length > 0) schedule();
      armStep();
    });
  };
  armStep();
  schedule();

  const idOf = (runtimeRunId: string): string | undefined => {
    if (disposed) return undefined;
    const id = idByRun.get(runtimeRunId);
    const inputs = id === undefined ? undefined : entries.get(id)?.inputs;
    return inputs?.kind === 'agent' && inputs.host.runtimeRunId === runtimeRunId ? id : undefined;
  };

  return {
    ready,
    getSnapshot: () => snapshot,
    subscribe(onChange) {
      listeners.add(onChange);
      return () => listeners.delete(onChange);
    },
    command(command) {
      if (disposed) return false;
      if (command.type === 'select') {
        const entry = entries.get(command.id);
        if (!entry) return false;
        const { inputs } = entry;
        const target: MonitorSelectTarget =
          inputs.kind === 'agent'
            ? {
                id: command.id,
                kind: 'agent',
                runtimeRunId: inputs.host.runtimeRunId,
                ...(inputs.host.terminalSessionId === undefined
                  ? {}
                  : { terminalSessionId: inputs.host.terminalSessionId }),
              }
            : { id: command.id, kind: 'terminal', terminalSessionId: inputs.host.sessionId };
        route(() => options.sink.select(target));
        return true;
      }
      if (command.type === 'acknowledge') {
        // Godview's keep-until-acknowledged flow (monitor-ipc.ts `acknowledgeAgentFailureForIpc`): a crashed run's
        // row stays until its failure is acknowledged. The runtime accepts only a retained, dead failure blocker,
        // then removes the run, and the row goes through the ordinary removal.
        const inputs = entries.get(command.id)?.inputs;
        const acknowledge = source.acknowledgeFailure;
        if (!inputs || inputs.kind !== 'agent' || !acknowledge) return false;
        const state = inputs.state;
        const failure =
          state?.alive === false ? state.blockers.find((blocker) => blocker.kind === 'failure') : undefined;
        if (!failure) return false;
        const { runtimeRunId } = inputs.host;
        route(() => acknowledge(runtimeRunId, failure.id).then(() => undefined));
        return true;
      }
      const menu = lastSpawn ?? spawnMenuOf(host.getFacts(), new Set());
      const deviceId = command.target?.deviceId;
      const device =
        deviceId === undefined
          ? menu.devices.find((candidate) => candidate.self === true)
          : menu.devices.find((candidate) => candidate.id === deviceId);
      if (!device) return false;
      // Only `ready` takes a terminal; this desktop also while its profiles are still being read (today's hold).
      if (device.state !== 'ready' && !(device.self === true && device.state === 'reading')) return false;
      const profileSet = command.target?.profileSet;
      if (
        profileSet !== undefined &&
        device.profiles !== undefined &&
        !device.profiles.some((profile) => profile.id === profileSet)
      ) {
        return false;
      }
      route(() =>
        options.sink.create({
          ...(command.at ? { at: command.at } : {}),
          device: { id: device.id, self: device.self === true },
          ...(profileSet === undefined ? {} : { profileSet }),
        }),
      );
      return true;
    },
    reportShown(screenId, ids) {
      if (disposed) return;
      const next = new Set(ids);
      const previous = shownByScreen.get(screenId);
      if (previous && previous.size === next.size && [...next].every((id) => previous.has(id))) return;
      // A first report opens the screen, an empty one too (its pane shows nothing).
      shownByScreen.set(screenId, next);
      // Looking at a row clears its mark now, not a tick later: the screen that reported is waiting on it.
      flush();
    },
    forgetScreen(screenId) {
      // What it showed is shown no more, so from now those rows earn marks; the ledger stays (Q05).
      if (disposed || !shownByScreen.delete(screenId)) return;
      flush();
    },
    seenAt() {
      // A copy: the ledger is the backend's, and the host keeps what it reads.
      return new Map(unread.seenAtById);
    },
    idOf,
    async readPast(asked, signal) {
      const window = clampPastWindow(asked) ?? { sinceMs: asked.untilMs, untilMs: asked.untilMs };
      const port = options.history;
      // no record source: nothing to lend (a view draws runtime state alone, with no words about a past)
      if (port === undefined) return undefined;
      if (window.untilMs <= window.sinceMs) {
        return freezeTree(unavailablePast(window, clock.now(), 'The window asked holds no time'));
      }
      let activity;
      try {
        activity = await port.read(window, { silenceMs: PAST_SILENCE_MS, ...(signal ? { signal } : {}) });
      } catch (error) {
        // the host's words: a record that is not running, starting, or a desktop asleep
        const detail = error instanceof Error && error.message !== '' ? error.message : 'The record did not answer';
        return freezeTree(unavailablePast(window, clock.now(), detail));
      }
      if (disposed) return freezeTree(unavailablePast(window, clock.now(), 'The monitor has stopped'));
      // joined with the model as it is when the record answered, never as it was asked
      const live: PastLiveRun[] = [];
      for (const [id, entry] of entries) {
        const { inputs } = entry;
        if (inputs.kind !== 'agent') continue;
        const nativeSessionId = inputs.state?.session.nativeSessionId ?? inputs.host.nativeSessionId;
        if (!nativeSessionId) continue;
        live.push({ id, providerId: inputs.host.provider.id, nativeSessionId, statusSince: entry.row.statusSince });
      }
      return freezeTree(
        derivePast({
          window,
          activity,
          live,
          // a copy: the snapshot is frozen whole, and the host's facts are the host's
          device: { ...host.getFacts().device },
          identity,
          readAt: clock.now(),
        }),
      );
    },
    async readSpend(window, signal) {
      if (options.spend === undefined) return undefined;
      const { sessions, ...answer } = await options.spend.read(window, { ...(signal ? { signal } : {}) });
      return freezeTree({
        ...answer,
        sessions: sessions.map(({ runtimeRunId, project, ...session }) => {
          const id = runtimeRunId === undefined ? undefined : idOf(runtimeRunId);
          // read, never dealt, as a past's colour is
          const seq = project === undefined ? undefined : identity.seq(project);
          return {
            ...session,
            ...(id === undefined ? {} : { id }),
            ...(project === undefined
              ? {}
              : { project: { name: folderName(project, session.provider), ...(seq === undefined ? {} : { seq }) } }),
          };
        }),
      });
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      cancelTick?.();
      cancelTick = undefined;
      cancelRecency?.();
      cancelRecency = undefined;
      cancelStep?.();
      cancelStep = undefined;
      unsubscribeState();
      unsubscribeNotification();
      unsubscribeRemoved();
      unsubscribeHost();
      listeners.clear();
      store.clear();
    },
  };
}
