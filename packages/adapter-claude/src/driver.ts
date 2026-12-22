import { type ClaudeExec, type ClaudeLaunchPreflight, defaultClaudeExec, preflightClaudeLaunch } from './detection.js';
/**
 * Claude session driver — the composition layer (DESIGN §11, §16).
 *
 * Runs HUB-SIDE (Electron main / future daemon), never in the pty-host: the
 * host stays Claude-agnostic. The driver owns observation and control only;
 * PROCESS lifecycle (spawn/terminate) belongs to the host behind the injected
 * ports:
 *
 *   prepare (settings + UUID join contract)
 *     → ports.spawn (the host carries the hook token in its explicit env grant)
 *     → hook bridge (loopback HTTP; the ONLY session it accepts is ours)
 *     → category normalizers → candidate event source → runtime ingress
 *     → live transcript provider (lazy: attached at the
 *       first hook payload that hands us transcript_path)
 *     → authenticated OTLP logs (settled request usage and permission
 *       decisions, when available)
 *     → prompt injector (uses ports.automate; confirmation and
 *       permission gating wired from the normalized event stream)
 *
 * Observation level (DESIGN §19.2) is reported honestly: 'terminal-only'
 * until the first hook arrives, 'native-hooks' after.
 */

import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import {
  AgentAttachRefusedError,
  type AgentAttachRecord,
  type AgentEvent,
  type AgentEventConfidence,
  type AgentAdapterBinding,
  type AgentForwarderRuntime,
  type AttachReplayCursor,
  type BoundIngress,
  type HostIngress,
  type ObservationLevel,
  type TerminalAutomationOperation,
  type TerminalAutomationResult,
  type AdapterDisposeOptions,
  type AgentBriefingWithheld,
  type AgentRunBriefing,
  pickAgentBriefing,
  SessionForkedEventSchema,
  settleAgentBriefing,
  withAgentBriefing,
  withholdUntilAccepted,
} from '@vibefield/puppeteer-core';
import type { AdapterMonitorObservationBatch } from '@vibefield/puppeteer-core/monitor-spi';
import {
  createHookBridge,
  type HookBridge,
  type HookBridgeOptions,
  type NativeStatusLineEnvelope,
} from './observation/hook-bridge.js';
import {
  ClaudeHookNormalizer,
  ClaudeRootModelGate,
  type ClaudeHookDiagnostic,
  type ClaudeHookPayload,
  type NormalizedHook,
} from './normalization/index.js';
import {
  prepareClaudeSession,
  cleanupClaudeSession,
  hasClaudeOtelExporterConflict,
  locateClaudeTranscript,
  type PrepareClaudeSessionOptions,
  type PreparedClaudeSession,
} from './launch/prepare.js';
import { claudeConfigRoot } from './launch/config-root.js';
import { supportsClaudeSessionMod } from './launch/session-mod-staging.js';
import { createClaudeSessionSelection, type ClaudeSessionSelection } from './observation/session-selection.js';
import { takeClaudeHookSpool, type ClaudeSpooledStart } from './observation/hook-spool.js';
import { createPromptInjector, type PromptInjector } from './services/prompt.js';
import { createClaudeContext } from './services/context.js';
import { claudeSkillsFolder } from './services/extensions.js';
import { createClaudeModelSwitch } from './services/model-switch.js';
import { createClaudeSessionMod } from './services/session-mod.js';
import { createClaudeTurnStop } from './services/turn-stop.js';
import type { ClaudeAccountUsageSink } from './services/account-usage.js';
import { claudeContextWindowEvent, claudeEnvironmentEvents } from './observation/status-channel.js';
import { ClaudeMonitorEvidence } from './normalization/monitor.js';
import {
  decodeClaudeOtelLogs,
  isClaudeOtelLogsVerified,
  normalizeClaudeOtelModel,
  normalizeClaudeOtelToolDecision,
  normalizeClaudeOtelUsage,
  otelString,
  supportsClaudeOtelLogs,
} from './observation/otel/index.js';
import { ClaudeTranscriptObservationProvider } from './observation/transcript/provider.js';
import { claudePermissionMode } from './normalization/mode.js';
import { CLAUDE_BRIEFING_CAPABILITIES } from './launch/briefing.js';
import { ClaudeEventSource, type ClaudeEventPublication } from './services/event-source.js';
import type {
  SemanticObservationHandle,
  SemanticObservationPollHint,
  SemanticObservationProvider,
} from './observation/semantic-provider.js';

const TOKEN_ENV_VAR = 'PUPPETEER_HOOK_TOKEN';
const MAX_OTEL_USAGE_FINGERPRINTS = 20_000;
const MAX_OTEL_ACTOR_FINGERPRINTS = 4_096;
// Refusals are said once per refused session or transcript path: one posted with every hook is said once.
const MAX_REFUSALS_TOLD = 64;

function rememberFingerprint(
  fingerprints: Map<string, string>,
  key: string,
  fingerprint: string,
  capacity: number,
): void {
  fingerprints.delete(key);
  fingerprints.set(key, fingerprint);
  while (fingerprints.size > capacity) {
    const oldest = fingerprints.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    fingerprints.delete(oldest);
  }
}

/** Whether `key` is new to `seen`, remembering it; past `capacity` the oldest is forgotten. */
function firstSighting(seen: Set<string>, key: string, capacity: number): boolean {
  if (seen.has(key)) return false;
  seen.add(key);
  if (seen.size > capacity) seen.delete(seen.values().next().value as string);
  return true;
}

function hookEventConfidence(
  hookEventName: string,
  event: AgentEvent,
  payload: ClaudeHookPayload,
): AgentEventConfidence {
  if (
    event.type === 'interaction:question-requested' ||
    (hookEventName === 'PreCompact' && event.type === 'compaction:started') ||
    (['Stop', 'StopFailure', 'SessionEnd', 'PreCompact', 'UserPromptSubmit'].includes(hookEventName) &&
      event.type === 'compaction:completed') ||
    (['tool:requested', 'tool:started', 'tool:completed', 'tool:failed', 'workspace:file-operation'].includes(
      event.type,
    ) &&
      typeof payload.tool_use_id !== 'string')
  ) {
    return 'inferred';
  }
  return 'authoritative';
}

/**
 * The window each conversation was last measured by, on each model. Claude Code settles on one anew in every process,
 * with its first answer there, so a conversation that was resumed is of this one until then.
 */
const lastWindows = new Map<string, number>();

function payloadVersion(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const body = payload as Record<string, unknown>;
  return typeof body.version === 'string'
    ? body.version
    : typeof body.claude_version === 'string'
      ? body.claude_version
      : undefined;
}

export interface ClaudeSessionPorts {
  /** Spawn the prepared command; resolves with the host's session id for writes. */
  spawn(prepared: PreparedClaudeSession): Promise<{ runtimeSessionId: string }>;
  /** Ordered semantic automation; never attaches a view or claims layout. */
  automate(runtimeSessionId: string, operation: TerminalAutomationOperation): Promise<TerminalAutomationResult>;
}

