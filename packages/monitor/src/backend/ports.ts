import type {
  AgentRowKind,
  AgentTier,
  CostCoverage,
  MonitorDeviceRef,
  MonitorModelChange,
  MonitorModelSnapshot,
  MonitorPastSnapshot,
  MonitorSeries,
  MonitorSpawnDevice,
  MonitorSpawnTarget,
  MonitorSpendSnapshot,
  MonitorSpendStep,
  MonitorSpendWindow,
  MonitorStop,
} from '@vibefield/puppeteer-view-sdk/model';
import type { AgentMonitorSource } from '../store.js';

/** The runtime's door into the backend: the store's source, plus the one verb the runtime answers (M3). */
export interface MonitorRunSource extends AgentMonitorSource {
  /** Acknowledges a retained, dead failure blocker; the runtime then removes the run and the row goes with it. */
  acknowledgeFailure?(runtimeRunId: string, blockerId: string): Promise<boolean>;
}

/**
 * The ports the backend is built from. Everything a host knows and the runtime
 * does not comes through `MonitorHostPort`; the runtime comes through the
 * store's `AgentMonitorSource` (`runtimeRunSource`); identity through
 * `ProjectIdentityStore` (L4); verbs leave through `MonitorCommandSink`.
 */

/**
 * What a session had used before the run that continues it, as the host kept it. The runtime counts a run's own live
 * usage alone (a resumed session's history is replayed, never counted again), and the backend holds its totals in
 * memory, so only a host that keeps them can say what came before: a resume in a new run, or the same run met again
 * by a new backend.
 */
export interface MonitorCarriedUsage {
  /** Estimated API-equivalent USD. */
  readonly usd?: number | undefined;
  /** How much of that work was priced. Absent: all of it. */
  readonly coverage?: 'complete' | 'partial' | undefined;
  readonly tokens?: number | undefined;
}

/**
 * What the session's record says it has used: every conversation the pane has held, their subagents too (VibeField:
 * Rosetta's count). Estimated API-equivalent USD, never an invoice.
 */
export interface MonitorRecordedUsage {
  /** Absent: nothing of it has a price. */
  readonly usd?: number | undefined;
  /** `partial`: at least this much. */
  readonly coverage: CostCoverage;
  readonly tokens?: number | undefined;
  /** USD an hour: what was spent in the last five minutes, times twelve. Absent: nothing was. */
  readonly burnPerHour?: number | undefined;
  /** The row's short window (`USAGE_STEP_COUNT` steps of `USAGE_STEP_MS`). Absent: it holds no spend. */
  readonly series?: MonitorSeries | undefined;
}

