/**
 * createCodexTuiSession — the full Codex native-TUI session recipe as one
 * `AgentAdapterBinding` (the host integration, lifted out of the app).
 *
 * A Codex TUI session is three things the adapter owns end to end:
 *   1. a private `codex app-server` that lets in this recipe alone (backing service),
 *   2. a controller-owned thread on that server — `thread/start` (or resume of
 *      a known id) plus empty `inject_items` so the rollout materializes without
 *      a user prompt or model turn (probe 2026-07-15),
 *   3. a native `codex resume <id> --remote` TUI spawned through the host's
 *      terminal capability (the tab the user drives), observing the SAME thread.
 *
 * Owning the thread first is what lets the agent panel leave `preparing`
 * immediately (session:started → ready), matching Claude/Grok. Bare
 * `codex --remote` only creates a thread on the first prompt, which left the
 * panel stuck on preparing until the user typed.
 *
 * A prompt is handed to the thread by `turn/start`, as the structured driver
 * does (`services/prompt.ts`): the TUI draws it, and what the person has
 * written in the composer stays there, unsent. Only what the TUI alone can take
 * is still pasted into it, and confirmed on the thread's own record of the text
 * (`prompt-echo.ts`): a slash command, a draft left staged, and any prompt while
 * no thread is attached or on a Codex too old for the other way.
 *
 * The thread's model and effort are changed on the app-server, never typed: a
 * third connection, opted into the experimental API, asks for the change and
 * hears every one made (`services/model-switch.ts`).
 *
 * Whoever reaches the app-server can use the run's tools and prompt it, so it
 * asks for a word (`transport/app-server-token.ts`), and the TUI, which cannot
 * be told the word unseen, comes in through the recipe's relay. That is the
 * door: it lets in one guest at a time, and the session says when it had to
 * turn somebody away, when somebody came in after a guest that left, and when
 * this Codex is too old for such a door.
 */

import {
  announceRunHelper,
  BufferedAdapterEventSource,
  createAdapterEventCandidate,
  pickAgentBriefing,
  settleAgentBriefing,
  withAgentBriefing,
  type AgentBriefingWithheld,
  type AgentRunBriefing,
} from '@vibefield/puppeteer-core';
import { bringsToolServers, CODEX_BRIEFING_CAPABILITIES, codexBriefingParams } from './briefing.js';
import { CodexPromptEchoes } from './prompt-echo.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type {
  AgentHost,
  AgentAdapterBinding,
  AgentAdapterEventSource,
  AgentTuiSessionOptions,
  PromptReceipt,
  PromptSubmission,
  TerminalAutomationResult,
  TerminalSpec,
} from '@vibefield/puppeteer-core';
import { resolveCodexExecutable } from '../detection.js';
import {
  createCodexObserver,
  type CodexFollowedThread,
  type CodexObserver,
  type CodexThreadMove,
} from '../observation/observer.js';
import { createCodexModelSwitch } from '../services/model-switch.js';
import { createCodexVoice } from '../services/voice.js';
import type { CodexApprovalDecision, CodexApprovalRequest } from '../driver.js';
import type { Transport } from '../transport/app-server-client.js';
import { spawnAppServer, type AppServerTransportKind } from '../transport/app-server-process.js';
import {
  appServerRemoteAddress,
  connectAppServerEndpoint,
  createWebSocketTapProxy,
  type AppServerEndpoint,
  type WebSocketTapProxy,
  type WebSocketTapServerReader,
} from '../transport/ws-transport.js';