export interface CreateClaudeSessionOptions extends AgentRunBriefing {
  cwd: string;
  ports: ClaudeSessionPorts;
  title?: string | undefined;
  executable?: string | undefined;
  /** Adapter-normalized launch environment; runtime consumers do not configure this directly. */
  env?: Record<string, string> | undefined;
  /** `default` when absent; `null` names none, and no configured mode is published (a typed launch that gave none). */
  permissionMode?: string | null | undefined;
  /** Model alias or full model id passed through to Claude Code. */
  model?: string | undefined;
  /** Claude Code binary version detected before launch, when available. */
  providerVersion?: string | undefined;
  /** Open-ended effort intent passed through to Claude Code. */
  effort?: string | undefined;
  /** Whether the session starts with Claude's Ultracode; absent, as the person's own settings say. */
  ultracode?: boolean | undefined;
  /** Native settings layers loaded by Claude and considered for status-line delegation. */
  settingSources?: readonly import('./observation/status-channel.js').ClaudeSettingSource[] | undefined;
  /** Claude user configuration root when the launching environment relocates it. */
  configDir?: string | undefined;
  /** Opt into Claude FileChanged observation with its native filename matcher syntax. */
  fileChangeMatcher?: string | undefined;
  /**
   * Resume an existing session by id (native `--resume`; the session keeps its
   * transcript and id—packages/surface/vendors/claude/findings.md §6). Omit to start fresh.
   */
  resume?: string | undefined;
  /** Preserve Claude's native resume picker/continue selection after launch. */
  resumeInvocation?: string[] | undefined;
  /** Observer fallback cadence; hook envelopes are the primary poll signal. */
  transcriptPollIntervalMs?: number | undefined;
  /** Non-blocking reports for malformed known hooks retained as native evidence. */
  onDiagnostic?: ((diagnostic: ClaudeHookDiagnostic) => void) | undefined;
  /**
   * Stable ingress (core `HostIngress`): pin the hook bridge's port and token
   * and learn what was bound before the process launches, so a host that
   * outlives its own process can re-attach (`attachClaudeTuiSession`).
   */
  ingress?: HostIngress | undefined;
  /**
   * The program the host lends to run the builtin forwarder entry (core `AgentHost.forwarderRuntime`): the command
   * hooks and status lines run it, and nothing is staged. Absent = this process's script runner runs a staged copy.
   */
  forwarderRuntime?: AgentForwarderRuntime | undefined;
  /**
   * The run's staging directory (core `AgentTuiSessionOptions.stagingDir`), the runtime's: every launch file is
   * written in it (the settings, the staged forwarder, the briefing files), and the files go when the session is
   * disposed, never the directory. Absent = a private temp directory this adapter makes and removes.
   */
  stagingDir?: string | undefined;
  /** Injectable bridge factory for deterministic transport-failure tests. */
  hookBridgeFactory?: ((options: HookBridgeOptions) => HookBridge) | undefined;
  /**
   * Explicit fault injection for native canaries. After the selected accepted
   * hook, close only the observation bridge while leaving Claude and its
   * semantic transcript observer alive. Never set this for product sessions.
   */
  hookRailFaultInjection?: ClaudeHookRailFaultInjection | undefined;
  /** Injectable durable observer; defaults to live transcript updates. */
  semanticProviderFactory?: (() => SemanticObservationProvider) | undefined;
  /** Enable authenticated Claude OTLP request-completion logs. Defaults to true when no exporter conflict exists. */
  observeOtlpUsage?: boolean | undefined;
  /** Install and consume Claude's child status channel. Defaults to true for direct adapter callers. */
  observeSubagentStatus?: boolean | undefined;
  /**
   * Where this session's status-line quota goes: its host binds it to the account the session runs under
   * (`createClaudeAccountUsageService().observeStatusLine`). Absent, it goes nowhere.
   */
  accountUsage?: ClaudeAccountUsageSink | undefined;
  /**
   * The preflight a briefed launch is checked with; absent, the shared one. A host whose services run with an
   * environment of its own hands one built on an exec that runs with it (createClaudeLaunchPreflight).
   */
  preflight?: ClaudeLaunchPreflight | undefined;
  /**
   * Runs this launch's Claude Code once beside it, to have it check the session mod
   * (launch/session-mod-staging.ts). Default {@link defaultClaudeExec}.
   */
  exec?: ClaudeExec | undefined;
  /**
   * What `exec` runs with, beneath the launch's own variables: a host whose services run with an environment of its own
   * names it. Absent, this process's.
   */
  serviceEnvironment?: NodeJS.ProcessEnv | undefined;
}

export interface ClaudeHookRailFaultInjection {
  afterHookEvent: string;
  occurrence?: number | undefined;
  reason?: string | undefined;
}

/**
 * The core adapter handle (sessionId is the shared native correlation UUID)
 * plus Claude-specific transcript extras.
 */
export interface ClaudeSession extends AgentAdapterBinding {
  /** Absolute path to this session's transcript JSONL (handed to us by hooks). */
  transcriptPath(): string | undefined;
  /** Force a transcript delta parse now (tests, explicit refresh). */
  pollTranscript(): Promise<void>;
}

export interface PrepareClaudeTuiSessionOptions
  extends
    Omit<CreateClaudeSessionOptions, 'ports'>,
    Pick<
      PrepareClaudeSessionOptions,
      'carriedArgs' | 'prompt' | 'home' | 'readsNoSettingsFiles' | 'refuseHooksOff' | 'briefingRefusal'
    > {
  /** Route semantic automation to a terminal after the preparation is adopted. */
  automate(runtimeSessionId: string, operation: TerminalAutomationOperation): Promise<TerminalAutomationResult>;
}

/**
 * Bind to a Claude Code process that is ALREADY RUNNING in a host terminal —
 * the restart half of stable ingress. The process was launched against a hook
 * bridge on `ingress.port` with `ingress.token` (its settings and env carry
 * both), so a listener rebound on exactly that ingress receives the hooks,
 * status lines and telemetry it keeps posting; its durable transcript is found
 * by the session id under the config root and tailed from the start. Nothing
 * is launched; the terminal is adopted as-is.
 */
export interface AttachClaudeTuiSessionOptions extends Pick<
  CreateClaudeSessionOptions,
  | 'cwd'
  | 'env'
  | 'permissionMode'
  | 'model'
  | 'effort'
  | 'providerVersion'
  | 'configDir'
  | 'transcriptPollIntervalMs'
  | 'onDiagnostic'
  | 'hookBridgeFactory'
  | 'semanticProviderFactory'
  | 'observeOtlpUsage'
  | 'observeSubagentStatus'
  | 'accountUsage'
> {
  /** The native session id the running process announced. */
  sessionId: string;
  /** The host's id for the terminal the process is running in. */
  runtimeSessionId: string;
  /** The ingress the process was launched against — rebound as-is. */
  ingress: BoundIngress;
  /** Route semantic automation to the adopted terminal. */
  automate(runtimeSessionId: string, operation: TerminalAutomationOperation): Promise<TerminalAutomationResult>;
  /**
   * Where the host's own record of the session stops: the transcript's first read replays what follows it, and the
   * session's `replayedAfter()` says whether it found it, or refuses when there was no transcript to read.
   */
  replayAfter?: AttachReplayCursor | undefined;
  /**
   * The attach record the launch reported (version 1), as the host kept it: it names the spool of the starts no bridge
   * took while the host was away, which this attach replays. Absent (a host that keeps none, a launch made before the
   * record existed) = the attach of old, which replays no start. Another version refuses, with `native-log`.
   */
  attachRecord?: AgentAttachRecord | undefined;
}

/**
 * The attach record a Claude launch reports through `HostIngress.onAttachRecord` before it starts: version 1,
 * `state` `{"hookSpool":"<abs path>"}`, no `secret` (the spool holds no bearer). The host keeps it and never reads it.
 */
const CLAUDE_ATTACH_RECORD_VERSION = 1;

function claudeAttachRecord(hookSpool: string): AgentAttachRecord {
  return { version: CLAUDE_ATTACH_RECORD_VERSION, state: JSON.stringify({ hookSpool }) };
}

/** The spool an attach record names; a record this build cannot read refuses the attach and never guesses. */
function hookSpoolOf(record: AgentAttachRecord): string {
  if (record.version !== CLAUDE_ATTACH_RECORD_VERSION) {
    throw new AgentAttachRefusedError(
      'native-log',
      `this Claude session's attach record is version ${String(record.version)}, which this build cannot read`,
    );
  }
  let hookSpool: unknown;
  try {
    hookSpool = (JSON.parse(record.state) as { hookSpool?: unknown } | null)?.hookSpool;
  } catch {
    hookSpool = undefined;
  }
  if (typeof hookSpool !== 'string' || !isAbsolute(hookSpool)) {
    throw new AgentAttachRefusedError('native-log', "this Claude session's attach record names no spool");
  }
  return hookSpool;
}

/**
 * What an attach replays of the starts its spool kept: those after the last one under the id the host attaches by
 * (the host heard that one, or learned it since), in the order they ran.
 */
function startsToReplay(starts: readonly ClaudeSpooledStart[], sessionId: string): ClaudeSpooledStart[] {
  let after = 0;
  starts.forEach((start, index) => {
    if (start.sessionId === sessionId) after = index + 1;
  });
  return starts.slice(after);
}

/**
 * A live Claude hook bridge plus an authoritative launch recipe that has not
 * yet been bound to a host terminal. Call `adopt` before executing `launch` so
 * the runtime is subscribed before Claude can emit its first hook.
 */