/** What only the host knows about one run it manages. */
export interface MonitorHostRun {
  readonly creationId?: string | undefined;
  readonly runtimeRunId: string;
  /** When the run was born as the host knows it, epoch ms. */
  readonly createdAt: number;
  readonly provider: { readonly id: string; readonly label: string };
  /**
   * The host's own title for the run, when it keeps one (a launch's, or the record's at a resume). The row's title
   * until the provider says the session's own, which outranks it.
   */
  readonly title?: string | undefined;
  /** The PTY on this desktop the run is in, when the host holds one. */
  readonly terminalSessionId?: string | undefined;
  /** AR-4: the PTY this run replaced at a resume-when-idle; a pane may still be showing it. */
  readonly replacedTerminalSessionId?: string | undefined;
  /** The stable identity the host keeps for its PTY across handoffs, when it keeps one. */
  readonly terminalIdentity?: string | undefined;
  /**
   * The canonical root the host folds the project to: the key its colour is dealt by. Absent: the backend falls back to
   * the observed directory. Null: the host folds projects itself and has not folded this run's yet, so the row deals
   * nothing and wears the neutral ramp until the host names its key (puppeteer Godview's registry folds a workspace to
   * its Git root asynchronously, and its rows wear the ramp until then).
   */
  readonly projectKey?: string | null | undefined;
  readonly workspace?:
    | {
        readonly root?: string | undefined;
        readonly sourcePath?: string | undefined;
        readonly branch?: string | undefined;
      }
    | undefined;
  /**
   * A branch the host supplies for when the observation names none (M26): shown when the runtime saw no repository
   * (`git: null`) or no branch (a detached HEAD), and when nothing looked. Puppeteer's Godview supplies its
   * workspace's branch, as its seam fell back to it; VibeField supplies none, which keeps its observation-first rule.
   */
  readonly fallbackBranch?: string | undefined;
  /** The terminal's own directory, the last fallback for the project's name. */
  readonly cwd?: string | undefined;
  readonly profileId?: string | undefined;
  /** The Agent Profile SET the run was born under, when the host knows it. */
  readonly profileSet?: string | undefined;
  /** The label of the account the run is bound to. */
  readonly account?: string | undefined;
  readonly tier?: AgentTier | undefined;
  /** AR-4: the host's word for a run nothing drives yet (`resume-when-idle`). */
  readonly pending?: string | undefined;
  /** The host's own liveness. False outranks a lagging mirror: a witnessed exit. */
  readonly alive?: boolean | undefined;
  readonly nativeSessionId?: string | undefined;
  /** A stop the host has in flight for this run, in its own words; the row carries it as `stop`. */
  readonly stop?: MonitorStop | undefined;
  /**
   * What the session had used before this run's own counting began (see `MonitorCarriedUsage`). The row's cost and
   * token totals are this plus what the run has used since; its rate and its recent series are the run's alone.
   * Absent: the totals are the run's own.
   */
  readonly carried?: MonitorCarriedUsage | undefined;
  /**
   * What the session's record says. Given: the row's cost and tokens, whole; `carried` and the run's own count are
   * not added, since one count is never mixed with another. Absent (an agent the record does not read, a session's
   * first second): those two, as ever.
   */
  readonly recorded?: MonitorRecordedUsage | undefined;
}

/** A terminal on this desktop no agent has claimed, as the host lists it. */
export interface MonitorHostTerminal {
  readonly inputUsed?: boolean | undefined;
  readonly creationId?: string | undefined;
  readonly sessionId: string;
  /** The stable identity across PTY handoffs, when the host keeps one. */
  readonly identity?: string | undefined;
  /** Epoch ms; 0 means unknown (a roster row with no birth time). */
  readonly createdAt: number;
  readonly cwd?: string | undefined;
  readonly title?: string | undefined;
  /** What the terminal is doing, in the floor's own word (`foreground-job`). */
  readonly activity?: { readonly kind: string } | undefined;
  /** The Agent Profile SET its shell was born under. */
  readonly profileSet?: string | undefined;
  readonly workloadClass?: string | undefined;
  readonly exited?: boolean | undefined;
}

export interface MonitorHostPersona {
  readonly profileId: string;
  /** The provider's label, as the host's catalog names it. */
  readonly providerLabel: string;
  readonly loggedIn?: boolean | undefined;
}

/** An Agent Profile SET, as the host's feed lists it. */
export interface MonitorHostProfileSet {
  readonly id: string;
  readonly label: string;
  readonly kind: 'native' | 'managed';
  readonly glyph?: string | undefined;
  readonly isDefault?: boolean | undefined;
  readonly personas: readonly MonitorHostPersona[];
}

export interface MonitorHostFacts {
  /** This desktop (`self: true`); every row carries it. */
  readonly device: MonitorDeviceRef;
  readonly runs: readonly MonitorHostRun[];
  readonly terminals: readonly MonitorHostTerminal[];
  /** Null while the feed has not answered: the spawn menu says `reading`. */
  readonly profileSets: readonly MonitorHostProfileSet[] | null;
  /** Other desktops that can take a terminal from here, worded by the host (SB-6, later). */
  readonly spawnPeers?: readonly MonitorSpawnDevice[] | undefined;
}

/** Pull with notify: the backend reads the facts whenever the host says they moved. */
export interface MonitorHostPort {
  getFacts(): MonitorHostFacts;
  subscribe(listener: () => void): () => void;
}