export interface CreateCodexTuiSessionOptions extends AgentTuiSessionOptions, AgentRunBriefing {
  /** Codex executable (default `codex`). */
  executable?: string | undefined;
  /** Extra environment for the user-visible TUI process. */
  env?: Record<string, string> | undefined;
  /**
   * Extra environment for the PRIVATE app-server, merged over this process's, or over
   * the host's helper environment when the host composes one (`AgentHost.helperEnvironment`).
   *
   * This remains separate from `env` because tests and advanced hosts may need
   * to configure only the backing service. Native-invocation normalization
   * supplies both when the complete recipe must share a profile or persona.
   */
  appServerEnv?: Record<string, string> | undefined;
  /** Override the private app-server endpoint kind. A Unix socket is open to every program of this user. */
  appServerTransport?: AppServerTransportKind | undefined;
  /** Choose which thread to attach to when several appear (passive observer only). */
  selectThread?: ((threadId: string) => boolean) | undefined;
  /** Model id applied when starting a fresh thread or resuming one by id. */
  model?: string | undefined;
  /** Model-specific reasoning effort; native configuration remains authoritative when omitted. */
  effort?: string | undefined;
  sandbox?: 'read-only' | 'workspace-write' | 'danger-full-access' | undefined;
  approvalPolicy?: 'never' | 'on-request' | 'untrusted' | undefined;
  /**
   * Who decides the sandbox and approval policy `sandbox`/`approvalPolicy` leave unset on
   * a fresh thread: `'adapter'` (the default) starts it with workspace-write and on-request;
   * `'configuration'` lets the private app-server take them from its configuration, as a
   * typed `codex` does. A typed launch passes `'configuration'`; a host's own spawn keeps
   * the default unless it names its permissions.
   */
  permissionDefaults?: 'adapter' | 'configuration' | undefined;
  /**
   * Decide approval requests from the controller-owned connection, racing the
   * person in the TUI. Without it, the TUI asks the person and the session
   * reports the wait as a pending permission.
   */
  onApproval?: ((req: CodexApprovalRequest) => CodexApprovalDecision | Promise<CodexApprovalDecision>) | undefined;
  /** A typed resume: `thread/resume` names no directory, so the thread goes on where it ran. A host's resume moves it. */
  keepThreadCwd?: boolean | undefined;
  /** Preserve a native `codex resume ...` selection flow on the private app-server. */
  resumeInvocation?: string[] | undefined;
  /** Settings for the private app-server's own command line (`--config=…`, `--enable=…`, `--disable=…`). */
  appServerArguments?: string[] | undefined;
  /**
   * Typed arguments for the TUI's own command line. They follow the adapter's
   * `--remote <addr>`, so nothing typed can take the address as its value.
   */
  tuiArguments?: string[] | undefined;
  /**
   * A typed prompt, which the TUI submits once it joins the owned thread. It goes
   * last, after `--`, so clap reads it as the prompt whatever it starts with.
   */
  prompt?: string | undefined;
}

/** A message Codex's TUI reads as one of its commands. The app-server would take `/compact` for words to the model. */
const SLASH_COMMAND = /^\/[a-z][a-z0-9-]*(\s|$)/u;

/**
 * How long after its launch words wait for the TUI to open the thread. The TUI names a thread that has no name at the
 * first message it hears there (0.171.0), and one recorded before it came is history to it. A TUI slower than this
 * costs the thread its name until the next message, and never the words.
 */
const TUI_OPENS_WITHIN_MS = 10_000;

/** The TUI's requests that name the thread it goes to, and the move each is. */
const THREAD_MOVES: ReadonlyMap<string, CodexThreadMove> = new Map<string, CodexThreadMove>([
  ['thread/start', 'new'],
  ['thread/resume', 'resume'],
  ['thread/fork', 'fork'],
]);
/** Requests awaiting their answer, at most; past it the oldest is forgotten. */
const MAX_PENDING_MOVES = 32;