export interface PreparedClaudeTuiSession {
  readonly sessionId: string;
  readonly launch: PreparedClaudeSession;
  /** What of the briefing this launch goes ahead without, under `briefingRefusal: 'withhold'`. */
  readonly briefingWithheld?: readonly AgentBriefingWithheld[] | undefined;
  adopt(runtimeSessionId: string): Promise<ClaudeSession>;
  dispose(): Promise<void>;
}

export async function prepareClaudeTuiSession(
  options: PrepareClaudeTuiSessionOptions,
): Promise<PreparedClaudeTuiSession> {
  const refusal = options.briefingRefusal;
  let settled = settleAgentBriefing(options, CLAUDE_BRIEFING_CAPABILITIES, 'Claude', refusal);
  if (options.env?.AI_PERSONA === 'claude' || options.env?.PUPPETEER_IMPOSTER_HOME)
    settled = settleAgentBriefing(settled.briefing, undefined, 'Claude imposter', refusal, settled.withheld);
  ({ settled } = await withholdUntilAccepted(settled, refusal, async (briefing) => {
    if (Object.keys(briefing).length === 0) return;
    await (options.preflight ?? preflightClaudeLaunch)({
      ...(options.executable === undefined ? {} : { executable: options.executable }),
      freshSession: options.resume === undefined && options.resumeInvocation === undefined,
      resume: options.resume !== undefined,
      mcpServers: briefing.mcpServers !== undefined,
      allowTools: (briefing.allowTools?.length ?? 0) > 0,
      instructions: briefing.instructions !== undefined,
    });
  }));
  options = withAgentBriefing(options, settled.briefing);
  if (options.resume && options.resumeInvocation) {
    throw new Error('Claude preparation accepts resume or resumeInvocation, not both');
  }
  // Session id first: the selection decides from the instant the bridge
  // starts listening, with no window where it could read a not-yet-prepared
  // session. On resume the id is the session being resumed (it keeps its own
  // id); otherwise mint a fresh one. A native picker (`--resume`,
  // `--continue`) chooses after launch, so it starts with none selected.
  const sessionId = options.resume ?? randomUUID();
  const selection = createClaudeSessionSelection({
    mode: 'launch',
    selected: options.resume ?? (options.resumeInvocation ? undefined : sessionId),
    resumeInvocation: options.resumeInvocation !== undefined,
    root: claudeConfigRoot(options),
  });
  const { otelUsageEnabled, otelUsageUnavailableReason, otelUsageVerified } = otelUsagePolicy(options);
  const bridge: HookBridge = (options.hookBridgeFactory ?? createHookBridge)({
    ...ingressPins(options.ingress),
    allowSession: (id, kind, body) => selection.verdict(id, kind, body),
  });
  await bridge.start();

  try {
    reportBound(bridge, options.ingress);
    const sessionModEndpoint = supportsClaudeSessionMod(options.providerVersion)
      ? bridge.sessionModEndpoint?.()
      : undefined;
    const prepared = await prepareClaudeSession({
      ...pickAgentBriefing(options),
      cwd: options.cwd,
      sessionId,
      resume: options.resume,
      resumeInvocation: options.resumeInvocation,
      title: options.title,
      executable: options.executable,
      env: options.env,
      permissionMode: options.permissionMode,
      model: options.model,
      effort: options.effort,
      ultracode: options.ultracode,
      settingSources: options.settingSources,
      configDir: options.configDir,
      fileChangeMatcher: options.fileChangeMatcher,
      carriedArgs: options.carriedArgs,
      prompt: options.prompt,
      home: options.home,
      readsNoSettingsFiles: options.readsNoSettingsFiles,
      refuseHooksOff: options.refuseHooksOff,
      forwarderRuntime: options.forwarderRuntime,
      settingsDir: options.stagingDir,
      // A host that keeps an attach record can hand the spool back to its attach; for any other it would hold starts
      // nobody reads.
      hookSpool: options.ingress?.onAttachRecord !== undefined,
      briefingRefusal: refusal,
      endpoint: bridge.endpoint(),
      ...(otelUsageEnabled ? { otelLogsEndpoint: bridge.otelLogsEndpoint() } : {}),
      statusLineEndpoint: bridge.statusLineEndpoint(),
      ...(options.observeSubagentStatus === false
        ? {}
        : { subagentStatusLineEndpoint: bridge.subagentStatusLineEndpoint() }),
      tokenEnvVar: TOKEN_ENV_VAR,
      token: bridge.token,
      ...(sessionModEndpoint === undefined
        ? {}
        : {
            sessionMod: {
              endpoint: sessionModEndpoint,
              run: (executable, args, env) =>
                (options.exec ?? defaultClaudeExec)(executable, args, {
                  env: { ...(options.serviceEnvironment ?? process.env), ...env },
                }),
            },
          }),
    });

    try {
      // Before the process can run a hook: the host keeps the record beside the session for its next attach.
      if (prepared.hookSpool !== undefined) options.ingress?.onAttachRecord?.(claudeAttachRecord(prepared.hookSpool));
      const observation = createClaudeObservation(
        options,
        bridge,
        { sessionId: prepared.sessionId, cleanup: () => cleanupClaudeSession(prepared) },
        selection,
        otelUsageEnabled,
        otelUsageUnavailableReason,
        otelUsageVerified,
      );
      const briefingWithheld = [...settled.withheld, ...(prepared.briefingWithheld ?? [])];
      return {
        sessionId: prepared.sessionId,
        launch: prepared,
        ...(briefingWithheld.length > 0 ? { briefingWithheld } : {}),
        adopt: observation.adopt,
        dispose: observation.dispose,
      };
    } catch (error) {
      await cleanupClaudeSession(prepared);
      throw error;
    }
  } catch (err) {
    await bridge.dispose();
    throw err;
  }
}

/** What the OTLP usage rail may do for this session, from the caller's option and the launch environment. */
function otelUsagePolicy(options: Pick<CreateClaudeSessionOptions, 'observeOtlpUsage' | 'providerVersion'>): {
  otelUsageEnabled: boolean;
  otelUsageUnavailableReason: string | undefined;
  otelUsageVerified: boolean;
} {
  const otelUsageUnavailableReason =
    options.observeOtlpUsage === false
      ? 'Authenticated OTLP request logs were disabled by the session option.'
      : !supportsClaudeOtelLogs(options.providerVersion)
        ? `Claude ${options.providerVersion} predates the locally verified OTLP log contract.`
        : hasClaudeOtelExporterConflict()
          ? 'Authenticated OTLP setup was disabled because the launching environment already owns exporter settings.'
          : undefined;
  return {
    otelUsageEnabled: otelUsageUnavailableReason === undefined,
    otelUsageUnavailableReason,
    otelUsageVerified: isClaudeOtelLogsVerified(options.providerVersion),
  };
}

/** The bridge options a host's ingress pins: only the keys it set (a fake bridge sees no `undefined`). */
function ingressPins(ingress: HostIngress | undefined): Pick<HookBridgeOptions, 'port' | 'token'> {
  return {
    ...(ingress?.port !== undefined && ingress.port !== 0 ? { port: ingress.port } : {}),
    ...(ingress?.token !== undefined ? { token: ingress.token } : {}),
  };
}

/** Tell the host what the bridge bound — port from the endpoint URL, the bearer as minted or pinned. */
function reportBound(bridge: HookBridge, ingress: HostIngress | undefined): void {
  if (!ingress?.onBound) return;
  let port: number;
  try {
    port = Number(new URL(bridge.endpoint()).port);
  } catch {
    return;
  }
  if (!Number.isInteger(port) || port <= 0) return;
  ingress.onBound({ port, token: bridge.token });
}

/** The identity an observation is bound to: the native session, and what to clean when it ends. */
interface ClaudeBoundIdentity {
  sessionId: string;
  cleanup(): Promise<void>;
}

/** A live bridge with its observation rails, adoptable by exactly one terminal. */
interface ClaudeObservation {
  adopt(runtimeSessionId: string): Promise<ClaudeSession>;
  dispose(): Promise<void>;
  /** Arm the durable transcript rail now rather than at the first hook (a re-attach knows the path already). */
  observeTranscript(path: string): void;
  /** A re-attach that found no transcript: an attach given a cursor says it read none. */
  noTranscript(): void;
}

/** The starts an attach replays (hook-spool.ts), and the config root their transcripts are under. */
interface ClaudeSpooledReplay {
  starts: readonly ClaudeSpooledStart[];
  root: string;
}