/**
 * The project colour's identity (L4): a key is dealt a sequence the first time
 * an agent runs in it and keeps it for life; a sequence is never reused. The
 * host persists it (fieldd's state store, Godview's registry); the backend
 * only asks.
 */
export interface ProjectIdentityStore {
  seq(key: string): number | undefined;
  /** The key's sequence, dealing the next one when the key is new. */
  deal(key: string): number;
}

/** A window of time the record is asked about, epoch ms. */
export interface MonitorPastWindow {
  readonly sinceMs: number;
  readonly untilMs: number;
}

/** One stretch of a turn with no recorded activity, longer than the cut the backend asked for. */
export interface MonitorRecordedSilence {
  readonly from: number;
  readonly to: number;
}

/** One turn of a recorded session: its first and last activity, and the silences inside it. */
export interface MonitorRecordedTurn {
  readonly firstAt: number;
  readonly lastAt: number;
  readonly silences?: readonly MonitorRecordedSilence[] | undefined;
}

/** A top-level session the record holds activity for in the window. */
export interface MonitorRecordedSession {
  /** The runtime's provider id (the host translates the record's own word): with the native id, the join key. */
  readonly provider: { readonly id: string; readonly label: string };
  readonly nativeSessionId: string;
  /** When the session began, as the record knows it. */
  readonly startedAt?: number | undefined;
  /** Its first and last recorded activity, the whole session's (not clipped to the window). */
  readonly firstAt: number;
  readonly lastAt: number;
  /** The key its project's colour is dealt by, as the host folds it (a live run's `projectKey` for the same place). */
  readonly projectKey?: string | undefined;
  /** The folder name to show; absent: the key's last segment. */
  readonly projectName?: string | undefined;
  /** The record's own title for the session. */
  readonly title?: string | undefined;
  /** Its turns that touch the window, oldest first. Absent: only the bounds were read (the floor). */
  readonly turns?: readonly MonitorRecordedTurn[] | undefined;
}

/**
 * A run THIS host's runtime ran, alive or long gone, as the host's own records keep it (VibeField: fieldd's signed
 * session records). The backend joins the record's sessions to these by provider and native session id (AR-D3): only
 * a session that is one of them is ever a lane. A session the record holds that this runtime never ran (an agent
 * started in another terminal app) is no lane, live or ended.
 */
export interface MonitorRecordedRun {
  readonly provider: { readonly id: string; readonly label: string };
  readonly nativeSessionId: string;
  readonly runtimeRunId: string;
  /** When the run was born, epoch ms. */
  readonly createdAt?: number | undefined;
  /** The Agent Profile SET it ran under. */
  readonly profileSet?: string | undefined;
  /** The canonical root the host folds its project to: the key a live run's colour was dealt by. */
  readonly projectKey?: string | undefined;
  /** The host's title for the run, when it kept one. */
  readonly title?: string | undefined;
}

/** What the record answered for a window. */
export interface MonitorRecordedActivity {
  /** `turns` when sessions carry their turns; `bounds` when only first and last activity were read. */
  readonly fidelity: 'turns' | 'bounds';
  /** Some of the record could not be read; `detail` says what, in words. */
  readonly partial: boolean;
  readonly detail?: string | undefined;
  readonly sessions: readonly MonitorRecordedSession[];
  /** This host's runs whose sessions may be in the window (it may list more; the join keeps only the matched). */
  readonly runs: readonly MonitorRecordedRun[];
}

/**
 * The record, as the host reads it (VibeField: fieldd over rosettad). Asked on demand, never polled by the backend;
 * a refusal is thrown and becomes the past's honest `unavailable`, so a host answers fast — a record that is not up
 * refuses at once, never a read that hangs. The backend never imports a record's client: the host owns the reading,
 * the translation and its run records, the backend the join and the derivation. A host with no record source passes
 * no port, and its views are lent no past at all.
 */
export interface MonitorHistoryPort {
  /**
   * The sessions with activity in the window. `silenceMs` is the backend's cut: report silences inside a turn longer
   * than it. A host that cannot read turns answers `bounds`.
   */
  read(
    window: MonitorPastWindow,
    options: { readonly silenceMs: number; readonly signal?: AbortSignal | undefined },
  ): Promise<MonitorRecordedActivity>;
}