/** Whether such a request takes the person there. */
function movesPerson(move: CodexThreadMove, params: Record<string, unknown> | undefined): boolean {
  // /side returns to a still-live parent without a thread/resume. The remote TUI
  // forks an ephemeral user thread. Saved side chats have their own source.
  if (move === 'fork') return params?.ephemeral !== true && params?.threadSource !== 'tui_side_chat';
  // Codex 0.177.3 starts hidden threads to generate titles and recaps (findings C10).
  // Their replies also name a new thread, but the user is still on the original turn.
  if (move === 'new' && params?.ephemeral === true) {
    return params.threadSource !== 'thread_title' && params.threadSource !== 'system';
  }
  return true;
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

/** What a thread runs at, in the words a request asks for the same. */
interface CodexThreadSettings {
  readonly model: Record<string, unknown>;
  readonly effort: unknown;
  /** Its sandbox and its approval. Undefined when a request has no word for the sandbox. */
  readonly permissions: Record<string, unknown> | undefined;
}

/** `thread/settings/updated`, which a thread's TUI hears whenever a person or a host changed one. */
const SETTINGS_UPDATED = 'thread/settings/updated';

const SANDBOX_WORDS: ReadonlyMap<unknown, string> = new Map([
  ['readOnly', 'read-only'],
  ['workspaceWrite', 'workspace-write'],
  ['dangerFullAccess', 'danger-full-access'],
]);

/** Read from the answer that names a thread or from what its notification says, which words two of them otherwise. */
function threadSettings(said: Record<string, unknown>, before?: CodexThreadSettings): CodexThreadSettings {
  const { model, modelProvider, approvalPolicy, approvalsReviewer } = said;
  const profile = record(said.activePermissionProfile)?.id;
  const sandbox = SANDBOX_WORDS.get(record(said.sandbox ?? said.sandboxPolicy)?.type);
  return {
    model: { model, modelProvider },
    // Plan mode has an effort of its own, which ends with it.
    effort: record(said.collaborationMode)?.mode === 'plan' ? before?.effort : (said.reasoningEffort ?? said.effort),
    permissions:
      profile || sandbox
        ? // A request takes the profile or the sandbox, and null is none.
          { approvalPolicy, approvalsReviewer, permissions: profile ?? null, sandbox: profile ? null : sandbox }
        : undefined,
  };
}

/** A JSON-RPC id as a map key: a number and a string of the same digits are two ids. */
function requestKey(id: unknown): string | undefined {
  return typeof id === 'number' || typeof id === 'string' ? `${typeof id}:${String(id)}` : undefined;
}

/**
 * What the tap hears of the thread a managed TUI goes to. A thread the TUI starts, resumes or forks is named in the
 * app-server's ANSWER (a `thread/start` or `thread/fork` request carries no new id), so the tap keeps each such
 * request's id, reads the server's frames only while one waits, and hands the answer's `thread` to the observer
 * (`followThread`). An error answer drops the request. A picker's first `thread/resume` is its binding, attached from
 * the request itself as before; its answer then names the thread already observed and moves nothing. `opened` is told
 * at each such answer, the one for the thread the TUI was launched with included: from then on the TUI hears the thread.
 * A thread the TUI leaves is named to the observer too (`leaveThread`).
 *
 * An answer is not always taken. The TUI compares a fork's permissions with its parent's, and one that differs it
 * archives unopened and stays where it was (0.179.0, at the permissions `permissionDefaults: 'adapter'` starts a
 * thread with). The run goes back with it, or a prompt would be handed to a thread nobody holds (2026-12-22).
 *
 * `standing` is what the thread the person is on runs at: what its answer named, and every change told since.
 */
export function codexThreadMoves(
  observer: () => Pick<CodexObserver, 'sessionId' | 'attachThread' | 'followThread' | 'leaveThread'>,
  opened: () => void = () => undefined,
): {
  clientMessage(message: unknown): void;
  serverReader: WebSocketTapServerReader;
  standing(): CodexThreadSettings | undefined;
} {
  const pending = new Map<string, CodexThreadMove>();
  let standing: CodexThreadSettings | undefined;
  /** The thread the last answer led to and what was left for it, until the TUI asks for anything there. */
  let arrival: { readonly at: string; readonly from: string; readonly left: typeof standing } | undefined;
  return {
    standing: () => standing,
    clientMessage(message) {
      const request = record(message);
      const method = typeof request?.method === 'string' ? request.method : undefined;
      const params = record(request?.params);
      if (method === 'thread/unsubscribe' && typeof params?.threadId === 'string') {
        observer().leaveThread(params.threadId);
      }
      if (arrival && params?.threadId === arrival.at && method !== 'thread/unsubscribe') {
        const { from, left } = arrival;
        arrival = undefined;
        if (method === 'thread/archive') {
          standing = left;
          observer()
            .followThread({ id: from }, 'resume')
            .catch(() => undefined);
        }
      }
      const move = method === undefined ? undefined : THREAD_MOVES.get(method);
      if (move === undefined) return;
      if (move === 'resume' && observer().sessionId === undefined && typeof params?.threadId === 'string') {
        // The observer publishes a provider refusal as a diagnostic, and the TUI's own request receives
        // Codex's error; nothing awaits this attach, so its rejection must not go unhandled.
        observer()
          .attachThread(params.threadId)
          .catch(() => undefined);
      }
      const key = requestKey(request?.id);
      if (key === undefined) return;
      pending.delete(key);
      if (!movesPerson(move, params)) return;
      pending.set(key, move);
      if (pending.size > MAX_PENDING_MOVES) pending.delete(pending.keys().next().value as string);
    },
    serverReader: {
      waiting: (frame) => pending.size > 0 || frame.includes(SETTINGS_UPDATED),
      message(message) {
        const answer = record(message);
        const told = answer?.method === SETTINGS_UPDATED ? record(answer.params) : undefined;
        if (told && told.threadId === observer().sessionId) {
          standing = threadSettings(record(told.threadSettings) ?? {}, standing);
        }
        // A server request or a notification has a method; an answer has none.
        if (answer === undefined || answer.method !== undefined) return;
        const key = requestKey(answer.id);
        const move = key === undefined ? undefined : pending.get(key);
        if (key === undefined || move === undefined) return;
        pending.delete(key);
        const result = record(answer.result);
        const thread = record(result?.thread);
        if (result === undefined || thread === undefined || typeof thread.id !== 'string') return;
        opened();
        const from = observer().sessionId;
        observer()
          .followThread(thread as CodexFollowedThread, move)
          .catch(() => undefined);
        const at = observer().sessionId;
        arrival = from !== undefined && at !== undefined && at !== from ? { at, from, left: standing } : undefined;
        if (at === thread.id) standing = threadSettings(result);
      },
    },
  };
}

/**
 * A request of the TUI for a thread, and whether it takes the person to another one. The one the run is on it joins at
 * the launch, and again when its connection broke, and that moves nobody.
 */
function threadRequest(message: unknown, observed: string | undefined) {
  const request = record(message);
  const params = record(request?.params);
  const move = typeof request?.method === 'string' ? THREAD_MOVES.get(request.method) : undefined;
  if (request === undefined || params === undefined || move === undefined) return undefined;
  const here = params.threadId === observed;
  return { request, params, move, here, away: movesPerson(move, params) && !(move === 'resume' && here) };
}

/**
 * Gives each thread the TUI opens the briefing the run's first one got. A `/new`, `/clear`, `/fork` or `/resume` typed
 * in the pane names no tool server and no instructions, so its thread had neither (0.179.0, 2026-12-22). They ride the
 * TUI's own request, thread-local as at the launch (`briefing.ts`), and what the TUI set itself stays. A request that
 * goes on as it is gets undefined, and a briefing that gives Codex nothing has no such function at all.
 */
export function codexBriefedMoves(
  briefing: AgentRunBriefing,
  observed: () => string | undefined,
): ((message: unknown) => unknown) | undefined {
  const { config, developerInstructions } = codexBriefingParams(briefing);
  if (config === undefined && developerInstructions === undefined) return undefined;
  return (message) => {
    const asked = threadRequest(message, observed());
    if (!asked?.away) return undefined;
    const { request, params } = asked;
    return {
      ...request,
      params: {
        ...params,
        ...(config === undefined ? {} : { config: { ...config, ...record(params.config) } }),
        ...(developerInstructions === undefined
          ? {}
          : { developerInstructions: params.developerInstructions ?? developerInstructions }),
      },
    };
  };
}

/**
 * Gives each thread the TUI opens what stood in the pane when the person left for it. The recipe makes a launch's
 * choices on the thread, so the TUI's own command line has none, and a `/new`, `/clear` or `/fork` went on at the
 * configuration's: a read-only run wrote in the workspace, and a chosen model became another (0.179.0, 2026-12-22).
 *
 * A conversation the person resumes keeps its own model and effort, as in Codex, and gets the pane's sandbox and
 * approval, where Codex would give it its own: a move leaves the agent no more room than its run had. A permission
 * profile the TUI names is one the person picked, and stays. Everything else it names here may be its configuration's
 * alone, as all of it is through 0.177, so what stood takes its place.
 *
 * A side question is a fork that moves nobody and names its own model. It too gets the pane's sandbox and approval: the
 * TUI refuses a fork whose answer says others than its parent's.
 */
export function codexKeptMoves(
  standing: () => CodexThreadSettings | undefined,
  observed: () => string | undefined,
): (message: unknown) => unknown {
  return (message) => {
    const asked = threadRequest(message, observed());
    const kept = standing();
    if (asked === undefined || kept === undefined) return undefined;
    const { request, params, move, here, away } = asked;
    if (!away && move !== 'fork') return undefined;
    const { effort } = kept;
    const goesOn = away && (move === 'new' || (move === 'fork' && here));
    return {
      ...request,
      params: {
        ...params,
        ...(goesOn ? kept.model : {}),
        ...(goesOn && effort ? { config: { ...record(params.config), model_reasoning_effort: effort } } : {}),
        ...(params.permissions ? {} : kept.permissions),
      },
    };
  };
}

const OWNED_TUI_ARGUMENTS = ['--remote', '--remote-auth-token-env', '--'];
const OWNED_APP_SERVER_ARGUMENTS = ['--listen', '--stdio', '--ws-auth', '--ws-token-file', '--ws-token-sha256'];

/** What a run says of its door, by the event's native type. */
const DOOR_WORDS = {
  'app-server.door.open': {
    code: 'codex-door-open',
    message:
      "Any program of this user can use this run's Codex, its tools and its conversation. " +
      'Codex 0.167.0 or newer keeps other programs out, but not on a unix socket.',
  },
  'app-server.door.refused': {
    code: 'codex-door-refused',
    message:
      "Another program asked to use this run's Codex and was refused. If it was Codex's own screen that could not " +
      'connect, another program was there before it: start the session again.',
  },
  'app-server.door.again': {
    code: 'codex-door-again',
    message:
      "A new connection to this run's Codex took the place of one that had ended. Codex's own screen does that when " +
      'its connection breaks. Right after the start it can mean that another program was in before the screen: start ' +
      'the session again.',
  },
} as const;

/** The variable that hands the TUI its word (`--remote-auth-token-env`). */
const SCREEN_TOKEN = 'PUPPETEER_CODEX_SCREEN_TOKEN';

/**
 * The TUI's environment. Codex goes through a proxy its environment names even to this machine, and one that was typed
 * in a shell keeps the shell's, so the relay is exempt (2026-12-22). In the TUI this takes the place of the shell's own
 * exemptions, which the recipe cannot know.
 */
function tuiEnvironment(
  env: Record<string, string> | undefined,
  relay: AppServerEndpoint,
  word: string | undefined,
): Record<string, string> | undefined {
  if (relay.kind === 'unix') return env;
  const exempt = [env?.NO_PROXY ?? env?.no_proxy, new URL(relay.url).hostname];
  return { ...env, NO_PROXY: exempt.filter(Boolean).join(','), ...(word ? { [SCREEN_TOKEN]: word } : {}) };
}

function owns(argument: string, owned: readonly string[]): boolean {
  return owned.some((name) => argument === name || argument.startsWith(`${name}=`));
}

/** A Codex native-TUI session — {@link AgentAdapterBinding} plus the rollout path. */
export interface CodexTuiSession extends AgentAdapterBinding {
  /** Absolute path to the observed thread's rollout JSONL, once attached. */
  threadPath(): string | undefined;
}

export interface PreparedCodexTuiSession {
  readonly sessionId: string;
  readonly launch: TerminalSpec;
  /** What of the briefing this launch goes ahead without, under `briefingRefusal: 'withhold'`. */
  readonly briefingWithheld?: readonly AgentBriefingWithheld[] | undefined;
  adopt(runtimeSessionId: string): Promise<CodexTuiSession>;
  dispose(): Promise<void>;
}

/** Prepare the private app-server, owned thread, and native TUI recipe without spawning the TUI. */
export async function prepareCodexTuiSession(opts: CreateCodexTuiSessionOptions): Promise<PreparedCodexTuiSession> {
  const refusal = opts.briefingRefusal;
  let settled = settleAgentBriefing(opts, CODEX_BRIEFING_CAPABILITIES, 'Codex', refusal);
  // A picker loads its thread before the controller can apply thread overrides.
  if (opts.resumeInvocation)
    settled = settleAgentBriefing(settled.briefing, undefined, 'Codex resume picker', refusal, settled.withheld);
  if (opts.appServerEnv?.AI_PERSONA === 'codex' || opts.appServerEnv?.PUPPETEER_IMPOSTER_HOME)
    settled = settleAgentBriefing(settled.briefing, undefined, 'Codex imposter', refusal, settled.withheld);
  const briefing = settled.briefing;
  opts = withAgentBriefing(opts, briefing);
  if (opts.resume && opts.resumeInvocation) {
    throw new Error('Codex preparation accepts resume or resumeInvocation, not both');
  }
  // After a picker selector the prompt would be read as the session to resume.
  if (opts.prompt !== undefined && opts.resumeInvocation) {
    throw new Error('Codex preparation carries a prompt only into a thread it owns, not into resumeInvocation');
  }
  if (opts.tuiArguments?.some((argument) => owns(argument, OWNED_TUI_ARGUMENTS))) {
    throw new Error('Codex tuiArguments must not carry the remote transport or an end of options');
  }
  if (opts.appServerArguments?.some((argument) => owns(argument, OWNED_APP_SERVER_ARGUMENTS))) {
    throw new Error('Codex appServerArguments must not carry the listener');
  }
  const executable = resolveCodexExecutable(opts.executable);
  const host: AgentHost = opts.host;

  // The app-server runs the agent's turns and tools: under a host that composes a helper
  // environment it gets the agent's, never this process's own.
  const helperEnvironment = host.helperEnvironment?.(opts.appServerEnv ?? {});
  const startedAtMs = Date.now();
  const server = spawnAppServer({
    executable,
    // A `/new` typed in the TUI works in the server's own folder (2026-12-22).
    cwd: opts.cwd,
    ...(opts.appServerTransport ? { transport: opts.appServerTransport } : {}),
    ...(helperEnvironment
      ? { env: helperEnvironment, inheritEnvironment: false }
      : opts.appServerEnv
        ? { env: opts.appServerEnv }
        : {}),
    ...(opts.appServerArguments?.length ? { args: opts.appServerArguments } : {}),
  });
  try {
    await server.ready();
    // MCP servers start inside thread/start and thread/resume, below (briefing.live.test.ts). A host that names callers
    // by process ancestry must hold this pid first, so every path (fresh, resume, picker, imposter) waits for its answer.
    await announceRunHelper(opts.ingress, { pid: server.process.pid, startedAtMs }, 'Codex');
  } catch (err) {
    await server.dispose();
    throw err;
  }

  // Observer first: own or resume the thread so sessionId + ready state exist
  // before the TUI process is even spawned.
  let observer: Awaited<ReturnType<typeof createCodexObserver>>;
  const serverEndpoint = server.endpoint();
  let tap: WebSocketTapProxy;
  let tuiOpened!: () => void;
  const threadOpened = new Promise<void>((resolve) => {
    tuiOpened = resolve;
  });
  const moves = codexThreadMoves(() => observer, tuiOpened);
  try {
    observer = await createCodexObserver({
      transport: connectAppServerEndpoint(serverEndpoint),
      selectThread: opts.selectThread,
      onApproval: opts.onApproval,
      ...(refusal === undefined ? {} : { briefingRefusal: refusal }),
      ...(opts.resumeInvocation
        ? {}
        : opts.resume
          ? {
              threadId: opts.resume,
              // The preflight reads the effective configuration of the directory the launch came from.
              ...(Object.keys(briefing).length ? { configCwd: opts.cwd } : {}),
              // The TUI's own `resume --remote` cannot set them on a held thread (C7).
              ...(opts.model || opts.effort || Object.keys(briefing).length
                ? {
                    resumeOverrides: {
                      model: opts.model,
                      effort: opts.effort,
                      ...briefing,
                      ...(Object.keys(briefing).length && !opts.keepThreadCwd ? { cwd: opts.cwd } : {}),
                    },
                  }
                : {}),
            }
          : {
              start: {
                ...pickAgentBriefing(opts),
                cwd: opts.cwd,
                model: opts.model,
                effort: opts.effort,
                sandbox: opts.sandbox,
                approvalPolicy: opts.approvalPolicy,
                permissionDefaults: opts.permissionDefaults,
              },
            }),
    });
  } catch (err) {
    await server.dispose();
    throw err;
  }

  const provisionalSessionId = `codex-pending-${randomUUID()}`;
  const threadId = observer.sessionId ?? (opts.resumeInvocation ? provisionalSessionId : undefined);
  if (!threadId) {
    await observer.dispose().catch(() => undefined);
    await server.dispose();
    throw new Error('codex TUI session: observer returned no thread id');
  }

  // What the recipe says of the run itself. The observer's events are its thread's, and a picker has none yet.
  const runEvents = new BufferedAdapterEventSource();
  const sayOfDoor = (nativeType: keyof typeof DOOR_WORDS): void =>
    runEvents.emit(
      createAdapterEventCandidate({
        sessionId: observer.sessionId ?? threadId,
        timestamp: new Date().toISOString(),
        monotonicTime: performance.now(),
        source: 'runtime',
        confidence: 'authoritative',
        event: { type: 'adapter:native-event', adapter: 'codex', nativeType, diagnostic: DOOR_WORDS[nativeType] },
      }),
    );
  const events: AgentAdapterEventSource = {
    onCandidate(listener) {
      const leave = [observer.events.onCandidate(listener), runEvents.onCandidate(listener)];
      return () => leave.forEach((unsubscribe) => unsubscribe());
    },
  };
  const asksWho = serverEndpoint.kind === 'websocket' && serverEndpoint.token !== undefined;
  const open = !(asksWho && observer.oneConnection);
  if (open) sayOfDoor('app-server.door.open');
  // The app-server's word never leaves this process, so the TUI gets another, which opens the relay alone. A program
  // that only finds the address has none. One that reads the TUI's environment has, and nothing the agent runs starts
  // from that environment (2026-12-22).
  const word = open ? undefined : randomBytes(32).toString('base64url');
  // With its list of conversations the TUI closes the connection it lists on, and opens another for the one chosen.
  const ownConnections = opts.resumeInvocation && !opts.resumeInvocation.includes('--last') ? 2 : 1;

  // A typed launch that chose nothing keeps what Codex keeps, until the host chooses something in it.
  const typed = opts.permissionDefaults === 'configuration' || opts.keepThreadCwd || opts.resumeInvocation;
  const choices = [opts.model, opts.effort, opts.sandbox, opts.approvalPolicy, opts.appServerArguments?.length];
  let chosen = !typed || choices.some(Boolean);
  const observed = (): string | undefined => observer.sessionId;
  const briefed = codexBriefedMoves(observer.briefing ?? {}, observed);
  const kept = codexKeptMoves(() => (chosen && observer.tellsSettings ? moves.standing() : undefined), observed);

  // Always join the owned/resumed thread — never bare `--remote` (that creates
  // a second, unmaterialized thread on first keystroke). The TUI joins through a
  // tap, which hears the thread it moves to (`codexThreadMoves`) and gives that
  // thread the run's briefing (`codexBriefedMoves`) and settings (`codexKeptMoves`).
  tap = createWebSocketTapProxy(
    serverEndpoint,
    moves.clientMessage,
    moves.serverReader,
    (message) => {
      const withBriefing = briefed?.(message);
      return kept(withBriefing ?? message) ?? withBriefing;
    },
    {
      open,
      word,
      onGuest: (nth) => {
        if (nth === ownConnections + 1) sayOfDoor('app-server.door.again');
      },
      onTurnedAway: () => sayOfDoor('app-server.door.refused'),
    },
  );
  try {
    await tap.ready();
  } catch (error) {
    await tap.dispose();
    await observer.dispose().catch(() => undefined);
    await server.dispose();
    throw error;
  }
  const relay = tap.endpoint();
  const remoteAddr = appServerRemoteAddress(relay);
  // `resume <thread>` first (clap's SESSION_ID), then the adapter's `--remote <addr>`,
  // then what was typed, and the prompt last behind `--` (clap's PROMPT) — a variadic
  // like `--image` can take neither the address nor the prompt.
  const carried = [...(opts.tuiArguments ?? []), ...(opts.prompt === undefined ? [] : ['--', opts.prompt])];
  const remote = ['--remote', remoteAddr, ...(word ? ['--remote-auth-token-env', SCREEN_TOKEN] : [])];
  const args = [...(opts.resumeInvocation ?? ['resume', threadId]), ...remote, ...carried];

  const env = tuiEnvironment(opts.env, relay, word);
  const launch: TerminalSpec = {
    command: executable,
    args,
    cwd: opts.cwd,
    ...(env ? { env: { ...env } } : {}),
  };
  let adoptedRuntimeSessionId: string | undefined;
  let adoptedSession: CodexTuiSession | undefined;
  let disposed = false;
  // The app-server is this run's alone. Without it the TUI stands and hears nothing, and only a resume starts another.
  let serverGone: string | undefined;
  void server.exited.then(({ code, signal }) => {
    if (disposed) return;
    tap.shut();
    serverGone = `Codex's app-server exited (${signal ?? `code ${code}`}). Resume this session to go on.`;
    observer.serverGone(serverGone);
    tuiOpened();
  });
  const echoes = new CodexPromptEchoes(observer.events);
  // A service's own connection goes to the app-server itself, never through the picker's tap: the tap reads the TUI's
  // requests.
  const connect = (): Transport => {
    // Whatever listens at its address now is another program.
    if (serverGone !== undefined) throw new Error(serverGone);
    return connectAppServerEndpoint(serverEndpoint);
  };
  const modelSwitch = createCodexModelSwitch({
    connect,
    threadId: () => observer.sessionId,
    isDisposed: () => disposed,
    onSettings: (params) => observer.settingsUpdated(params),
    leavesThreads: bringsToolServers(observer.briefing),
  });
  const voice = createCodexVoice({ connect, threadId: () => (observer.holdsCalls ? observer.sessionId : undefined) });
  const unsubscribeThreadLeft = observer.onThreadLeft(voice.leave);
  // Listening from the start is what lets a change made in the TUI's own picker be observed. It is not awaited and
  // a failure is not kept: the session is whole without it, and a switch asked for later opens the connection again.
  // A thread the TUI moves to is the one the rail then listens to.
  const listenForSettings = (): void => void modelSwitch.listen().catch(() => undefined);
  const unsubscribeThread = observer.onThread(({ threadId: observed }) => {
    modelSwitch.follow(observed);
    listenForSettings();
  });
  async function dispose(): Promise<void> {
    if (disposed) return;
    disposed = true;
    tuiOpened();
    unsubscribeThread();
    unsubscribeThreadLeft();
    echoes.dispose();
    await Promise.all([modelSwitch.dispose(), voice.dispose()]);
    await observer.dispose().catch(() => undefined);
    runEvents.close();
    await tap.dispose();
    await server.dispose();
  }

  // Settled before the launch recipe exists, on the one connection and app-server this run has.
  const briefingWithheld = [...settled.withheld, ...(observer.briefingWithheld ?? [])];
  return {
    sessionId: threadId,
    launch,
    ...(briefingWithheld.length > 0 ? { briefingWithheld } : {}),
    async adopt(runtimeSessionId): Promise<CodexTuiSession> {
      if (disposed) throw new Error('prepared Codex session is disposed');
      if (adoptedRuntimeSessionId && adoptedRuntimeSessionId !== runtimeSessionId) {
        throw new Error(`prepared Codex session is already adopted by ${adoptedRuntimeSessionId}`);
      }
      if (adoptedSession) return adoptedSession;
      adoptedRuntimeSessionId = runtimeSessionId;
      // A thread this recipe owns or resumed is attached already; a picker's attaches later (`onThread`, above).
      if (observer.sessionId !== undefined) listenForSettings();
      setTimeout(tuiOpened, TUI_OPENS_WITHIN_MS).unref();
      adoptedSession = {
        get sessionId(): string {
          return observer.sessionId ?? threadId;
        },
        // A picker launch runs under the id minted here until the TUI resumes the thread the person chose: the
        // observer attaches it from that request, before its `session:started`. What the picker sends to list or show
        // threads names no choice, so it leaves the run provisional.
        nativeSessionProvisional: () => observer.sessionId === undefined,
        runtimeSessionId,
        observationLevel: () => observer.observationLevel(),
        threadPath: () => observer.threadPath(),
        events,
        services: {
          prompt: {
            async submit(submission: PromptSubmission): Promise<PromptReceipt> {
              const submitted = submission.mode !== 'paste-only';
              const words = submitted && !SLASH_COMMAND.test(submission.text);
              if (words && observer.prompt) await threadOpened;
              if (submitted && serverGone) return { status: 'rejected', reason: serverGone };
              const thread = words ? observer.prompt : undefined;
              if (thread) return thread.submit(submission);
              // Listening first: the thread can record the input before the paste call returns.
              const echo = submitted ? echoes.expect(submission.text) : undefined;
              let result: TerminalAutomationResult;
              try {
                result = await host.automateTerminal(runtimeSessionId, {
                  kind: 'paste',
                  text: submission.text,
                  submit: submitted,
                });
              } catch (error) {
                echo?.withdraw({ status: 'rejected', reason: error instanceof Error ? error.message : String(error) });
                throw error;
              }
              if (!result.accepted) {
                const refused: PromptReceipt = { status: 'rejected', reason: result.reason };
                if (!echo) return refused;
                echo.withdraw(refused);
                return echo.receipt;
              }
              // A paste left staged is all a paste-only submission asks for.
              if (!echo) return { status: 'confirmed' };
              echo.arm(submission.confirmationTimeoutMs ?? 5000);
              return echo.receipt;
            },
          },
          modelSwitch: {
            offer: modelSwitch.offer,
            async submit(request) {
              const receipt = await modelSwitch.submit(request);
              if (receipt.status === 'sent') chosen = true;
              return receipt;
            },
          },
          get turnStop() {
            return observer.turnStop;
          },
          get voice() {
            return observer.holdsCalls ? voice.service : undefined;
          },
        },
        dispose,
      };
      return adoptedSession;
    },
    dispose,
  };
}

export async function createCodexTuiSession(opts: CreateCodexTuiSessionOptions): Promise<CodexTuiSession> {
  const prepared = await prepareCodexTuiSession(opts);
  try {
    const { runtimeSessionId } = await opts.host.spawnTerminal(prepared.launch);
    return await prepared.adopt(runtimeSessionId);
  } catch (err) {
    await prepared.dispose();
    throw err;
  }
}