function createClaudeObservation(
  options: PrepareClaudeTuiSessionOptions & {
    attached?: boolean | undefined;
    replayAfter?: AttachReplayCursor | undefined;
    spooled?: ClaudeSpooledReplay | undefined;
  },
  bridge: HookBridge,
  bound: ClaudeBoundIdentity,
  selection: ClaudeSessionSelection,
  otelUsageEnabled = false,
  otelUsageUnavailableReason?: string,
  otelUsageVerified = false,
): ClaudeObservation {
  // A picker that has chosen nothing yet still publishes under the launch's provisional id.
  const nativeSessionId = (): string => selection.selected() ?? bound.sessionId;
  const normalizer = new ClaudeHookNormalizer();
  const events = new ClaudeEventSource({ sessionId: nativeSessionId, providerVersion: options.providerVersion });
  let observation: ObservationLevel = 'terminal-only';
  let transcriptPath: string | undefined;
  const semanticProvider = options.semanticProviderFactory?.() ?? new ClaudeTranscriptObservationProvider();
  const semanticCapabilities = Promise.resolve().then(() => semanticProvider.capabilities());
  const monitorEvidence = new ClaudeMonitorEvidence({
    nativeSessionId,
    otelUsageEnabled,
    otelUsageUnavailableReason,
    otelUsageVerified,
  });
  let semanticHandle: SemanticObservationHandle | undefined;
  let semanticAttachment: Promise<SemanticObservationHandle | undefined> | undefined;
  let semanticGeneration = 0;
  let adoptedRuntimeSessionId: string | undefined;
  let adoptedSession: ClaudeSession | undefined;
  let disposed = false;
  // A transcript known before anyone listens (a re-attach) is armed at the
  // first subscription, like configured intent and capabilities: the event
  // source buffers early candidates, so nothing is lost by waiting — the wait
  // ORDERS the baseline read after the intent and capability batches.
  let pendingTranscript: string | undefined;
  let subscribed = false;
  // An attached process was running before this observer: the first transcript it tails is read for what is still
  // open (the turn, its tools, a question), once. A later one (a `/clear` heard live, a picker rebind) starts idle.
  let bootstrapOpenWork = options.attached === true;
  // An attach given a cursor is answered once, by that first transcript's first read: whether it found the cursor,
  // or a refusal when there was no transcript to read or its read failed.
  let answerReplay: { found(replayed: boolean): void; unread(reason: Error): void } | undefined;
  const replayAnswer =
    options.attached === true && options.replayAfter !== undefined
      ? new Promise<boolean>((resolve, reject) => {
          answerReplay = { found: resolve, unread: reject };
        })
      : undefined;
  // a host that never asks still holds the promise; its refusal is never left unhandled
  replayAnswer?.catch(() => undefined);
  let capabilitiesBatch = monitorEvidence.capabilitiesBatch(new Date().toISOString());
  let semanticCapabilitiesPublished = false;
  let hookRailAvailable = true;
  let hookRailUnavailableReason = 'Claude hook bridge unavailable';
  let matchingFaultHooks = 0;
  let hookRailFaultInjected = false;
  const pendingPermissionIds = new Set<string>();
  const pendingQuestionIds = new Set<string>();
  let configuredIntentPublished = false;
  let observedStatusEnvironmentKey: string | undefined;
  let observedStatusContextKey: string | undefined;
  let statusLine!: NativeStatusLineEnvelope;
  /** The conversation of the last status line, and its model. */
  let measured = '';
  /** What that was when the mod was last asked for its window. */
  let askedOn = '';
  const rootModel = new ClaudeRootModelGate();
  const observedOtelUsage = new Map<string, string>();
  const observedOtelModels = new Map<string, string>();

  // For every session, launched or attached: what goes through the mod does so only while one is heard.
  const sessionMod = createClaudeSessionMod({ onChange: announceModelSwitch });

  const injector: PromptInjector = createPromptInjector({
    mod: sessionMod,
    automate: (operation) => {
      if (!adoptedRuntimeSessionId) {
        return Promise.resolve({ accepted: false, reason: 'prepared Claude session is not adopted' });
      }
      return options.automate(adoptedRuntimeSessionId, operation);
    },
  });

  function emitMonitorBatch(batch: AdapterMonitorObservationBatch): void {
    apply(
      { type: 'monitor:batch', batch },
      {
        source: 'native-protocol',
        timestamp: batch.observedAt,
        confidence: 'authoritative',
      },
    );
  }

  emitMonitorBatch(capabilitiesBatch);

  async function publishCapabilities(): Promise<void> {
    if (semanticCapabilitiesPublished || disposed) return;
    semanticCapabilitiesPublished = true;
    const semantic = await semanticCapabilities.catch(() => []);
    if (disposed) return;
    const batch = monitorEvidence.capabilitiesBatch(new Date().toISOString());
    const byFamily = new Map(batch.capabilities?.map((capability) => [capability.family, capability]) ?? []);
    for (const capability of semantic) {
      const current = byFamily.get(capability.family);
      if (!current || (current.support === 'unsupported' && capability.support !== 'unsupported')) {
        byFamily.set(capability.family, capability);
      }
    }
    const merged = { ...batch, capabilities: [...byFamily.values()] };
    capabilitiesBatch = hookRailAvailable
      ? merged
      : monitorEvidence.hookRailUnavailableBatch(
          new Date().toISOString(),
          hookRailUnavailableReason,
          merged.capabilities,
        );
    emitMonitorBatch(capabilitiesBatch);
  }

  /**
   * The model switch comes and goes with the mod, and says whether Ultracode is on. A host reads the offer again when
   * the run's monitor moves: so what this session can say of itself is said again, unchanged.
   */
  function announceModelSwitch(): void {
    if (disposed || !hookRailAvailable) return;
    const { capabilities } = capabilitiesBatch;
    capabilitiesBatch = { ...monitorEvidence.capabilitiesBatch(new Date().toISOString()), capabilities };
    emitMonitorBatch(capabilitiesBatch);
  }

  const modelSwitch = createClaudeModelSwitch({
    mod: sessionMod,
    blocked: () =>
      injector.isActive()
        ? 'a prompt injection is active'
        : pendingPermissionIds.size > 0
          ? 'native permission dialog pending'
          : pendingQuestionIds.size > 0
            ? 'native question dialog pending'
            : undefined,
  });
  /** The window this conversation is measured by. Each time it is asked for it is kept for a process that resumes it. */
  const measuredBy = (): number | undefined => {
    const window = sessionMod.window();
    if (measured && window) lastWindows.set(measured, window);
    return window ?? lastWindows.get(measured);
  };
  const context = createClaudeContext(sessionMod, measuredBy, () =>
    claudeSkillsFolder(claudeConfigRoot(options), options.cwd),
  );
  bridge.serveSessionMod?.((poll, closed) => sessionMod.answer(poll, closed));

  function leaveSessionMod(): void {
    // The mod may have said it since the last status line.
    measuredBy();
    sessionMod.dispose();
    modelSwitch.dispose();
  }

  function apply(event: AgentEvent, meta: ClaudeEventPublication): void {
    // Settled request usage belongs exclusively to authenticated API telemetry.
    if (event.type === 'usage:tokens-used' && meta.source !== 'native-telemetry') return;
    // Injector wiring rides the normalized stream, not raw payloads.
    switch (event.type) {
      case 'turn:started':
        injector.handleTurnStarted(event.turnId, event.prompt);
        break;
      case 'interaction:permission-requested':
        pendingPermissionIds.add(event.requestId);
        injector.setPermissionPending(pendingPermissionIds.size > 0);
        break;
      case 'interaction:permission-resolved':
        pendingPermissionIds.delete(event.requestId);
        injector.setPermissionPending(pendingPermissionIds.size > 0);
        break;
      case 'interaction:question-requested':
        pendingQuestionIds.add(event.requestId);
        injector.setQuestionPending(pendingQuestionIds.size > 0);
        break;
      case 'interaction:question-resolved':
        pendingQuestionIds.delete(event.requestId);
        injector.setQuestionPending(pendingQuestionIds.size > 0);
        break;
      case 'session:started':
        if (!event.rebind) break;
        pendingPermissionIds.clear();
        pendingQuestionIds.clear();
        injector.setPermissionPending(false);
        injector.setQuestionPending(false);
        break;
      // A native boundary is authoritative even if an older Claude release
      // omitted a resolution signal for one request.
      case 'turn:completed':
      case 'turn:failed':
      case 'session:exited':
        pendingPermissionIds.clear();
        pendingQuestionIds.clear();
        injector.setPermissionPending(false);
        injector.setQuestionPending(false);
        break;
    }

    events.publish(event, meta);
  }

  /**
   * What a normalized result settled for actors other than its own (a subagent's request a session's end closes,
   * say) publishes first, each closure under the actor that asked, with the publication its own events take.
   */
  function applySettled(
    settled: NormalizedHook['settled'],
    publication: (event: AgentEvent) => ClaudeEventPublication,
  ): void {
    for (const closures of settled ?? []) {
      for (const event of closures.events) {
        apply(event, {
          ...publication(event),
          promptId: closures.promptId,
          agentId: closures.agentId,
          agentType: closures.agentType,
        });
      }
    }
  }

  function publishConfiguredIntent(): void {
    if (configuredIntentPublished) return;
    configuredIntentPublished = true;
    const publication = {
      source: 'runtime' as const,
      timestamp: new Date().toISOString(),
      providerVersion: options.providerVersion,
    };
    if (options.model) {
      apply(
        { type: 'model:updated', intent: 'configured', model: { id: options.model, provider: 'anthropic' } },
        publication,
      );
    }
    if (options.effort) {
      apply({ type: 'effort:updated', intent: 'configured', effort: options.effort }, publication);
    }
    // A launch that named no mode configured none: the first hook says which one Claude chose.
    if (options.permissionMode !== null) {
      apply(
        {
          type: 'mode:updated',
          intent: 'configured',
          modeKind: 'provider-permission',
          mode: claudePermissionMode(options.permissionMode ?? 'default'),
        },
        publication,
      );
    }
  }

  const reportHookRailUnavailable = (reason: string): void => {
    if (disposed || !hookRailAvailable) return;
    const observedAt = new Date().toISOString();
    hookRailAvailable = false;
    hookRailUnavailableReason = reason;
    leaveSessionMod();
    observation = semanticHandle ? 'native-log' : 'terminal-only';
    capabilitiesBatch = monitorEvidence.hookRailUnavailableBatch(observedAt, reason, capabilitiesBatch.capabilities);
    emitMonitorBatch(capabilitiesBatch);
    apply(
      { type: 'adapter:native-event', adapter: 'claude-code', nativeType: 'hook-bridge.unavailable' },
      {
        source: 'runtime',
        timestamp: observedAt,
        providerVersion: options.providerVersion,
        native: { reason },
      },
    );
  };

  bridge.onUnavailable(reportHookRailUnavailable);

  // A hook the selection refused is said, once per session: a stranger posting to this bridge is seen, never followed
  // (session-selection.ts). So is a transcript path it would not follow.
  const refusedSessions = new Set<string>();
  const refusedTranscripts = new Set<string>();
  // The start of a fork the pane did not move to (the `/fork` background copy; a `/branch` moves it) is said apart,
  // once per fork and by a set of its own, as `session:forked`: the fork's own id in the payload, the envelope still
  // naming the session this run observes, and the run is never moved to it. Any holder of the run's bearer
  // can post such a start under any id, as it can post the `clear` start that does move the observer: saying the id
  // gives it nothing it did not have. What a fork posts after its start is its own and says nothing more. A fork the
  // spool kept and the bridge then heard as well is said once.
  const forkedSessions = new Set<string>();
  /** Say a fork's start, once per fork; false when `sessionId` is no id the event can carry. */
  function tellFork(sessionId: string, timestamp: string, replay: boolean): boolean {
    const forked = SessionForkedEventSchema.safeParse({
      type: 'session:forked',
      nativeSessionId: sessionId,
      startSource: 'fork',
    });
    if (!forked.success) return false;
    if (!firstSighting(forkedSessions, sessionId, MAX_REFUSALS_TOLD)) return true;
    apply(forked.data, {
      source: 'native-hook',
      timestamp,
      providerVersion: options.providerVersion,
      confidence: 'authoritative',
      ...(replay ? { replay: true } : {}),
    });
    return true;
  }
  selection.onRefused((refusal) => {
    if (disposed) return;
    if (
      refusal.hookEventName === 'SessionStart' &&
      refusal.source === 'fork' &&
      tellFork(refusal.sessionId, new Date().toISOString(), false)
    ) {
      return;
    }
    if (forkedSessions.has(refusal.sessionId)) return;
    if (!firstSighting(refusedSessions, refusal.sessionId, MAX_REFUSALS_TOLD)) return;
    apply(
      { type: 'adapter:native-event', adapter: 'claude-code', nativeType: 'hook-bridge.session-refused' },
      {
        source: 'runtime',
        timestamp: new Date().toISOString(),
        providerVersion: options.providerVersion,
        native: {
          hookEventName: refusal.hookEventName ?? 'unknown',
          ...(refusal.source === undefined ? {} : { source: refusal.source }),
        },
      },
    );
  });
  selection.onUnheardRotation(observeTranscript);

  bridge.onOtelLogs((otelEnvelope) => {
    if (!otelUsageEnabled || disposed) return;
    for (const record of decodeClaudeOtelLogs(otelEnvelope.body, otelEnvelope.receivedAt)) {
      if (otelString(record, 'session.id') !== nativeSessionId()) continue;
      if (observation === 'terminal-only') observation = 'native-log';

      // The person's answer to a permission prompt arrives here; no hook fires at it. A decision
      // that closes no pending request (a rule's, or one its tool's hooks already settled) stays native.
      const decision = normalizeClaudeOtelToolDecision(record);
      const decided = decision ? normalizer.resolvePermissionDecision(decision.toolUseId, decision.outcome) : undefined;
      if (decision && decided) {
        applySettled(decided.settled, () => ({
          source: 'native-telemetry',
          timestamp: decision.timestamp,
          providerVersion: record.providerVersion ?? options.providerVersion,
          confidence: 'authoritative',
          native: record,
        }));
        for (const event of decided.events) {
          apply(event, {
            source: 'native-telemetry',
            timestamp: decision.timestamp,
            promptId: decided.promptId,
            agentId: decided.agentId,
            agentType: decided.agentType,
            providerVersion: record.providerVersion ?? options.providerVersion,
            confidence: 'authoritative',
            native: record,
          });
        }
        continue;
      }

      const usage = normalizeClaudeOtelUsage(record);
      const model = normalizeClaudeOtelModel(record);
      if (!usage && !model) {
        apply(
          {
            type: 'adapter:native-event',
            adapter: 'claude-code',
            nativeType: `otel:${otelString(record, 'event.name') ?? record.body ?? 'log'}`,
          },
          {
            source: 'native-telemetry',
            timestamp: record.timestamp,
            promptId: otelString(record, 'prompt.id'),
            providerVersion: record.providerVersion ?? options.providerVersion,
            confidence: 'authoritative',
            native: record,
          },
        );
        continue;
      }

      if (usage) {
        const key = usage.event.usageId;
        const fingerprint = JSON.stringify([
          usage.event,
          usage.agentId ?? null,
          usage.agentType ?? null,
          usage.actorKey ?? null,
          usage.actorRole ?? null,
        ]);
        const previous = observedOtelUsage.get(key);
        rememberFingerprint(observedOtelUsage, key, fingerprint, MAX_OTEL_USAGE_FINGERPRINTS);
        if (previous !== fingerprint) {
          apply(usage.event, {
            source: 'native-telemetry',
            timestamp: usage.timestamp,
            promptId: usage.promptId,
            agentId: usage.agentId,
            agentType: usage.agentType,
            actorKey: usage.actorKey,
            actorRole: usage.actorRole,
            providerVersion: usage.providerVersion ?? options.providerVersion,
            confidence: 'authoritative',
            native: usage.nativeEvent,
          });
        }
      }

      if (model) {
        const key = model.agentId ?? model.actorKey ?? 'root';
        const fingerprint = JSON.stringify(model.event);
        if (observedOtelModels.get(key) !== fingerprint) {
          rememberFingerprint(observedOtelModels, key, fingerprint, MAX_OTEL_ACTOR_FINGERPRINTS);
          apply(model.event, {
            source: 'native-telemetry',
            timestamp: model.timestamp,
            promptId: otelString(record, 'prompt.id'),
            agentId: model.agentId,
            agentType: model.agentType,
            actorKey: model.actorKey,
            actorRole: model.actorRole,
            providerVersion: record.providerVersion ?? options.providerVersion,
            confidence: 'authoritative',
            native: record,
          });
        }
      }
    }
  });

  function ensureSemanticProvider(path: string): void {
    if (semanticAttachment && transcriptPath === path) return;
    semanticGeneration += 1;
    const generation = semanticGeneration;
    const priorAttachment = semanticAttachment;
    const attached = bootstrapOpenWork;
    bootstrapOpenWork = false;
    transcriptPath = path;
    // The cursor goes to the attach that answers it, and to no later one. A pane the spool moved is read whole instead:
    // the cursor names a turn of the conversation it left.
    const answer = attached ? answerReplay : undefined;
    if (answer !== undefined) answerReplay = undefined;
    const replayRequest =
      answer === undefined || options.replayAfter === undefined
        ? {}
        : cursorLeftBehind
          ? { replayWhole: true as const }
          : { replayAfter: options.replayAfter };
    const nextAttachment = (async (): Promise<SemanticObservationHandle | undefined> => {
      const prior = await priorAttachment?.catch(() => undefined);
      await prior?.dispose();
      await semanticCapabilities;
      if (disposed || generation !== semanticGeneration) return undefined;
      const handle = await semanticProvider.attach({
        nativeSessionId: nativeSessionId(),
        transcriptPath: path,
        pollIntervalMs: options.transcriptPollIntervalMs,
        ...(attached ? { attached: true } : {}),
        ...replayRequest,
      });
      if (disposed || generation !== semanticGeneration) {
        await handle.dispose();
        return undefined;
      }
      semanticHandle = handle;
      // A tailed transcript is native-log observation. Hooks upgrade it; they
      // never come first for a re-attached session, which announces nothing.
      if (observation === 'terminal-only') observation = 'native-log';
      handle.onEvent((semantic) => {
        if (disposed || generation !== semanticGeneration) return;
        // An interruption's marker is evidence for the hook rail, never published as it came: the rail ends its running
        // turn on it, and closes what that turn left open, only when the marker names that turn.
        if (semantic.event.type === 'turn:completed' && semantic.event.outcome === 'interrupted' && !semantic.replay) {
          if (semantic.event.turnId === undefined || semantic.agentId !== undefined) return;
          const interrupted = normalizer.interruptTurn(semantic.event.turnId);
          const publication = (): ClaudeEventPublication => ({
            source: 'native-transcript',
            timestamp: semantic.timestamp,
            providerVersion: options.providerVersion,
            confidence: 'derived',
            native: semantic.nativeEvent,
          });
          applySettled(interrupted.settled, publication);
          for (const event of interrupted.events) apply(event, { ...publication(), promptId: interrupted.promptId });
          return;
        }
        // a tool the attach found open was announced by no hook: the hook rail adopts it, so its PostToolUse (and
        // the answer to its question) closes what the bootstrap opened
        if (semantic.openAtAttach && semantic.event.type === 'tool:requested') {
          const adopted = normalizer.adoptOpenTool({
            toolCallId: semantic.event.toolCallId,
            toolName: semantic.event.tool,
            input: semantic.event.input,
            promptId: semantic.promptId,
          });
          const publication = (): ClaudeEventPublication => ({
            source: 'runtime',
            timestamp: semantic.timestamp,
            providerVersion: options.providerVersion,
          });
          applySettled(adopted.settled, publication);
          for (const event of adopted.events) apply(event, publication());
        }
        apply(semantic.event, {
          source: 'native-transcript',
          timestamp: semantic.timestamp,
          promptId: semantic.promptId,
          turnId: semantic.turnId,
          agentId: semantic.agentId,
          agentType: semantic.agentType,
          native: semantic.nativeEvent,
          replay: semantic.replay,
        });
      });
      handle.onBatch((batch) => {
        if (disposed || generation !== semanticGeneration) return;
        emitMonitorBatch(batch);
      });
      handle.onError((error) => {
        if (disposed || generation !== semanticGeneration) return;
        apply(
          { type: 'adapter:native-event', adapter: 'claude-code', nativeType: 'semantic-observer.error' },
          {
            source: 'runtime',
            timestamp: new Date().toISOString(),
            native: {
              name: error.name,
              code:
                typeof (error as Error & { code?: unknown }).code === 'string'
                  ? (error as Error & { code: string }).code
                  : 'unknown',
            },
          },
        );
        // The semantic rail publishes its own degraded batch; hooks and the TUI continue.
      });
      try {
        await handle.poll();
      } catch (error) {
        if (semanticHandle === handle) semanticHandle = undefined;
        await handle.dispose();
        throw error;
      }
      return handle;
    })().catch((error: unknown) => {
      if (!disposed && generation === semanticGeneration) {
        if (semanticAttachment === nextAttachment) semanticAttachment = undefined;
        apply(
          { type: 'adapter:native-event', adapter: 'claude-code', nativeType: 'semantic-observer.unavailable' },
          {
            source: 'runtime',
            timestamp: new Date().toISOString(),
            native: { error: error instanceof Error ? error.message : String(error) },
          },
        );
      }
      return undefined;
    });
    semanticAttachment = nextAttachment;
    if (answer !== undefined) {
      // The attachment resolves after its first read, which settles the replay before it does; no handle is a read
      // that failed or was overtaken.
      void nextAttachment.then(async (handle) => {
        if (handle?.replayedAfter === undefined) answer.unread(new Error('the transcript was not read'));
        else answer.found(await handle.replayedAfter);
      });
    }
  }

  /** An attach that found no transcript to read says so at once. */
  function noTranscript(): void {
    answerReplay?.unread(new Error('no transcript was found for the session'));
    answerReplay = undefined;
  }

  function observeTranscript(path: string): void {
    if (disposed) return;
    if (subscribed) ensureSemanticProvider(path);
    else pendingTranscript = path;
  }

  /**
   * The starts the spool kept while no host listened, said at the first subscription, after the runtime has checked
   * the attach under the id its host kept, and before the transcript is read: a `/clear` or `/resume` moves the
   * observer as it would have live (`session:started` with `rebind`, marked `replay`, at the time it ran, with the
   * monitor's context started over), a `fork` is said as `session:forked` (the selection knew it from the moment the
   * spool was taken). A `startup` or `compact` start names the session it was under, and moves nothing. The
   * transcript read is then the last move's, and none when it cannot be found: the record's own would be read under the
   * new id.
   */
  let spooled = options.spooled;
  // The pane the spool moved is in another conversation than the one the host's replay cursor names a turn of: that
  // conversation is read whole, as replay, and the cursor is answered as not found in it.
  let cursorLeftBehind = false;
  function replaySpooled(): void {
    const replay = spooled;
    spooled = undefined;
    if (replay === undefined || disposed) return;
    let moved: ClaudeSpooledStart | undefined;
    for (const start of replay.starts) {
      if (start.source === 'fork') {
        tellFork(start.sessionId, start.at, true);
        continue;
      }
      if (start.source !== 'clear' && start.source !== 'resume') continue;
      selection.restore(start.sessionId);
      moved = start;
      const body: ClaudeHookPayload = {
        hook_event_name: 'SessionStart',
        session_id: start.sessionId,
        source: start.source,
        ...(start.transcriptPath === undefined ? {} : { transcript_path: start.transcriptPath }),
      };
      const normalized = normalizer.normalize(body, { rebind: true });
      monitorEvidence.observeNativeSession(start.sessionId);
      const publication = (): ClaudeEventPublication => ({
        source: 'native-hook',
        timestamp: start.at,
        providerVersion: options.providerVersion,
        confidence: 'authoritative',
        native: body,
        replay: true,
      });
      // As the live rotation publishes it: what it settled for other actors first, and the monitor's context family
      // emptied with the invalidation, so the conversation left behind keeps no context figures.
      applySettled(normalized.settled, publication);
      for (const event of normalized.events) {
        if (event.type === 'context-window:invalidated') {
          emitMonitorBatch(monitorEvidence.rootContextInvalidationBatch(start.at, `hook-spool:${start.sessionId}`));
        }
        apply(event, publication());
      }
    }
    if (moved === undefined) return;
    cursorLeftBehind = true;
    const transcript =
      (moved.transcriptPath === undefined ? undefined : selection.transcriptFor(moved.transcriptPath)) ??
      locateClaudeTranscript(moved.sessionId, replay.root);
    pendingTranscript = transcript;
    if (transcript === undefined) noTranscript();
  }

  function pollSemantic(hint?: SemanticObservationPollHint): void {
    void semanticAttachment
      ?.then((handle) => handle?.poll(hint))
      .catch(() => {
        // The provider reports its own degraded readiness; hooks continue.
      });
  }

  bridge.onEvent((hookEnvelope) => {
    observation = 'native-hooks';
    const body = hookEnvelope.body as ClaudeHookPayload;
    // The selection's rotation, never the hook's own source, starts the session over.
    const normalized = normalizer.normalize(body, { rebind: hookEnvelope.rotated === true });
    for (const diagnostic of normalized.diagnostics) {
      try {
        options.onDiagnostic?.(diagnostic);
      } catch {
        // Diagnostic consumers must not affect Claude or the normalized stream.
      }
    }
    const hookEventName = typeof body.hook_event_name === 'string' ? body.hook_event_name : 'unknown';
    // The bridge admits only the selected session's hooks, but any holder of the run's bearer can post one, so the
    // rail follows a path only when it is that session's own transcript under the config root — on a native resume,
    // the path its SessionStart announces. Another path is refused, said once per path, and never published.
    if (normalized.transcriptPath) {
      const transcript = selection.transcriptFor(normalized.transcriptPath);
      if (transcript !== undefined) {
        ensureSemanticProvider(transcript);
      } else if (firstSighting(refusedTranscripts, normalized.transcriptPath, MAX_REFUSALS_TOLD)) {
        apply(
          { type: 'adapter:native-event', adapter: 'claude-code', nativeType: 'transcript-path.refused' },
          {
            source: 'runtime',
            timestamp: hookEnvelope.receivedAt,
            providerVersion: normalized.providerVersion,
            native: { hookEventName },
          },
        );
      }
    }
    if (normalized.sessionId) monitorEvidence.observeNativeSession(normalized.sessionId);
    if (normalized.agentId) {
      if (hookEventName === 'SubagentStart') {
        monitorEvidence.observeNativeAgentStarted(normalized.agentId, normalized.agentType);
      } else if (hookEventName === 'SubagentStop') {
        monitorEvidence.observeNativeAgentStopped(normalized.agentId, normalized.agentType);
      } else {
        monitorEvidence.observeNativeAgent(normalized.agentId, normalized.agentType);
      }
    }
    applySettled(normalized.settled, (event) => ({
      source: 'native-hook',
      timestamp: hookEnvelope.receivedAt,
      providerVersion: normalized.providerVersion,
      confidence: hookEventConfidence(hookEventName, event, body),
      native: body,
    }));
    for (const event of normalized.events) {
      if (
        event.type === 'model:updated' &&
        event.model &&
        !normalized.agentId &&
        !rootModel.admitHook(event.model, body)
      ) {
        continue;
      }
      if (event.type === 'context-window:invalidated') {
        emitMonitorBatch(monitorEvidence.rootContextInvalidationBatch(hookEnvelope.receivedAt, hookEnvelope.requestId));
      }
      apply(event, {
        source: 'native-hook',
        timestamp: hookEnvelope.receivedAt,
        promptId: normalized.promptId,
        turnId: normalized.turnId,
        agentId: normalized.agentId,
        agentType: normalized.agentType,
        providerVersion: normalized.providerVersion,
        confidence: hookEventConfidence(hookEventName, event, body),
        native: body,
      });
    }
    // The bridge reduced a body larger than it keeps whole rather than lose it
    // (bounded-json.ts): the events above read null where it elided, and this
    // says so, carrying none of the body.
    if (hookEnvelope.reduced) {
      apply(
        { type: 'adapter:native-event', adapter: 'claude-code', nativeType: 'hook-bridge.body-reduced' },
        {
          source: 'runtime',
          timestamp: hookEnvelope.receivedAt,
          providerVersion: normalized.providerVersion,
          native: {
            hookEventName,
            receivedBytes: hookEnvelope.reduced.receivedBytes,
            elided: hookEnvelope.reduced.elided,
          },
        },
      );
    }
    // Hooks fire near transcript appends — poke the semantic source instead
    // of waiting out its fallback interval.
    pollSemantic({
      hookEventName,
      nativeSessionId: normalized.sessionId,
      promptId: normalized.promptId,
      agentId: normalized.agentId,
      agentType: normalized.agentType,
    });

    const fault = options.hookRailFaultInjection;
    if (!fault || hookRailFaultInjected || hookEventName !== fault.afterHookEvent) return;
    matchingFaultHooks += 1;
    if (matchingFaultHooks < (fault.occurrence ?? 1)) return;
    hookRailFaultInjected = true;
    const reason = fault.reason ?? `Claude hook bridge canary fault after ${hookEventName}`;
    // The current hook has already been acknowledged by HookBridge. Close
    // the real listener on the next microtask, then publish rail degradation
    // directly because intentional disposal correctly suppresses the
    // bridge's unexpected-close callback.
    queueMicrotask(() => {
      void bridge.dispose().then(
        () => reportHookRailUnavailable(reason),
        () => reportHookRailUnavailable(reason),
      );
    });
  });

  /** What the last status line says of the context, by the window it is measured by now. */
  function tellContext(): void {
    const { body, receivedAt, requestId } = statusLine;
    const window = measuredBy();
    const monitorBatch = monitorEvidence.rootStatusBatch(body, receivedAt, requestId, window);
    if (monitorBatch) emitMonitorBatch(monitorBatch);

    const contextEvent = claudeContextWindowEvent(body, window);
    if (!contextEvent) return;
    if (contextEvent.type === 'context-window:invalidated') {
      if (!observedStatusContextKey) return;
      observedStatusContextKey = undefined;
    } else {
      const contextKey = JSON.stringify(contextEvent);
      if (contextKey === observedStatusContextKey) return;
      observedStatusContextKey = contextKey;
    }
    apply(contextEvent, {
      source: 'native-statusline',
      timestamp: receivedAt,
      providerVersion: payloadVersion(body),
      native: body,
    });
  }

  bridge.onStatusLine((statusEnvelope) => {
    options.accountUsage?.observeStatusLine(statusEnvelope.body, statusEnvelope.receivedAt);

    const environmentEvents = claudeEnvironmentEvents(statusEnvelope.body);
    if (environmentEvents.length > 0) {
      // The model card is news against the root model either rail last published (the hooks can
      // move it between refreshes); the rest of the snapshot against the status line's own reading.
      const environmentKey = JSON.stringify(environmentEvents.filter((event) => event.type !== 'model:updated'));
      const environmentChanged = environmentKey !== observedStatusEnvironmentKey;
      observedStatusEnvironmentKey = environmentKey;
      for (const event of environmentEvents) {
        if (event.type === 'effort:updated') modelSwitch.effortShown(event.effort);
        const news =
          event.type === 'model:updated'
            ? event.model !== null && rootModel.admitStatusLine(event.model)
            : environmentChanged;
        if (!news) continue;
        apply(event, {
          source: 'native-statusline',
          timestamp: statusEnvelope.receivedAt,
          providerVersion: payloadVersion(statusEnvelope.body),
          native: statusEnvelope.body,
        });
      }
    }

    statusLine = statusEnvelope;
    const body = statusLine.body as { session_id?: string; model?: { id?: string }; prompt_cache?: object };
    measured = `${body.session_id} ${body.model?.id}`;
    tellContext();
    if (!body.prompt_cache || measured === askedOn) return;
    // Claude Code may measure by another window from its first answer on, and on another model. The mod says its window
    // with each request, and makes the next one at once when it was asked something. Answered with nothing it may wait
    // a second first, or put back a draft that was set aside for a message.
    askedOn = measured;
    void sessionMod.ask({ context: true }).then(({ took }) => {
      if (took) tellContext();
    });
  });

  if (options.observeSubagentStatus !== false) {
    bridge.onSubagentStatusLine((statusEnvelope) => {
      const batch = monitorEvidence.childStatusBatch(
        statusEnvelope.body,
        statusEnvelope.receivedAt,
        statusEnvelope.requestId,
      );
      if (batch) emitMonitorBatch(batch);
    });
  }

  async function dispose(disposeOptions?: AdapterDisposeOptions): Promise<void> {
    if (disposed) return;
    disposed = true;
    // Its open request is answered first, so a releasing bridge has nothing to wait out.
    leaveSessionMod();
    events.close();
    const attached = await semanticAttachment?.catch(() => undefined);
    await attached?.dispose();
    if (disposeOptions?.release) {
      // The host leaves, the process stays: the bridge drains rather than
      // resets, and the staged settings and forwarders the process execs on
      // every hook are NOT removed — a host that comes back rebinds the same
      // port and the hooks keep landing.
      await bridge.dispose({ drain: true });
      return;
    }
    await bridge.dispose();
    await bound.cleanup();
  }

  return {
    async adopt(runtimeSessionId): Promise<ClaudeSession> {
      if (disposed) throw new Error('prepared Claude session is disposed');
      if (adoptedRuntimeSessionId && adoptedRuntimeSessionId !== runtimeSessionId) {
        throw new Error(`prepared Claude session is already adopted by ${adoptedRuntimeSessionId}`);
      }
      if (adoptedSession) return adoptedSession;
      adoptedRuntimeSessionId = runtimeSessionId;
      adoptedSession = {
        get sessionId() {
          return nativeSessionId();
        },
        // A launch through Claude's own picker runs under the id this adapter minted, then under each conversation the
        // picker starts, until the chosen session runs a hook of its own (session-selection.ts): a start alone may be
        // a preview the person never chose. A launch that names its session and an attach hold from the start.
        nativeSessionProvisional: () => !selection.held(),
        runtimeSessionId,
        observationLevel: () => observation,
        transcriptPath: () => transcriptPath,
        events: {
          onCandidate(listener) {
            const unsubscribe = events.onCandidate(listener);
            subscribed = true;
            // configured intent is a LAUNCH fact (the model, effort and mode
            // this host asked for); an attached process was asked by someone
            // else, and its next hook or status line says what it is
            if (!options.attached) publishConfiguredIntent();
            void publishCapabilities();
            replaySpooled();
            if (pendingTranscript !== undefined) {
              const path = pendingTranscript;
              pendingTranscript = undefined;
              ensureSemanticProvider(path);
            }
            return unsubscribe;
          },
        },
        services: {
          prompt: { submit: (submission) => injector.submit(submission) },
          turnStop: createClaudeTurnStop({
            automate: (operation) => options.automate(runtimeSessionId, operation),
            isDisposed: () => disposed,
          }),
          get modelSwitch() {
            return modelSwitch.service();
          },
          get context() {
            return sessionMod.heard() ? context : undefined;
          },
        },
        pollTranscript: async () => {
          const handle = await semanticAttachment;
          await handle?.poll();
        },
        ...(replayAnswer === undefined ? {} : { replayedAfter: () => replayAnswer }),
        dispose,
      };
      return adoptedSession;
    },
    dispose,
    observeTranscript,
    noTranscript,
  };
}