/** What one session spent in the window asked, its subagents too, as the record answers it. */
export interface MonitorSpendSession {
  /** Stable for the session. */
  readonly key: string;
  /**
   * The running row that holds it now. At most one session names a run: every conversation a pane has held is one
   * session here, as `MonitorHostRun.recorded` is one figure.
   */
  readonly runtimeRunId?: string | undefined;
  readonly title?: string | undefined;
  /** The agent's name in words, as its rows say it (`MonitorHostRun.provider.label`). */
  readonly provider: string;
  /** The key its project's colour is dealt by, as the host folds it (a live run's `projectKey` for the same place). */
  readonly project?: string | undefined;
  /** Absent: this desktop. */
  readonly device?: MonitorDeviceRef | undefined;
  /** Spent in the window. Absent: nothing of it has a price. */
  readonly usd?: number | undefined;
  readonly coverage: CostCoverage;
  /** Only the steps that hold spend, oldest first. */
  readonly steps: readonly MonitorSpendStep[];
}

/** Spend over a window, as the record answers it. */
export interface MonitorRecordedSpend extends MonitorSpendWindow {
  /** The record holds more sessions in the window than it answered. */
  readonly truncated?: boolean | undefined;
  readonly sessions: readonly MonitorSpendSession[];
}

/**
 * Spend over any window, from the host's record (capability `spend`). Asked on demand, never polled by the backend. A
 * refusal is thrown, and the backend passes it on: whoever asked keeps the last answer it has.
 */
export interface MonitorSpendPort {
  read(
    window: MonitorSpendWindow,
    options: { readonly signal?: AbortSignal | undefined },
  ): Promise<MonitorRecordedSpend>;
}

export interface MonitorClock {
  /** Epoch ms. */
  now(): number;
  /** Runs `task` after `delayMs`; the returned function cancels it. */
  schedule(delayMs: number, task: () => void): () => void;
}

/** Runs a task on the next tick; the returned function cancels it. */
export type MonitorScheduler = (task: () => void) => () => void;

/** A select, resolved: the row and what the host can mount for it. */
export interface MonitorSelectTarget {
  readonly id: string;
  readonly kind: AgentRowKind;
  readonly runtimeRunId?: string | undefined;
  readonly terminalSessionId?: string | undefined;
}

/** A create, resolved against the spawn menu. */
export interface MonitorCreateRequest {
  readonly at?: { readonly x: number; readonly y: number } | undefined;
  readonly device: { readonly id: string; readonly self: boolean };
  readonly profileSet?: string | undefined;
}

export interface MonitorCommandSink {
  select(target: MonitorSelectTarget): void | Promise<void>;
  create(request: MonitorCreateRequest): void | Promise<void>;
}

export type MonitorCommand =
  | { readonly type: 'select'; readonly id: string }
  | {
      readonly type: 'create';
      readonly at?: { readonly x: number; readonly y: number } | undefined;
      readonly target?: MonitorSpawnTarget | undefined;
    }
  /** Godview's keep-until-acknowledged flow (M3): a crashed row stays until its failure is acknowledged; this removes it. */
  | { readonly type: 'acknowledge'; readonly id: string };

