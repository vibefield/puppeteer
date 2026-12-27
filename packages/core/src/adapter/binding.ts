/**
 * Provider-neutral low-level adapter binding. Runtime wraps exactly one of
 * these handles in its application-facing `Agent`.
 *
 * Zero I/O by design (like the rest of core): interfaces only. Concrete drivers
 * (`createClaudeSession`, `createCodexSession`, and peers) implement these.
 */

import type { ObservationLevel } from '../events/index.js';
import type {
  AgentAdapterEventSource,
  AgentContextService,
  AgentModelSwitchService,
  AgentPromptService,
  AgentTurnStopService,
  AgentVoiceService,
} from '../services/index.js';

/**
 * The low-level handle every adapter returns for one live agent process/thread.
 * It produces only normalized events plus explicit control operations. Derived
 * state, context, and monitor projections belong to the runtime's
 * per-spawn Agent instance, never to an adapter.
 *
 * Process lifecycle (spawn/terminate) belongs to the host, not this handle;
 * `dispose()` tears down observation/control only. Adapters MAY extend the
 * handle with native diagnostics, but applications consume runtime Agent.
 */
export interface AgentAdapterBinding {
  /** Provider-native correlation id shared by its live and durable observation planes. */
  readonly sessionId: string;
  /** The host's id for the terminal session (attach/write/kill routing). */
  readonly runtimeSessionId: string;
  /** Honest, current observation level — never overstated (DESIGN §19.2). */
  observationLevel(): ObservationLevel;
  /**
   * Whether the adapter has seen the durable native record of the conversation `sessionId` names, so that a
   * resume by that id can succeed. False while the id is provisional (no native id is known yet) or exact but not
   * yet written by the agent; the adapter turns it true before it publishes what it read from that record.
   * Runtime marks the run's continuation `resumable: false` while it is false. Absent = always seen.
   */
  durableRecordSeen?(): boolean;
  /**
   * Whether `sessionId` is still a placeholder this adapter minted, before the agent named its conversation. The
   * adapter turns it false before it publishes the bound session's `session:started` wherever it can. Where a choice
   * can still move after that start (a native picker that starts the highlighted conversation before one is chosen),
   * it turns false at the chosen session's first event of its own. Runtime marks the run's continuation
   * `provisional: true` while it is true, and drops the mark at the run's next event once it is false. Absent = never
   * provisional.
   */
  nativeSessionProvisional?(): boolean;
  /**
   * For a binding attached with a replay cursor: settles once the durable record's first read has replayed what it
   * holds after the cursor (true), or found no cursor to replay after (false). Rejects when no record was found or its
   * read failed. Absent: the adapter does not replay.
   */
  replayedAfter?(): Promise<boolean>;
  /** Unstamped normalized facts. Runtime is the only owner of validation and envelopes. */
  readonly events: AgentAdapterEventSource;
  /** Explicit upper-level capabilities; commands never travel inside event payloads. */
  readonly services: {
    readonly prompt: AgentPromptService;
    /**
     * The stop that ends a turn in the agent's own TUI without quitting it.
     * Absent while the adapter has no evidenced one: a host then decides what
     * its stop sends, and names that honestly.
     */
    readonly turnStop?: AgentTurnStopService | undefined;
    /**
     * Changing the running agent's model or one of its controls, through the agent's own means. Absent while the
     * adapter has no evidenced way: a host then offers no switch, never a guessed command. It may come and go while
     * the agent runs: it is read at each use, and the adapter sends the run's monitor a batch when it does.
     */
    readonly modelSwitch?: AgentModelSwitchService | undefined;
    /**
     * What the agent's context window holds, part by part, asked of the agent itself. Absent while the adapter has no
     * evidenced way to ask: the window's total stays the monitor's, and nothing here is estimated.
     */
    readonly context?: AgentContextService | undefined;
    /**
     * Spoken calls with the running agent, on its own thread. Absent while the agent cannot hold one: a host then
     * offers none. It may come and go while the agent runs: it is read at each new call. The service a call was placed
     * with stays that call's own until the call ends, whatever this names meanwhile.
     */
    readonly voice?: AgentVoiceService | undefined;
  };
  /**
   * Tear down observation/control. Process lifecycle stays with the host.
   * With `release` (stable ingress) the HOST is leaving and the process is
   * not: the binding closes what the host holds — listeners, tails — and
   * keeps everything the running process depends on (the staged launch files
   * it execs on every hook) exactly where the process reads them.
   */
  dispose(options?: AdapterDisposeOptions): Promise<void>;
}

/** How a binding is being torn down (stable ingress). */
export interface AdapterDisposeOptions {
  /** The host leaves; the process stays. Nothing the process depends on is removed. */
  readonly release?: boolean | undefined;
}