/**
 * Bind to a running Claude Code process (see {@link AttachClaudeTuiSessionOptions}).
 * Fails — before anything is adopted — when the pinned port cannot be bound.
 * A port another listener holds is refused with next `retry`
 * ({@link AgentAttachRefusedError}): in a host's replace or supersession window
 * it is the predecessor's bridge, which a retry outlasts; past the host's
 * retries, another program holds the agent's hook connection. Any other bind
 * failure is a plain error, with no step the host can take.
 */
export async function attachClaudeTuiSession(options: AttachClaudeTuiSessionOptions): Promise<ClaudeSession> {
  if (!Number.isInteger(options.ingress.port) || options.ingress.port <= 0 || options.ingress.token.length === 0) {
    throw new Error('Claude attach needs the ingress the process was launched against (a positive port and a token)');
  }
  const { otelUsageEnabled, otelUsageUnavailableReason, otelUsageVerified } = otelUsagePolicy(options);
  const root = claudeConfigRoot(options);
  // Read before anything is bound: a record this build cannot read refuses the attach.
  const hookSpool = options.attachRecord === undefined ? undefined : hookSpoolOf(options.attachRecord);
  // The attached id holds until a rotation is heard; a /clear typed while no host listened is the first hook under a
  // new id with a conversation under the root, before the attached id speaks (session-selection.ts), unless the
  // spool says where the pane went.
  const selection = createClaudeSessionSelection({ mode: 'attach', selected: options.sessionId, root });
  const bridge: HookBridge = (options.hookBridgeFactory ?? createHookBridge)({
    port: options.ingress.port,
    token: options.ingress.token,
    allowSession: (id, kind, body) => selection.verdict(id, kind, body),
  });
  try {
    await bridge.start();
  } catch (error) {
    // The words name the class, never the port or the bearer; `endpoint-held` lets a host whose retries end with the
    // port still held say another program holds this agent's hook connection (spawn-through-hosts.md §8). Built
    // at rv-el7-limits (3)'s lean, C, which James ruled (2026-11-06).
    if ((error as NodeJS.ErrnoException | null)?.code === 'EADDRINUSE') {
      throw new AgentAttachRefusedError(
        'retry',
        'the hook port this session was launched against is held by another listener',
        'endpoint-held',
      );
    }
    throw error;
  }
  try {
    // Taken once the bridge is bound, so a start sent from now on is heard live rather than kept. A launch made before
    // its forwarder kept starts (`claude.hook.v1`) has no record and no spool: its attach replays nothing, as before.
    const kept = hookSpool === undefined ? [] : takeClaudeHookSpool(hookSpool);
    // A fork the spool kept is known from now, not from the first subscription: its hooks can reach the bridge while
    // the attach is still being checked, and an attach that has not heard its own session must never take a fork's
    // for a /clear it missed. It is told at the first subscription.
    for (const start of kept) {
      if (start.source === 'fork' && start.sessionId !== options.sessionId) selection.forked(start.sessionId);
    }
    const starts = startsToReplay(kept, options.sessionId);
    const moves = starts.some((start) => start.source === 'clear' || start.source === 'resume');
    // An attach writes nothing, so it cleans nothing: the launch's files are in the run's staging directory, which the
    // runtime removes at the run's end (core `AgentTuiSessionOptions.stagingDir`), or a temp dir without one.
    const observation = createClaudeObservation(
      {
        ...options,
        ingress: undefined,
        attached: true,
        ...(starts.length === 0 ? {} : { spooled: { starts, root } }),
      },
      bridge,
      { sessionId: options.sessionId, cleanup: async () => undefined },
      selection,
      otelUsageEnabled,
      otelUsageUnavailableReason,
      otelUsageVerified,
    );
    // The durable rail first: a quiet session announces nothing until its next
    // hook, and its transcript already says where it stands. A pane the spool
    // moved is read from where it went, once the moves are said.
    if (!moves) {
      const transcript = locateClaudeTranscript(options.sessionId, root);
      if (transcript !== undefined) observation.observeTranscript(transcript);
      else observation.noTranscript();
    }
    return await observation.adopt(options.runtimeSessionId);
  } catch (err) {
    await bridge.dispose();
    throw err;
  }
}