export interface CreateMonitorBackendOptions {
  runs: MonitorRunSource;
  host: MonitorHostPort;
  identity: ProjectIdentityStore;
  sink: MonitorCommandSink;
  /** The record (capability `history`). Absent: `readPast` answers nothing, and views draw runtime state alone. */
  history?: MonitorHistoryPort | undefined;
  /** The record of spend (capability `spend`). Absent: `readSpend` answers nothing, and views draw their rows' own. */
  spend?: MonitorSpendPort | undefined;
  /**
   * Cost across a resumed conversation (M15): `accumulate` is puppeteer Godview's reading (a new epoch of the same
   * provider + native session adds up; a new conversation resets), `current` is VibeField's (the current epoch alone).
   * Default `accumulate`.
   */
  cost?: { readonly acrossEpochs?: 'accumulate' | 'current' | undefined } | undefined;
  /**
   * An agent before its first state (M17): `row` is VibeField's reading (the run is a "starting" row, `observed: false`,
   * and speaks for its terminal at once); `terminal` is puppeteer Godview's (no agent row until the runtime reports a
   * state; the run's terminal stands in, NOT deduped, and the agent row takes its id when the first state arrives).
   * Default `row`.
   */
  unobservedAgents?: 'row' | 'terminal' | undefined;
  /**
   * The unread ledger as the host kept it (Q05): when each row was last in front of the user, epoch ms, by row id, as
   * `MonitorBackend.seenAt()` answered it. A seeded row is not seen for the first time when a fold first names it: its
   * idle is weighed against the seeded time, so a turn that ended after it is marked at once. Absent: every row's first
   * sight is the fold that first names it, and the backend keeps the ledger in memory alone.
   */
  seenAt?: ReadonlyMap<string, number> | undefined;
  clock?: MonitorClock | undefined;
  scheduler?: MonitorScheduler | undefined;
  /**
   * The longest reply, wait or activity text a row carries, in code points. Default: no bound of the backend's
   * own (M21), since Core already bounds the mirror's text.
   */
  replyMaxLength?: number | undefined;
  /** Evidence older than this is stale. Default: core's policy, 30 s. */
  staleAfterMs?: number | undefined;
  /** How often recency is re-read. Default 10 s. */
  recencyIntervalMs?: number | undefined;
  /** Notifications the run table retains. Default 4. */
  notificationCapacity?: number | undefined;
  onError?: ((error: unknown) => void) | undefined;
}

export interface MonitorBackend {
  getSnapshot(): MonitorModelSnapshot;
  subscribe(onChange: (change: MonitorModelChange) => void): () => void;
  /** Routes a validated command to the sink; false when nothing it names exists. */
  command(command: MonitorCommand): boolean;
  /**
   * Which rows a screen shows in its active pane (L5). The first report opens the screen, an empty list included
   * (its pane shows none); it stays open until `forgetScreen`.
   */
  reportShown(screenId: string, ids: readonly string[]): void;
  /**
   * The screen went away (M20): its window closed or reloaded, its subscription ended. The rows it showed are shown no
   * more and earn marks from now. The ledger outlives every screen (Q05): forgetting the last one keeps every mark,
   * turns that end while none is open are marked, and the next screen to open finds them.
   */
  forgetScreen(screenId: string): void;
  /**
   * The unread ledger now (Q05): when each row the backend holds was last in front of the user, epoch ms, by row id.
   * A copy. A host that keeps marks across its own restarts reads it and seeds the next backend with it (`seenAt`); a
   * seeded row no fold has named yet is not in it.
   */
  seenAt(): ReadonlyMap<string, number>;
  /**
   * The id of the row a run is in the current snapshot: the shell's id it carried at a promotion, else its
   * `runtimeRunId`. Undefined while the run has no row (not named, removed, or the backend disposed).
   */
  idOf(runtimeRunId: string): string | undefined;
  /**
   * The record's past for a window, joined with the model as it is now (by provider and native session id, AR-D3):
   * each row's past before its current status, and this runtime's runs the model no longer holds as ended lanes.
   * Read through the history port at each ask and held nowhere; never rejects (a refusal is `unavailable`, with its
   * words). `undefined` when the backend has no history port: there is no record here to lend.
   */
  readPast(window: MonitorPastWindow, signal?: AbortSignal): Promise<MonitorPastSnapshot | undefined>;
  /**
   * What each session spent in a window, joined with the model as it is now: the row that holds it, and its project's
   * colour. Read through the spend port at each ask and held nowhere; rejects as the port does. `undefined` when the
   * backend has no spend port.
   */
  readSpend(window: MonitorSpendWindow, signal?: AbortSignal): Promise<MonitorSpendSnapshot | undefined>;
  /** Resolves once the runtime's all-runs listing has been merged. */
  readonly ready: Promise<void>;
  dispose(): void;
}