export async function createClaudeSession(options: CreateClaudeSessionOptions): Promise<ClaudeSession> {
  const prepared = await prepareClaudeTuiSession({
    ...pickAgentBriefing(options),
    cwd: options.cwd,
    title: options.title,
    executable: options.executable,
    env: options.env,
    permissionMode: options.permissionMode,
    model: options.model,
    effort: options.effort,
    ultracode: options.ultracode,
    settingSources: options.settingSources,
    configDir: options.configDir,
    providerVersion: options.providerVersion,
    fileChangeMatcher: options.fileChangeMatcher,
    resume: options.resume,
    resumeInvocation: options.resumeInvocation,
    transcriptPollIntervalMs: options.transcriptPollIntervalMs,
    onDiagnostic: options.onDiagnostic,
    ingress: options.ingress,
    forwarderRuntime: options.forwarderRuntime,
    stagingDir: options.stagingDir,
    hookBridgeFactory: options.hookBridgeFactory,
    hookRailFaultInjection: options.hookRailFaultInjection,
    semanticProviderFactory: options.semanticProviderFactory,
    observeOtlpUsage: options.observeOtlpUsage,
    observeSubagentStatus: options.observeSubagentStatus,
    accountUsage: options.accountUsage,
    preflight: options.preflight,
    exec: options.exec,
    serviceEnvironment: options.serviceEnvironment,
    automate: options.ports.automate,
  });
  try {
    const { runtimeSessionId } = await options.ports.spawn(prepared.launch);
    return await prepared.adopt(runtimeSessionId);
  } catch (err) {
    await prepared.dispose();
    throw err;
  }
}
