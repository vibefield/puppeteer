/**
 * Native Claude session preparation (DESIGN §16.2 steps 4–5, 8; §11
 * PreparedNativeSession). Allocates the runtime session UUID used by hooks,
 * OTLP records and transcripts, writes the generated hook
 * settings to a per-session file, and builds the interactive spawn command.
 *
 * Every command hook and status line runs one forwarder (launch/forwarder.ts):
 * the host's lent runtime (core `AgentHost.forwarderRuntime`), or this
 * process's script runner on one staged copy. The choice is made once, before
 * anything is written; a process that has neither refuses the launch.
 *
 * The command is native-interactive ONLY (§16.3): never -p/--print/
 * --output-format/--input-format — those select structured print mode, a
 * different process class. A typed launch's own arguments ride after the
 * managed flags, and invocation-grammar.ts carries none of those. The token
 * VALUE rides `env` (injected into the process, resolved by Claude's env
 * interpolation), never the on-disk settings.
 */

import { randomUUID } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { existsSync, readdirSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AgentLaunchRefusedError,
  absorbBriefingRefusal,
  settleAgentBriefing,
  type AgentBriefingRefusalPolicy,
  type AgentBriefingWithheld,
  type AgentForwarderRuntime,
  type AgentRunBriefing,
} from '@vibefield/puppeteer-core';
import { ownScriptRunnerFacts, resolveScriptRunner, type ScriptRunner } from '@vibefield/puppeteer-native-observation';
import { CLAUDE_FORWARDER_SOURCE } from '../generated/forwarder-source.js';
import { CLAUDE_BRIEFING_CAPABILITIES, prepareClaudeBriefing } from './briefing.js';
import { claudeConfigDirectory, claudeConfigRoot } from './config-root.js';
import { CLAUDE_STATUS_LINE_FORWARDER_WORD, CLAUDE_STATUS_LINE_SUBAGENT } from './forwarder.js';
import { stageClaudeSessionMod } from './session-mod-staging.js';
import { generateHookSettings } from './settings.js';
import { readClaudeHookSwitches, type ClaudeHookSwitches } from './hook-switches.js';
import {
  resolveClaudeStatusChannels,
  type ClaudeSettingSource,
  type ClaudeStatusLineConfig,
} from '../observation/status-channel.js';

export interface PrepareClaudeSessionOptions extends AgentRunBriefing {
  /** Withhold a field a person's own flags conflict with, rather than refuse their launch. */
  briefingRefusal?: AgentBriefingRefusalPolicy | undefined;
  cwd: string;
  title?: string | undefined;
  /** Reuse a caller-chosen session UUID; otherwise one is generated. */
  sessionId?: string | undefined;
  endpoint: string;
  /** Optional authenticated endpoint enabling exact context-window telemetry. */
  statusLineEndpoint?: string | undefined;
  /** Optional authenticated endpoint enabling visible child/task telemetry. */
  subagentStatusLineEndpoint?: string | undefined;
  /** Optional authenticated OTLP/HTTP JSON log endpoint for settled request usage. */
  otelLogsEndpoint?: string | undefined;
  tokenEnvVar: string;
  /** The bearer token VALUE — placed in `env`, never written to disk. */
  token: string;
  executable?: string | undefined;
  /** Adapter-normalized additions; generated hook/auth values always win. */
  env?: Record<string, string> | undefined;
  /**
   * Passed to `--permission-mode`; `default` when absent. `null` passes none, so Claude decides
   * as it does when typed (the person's settings, `--dangerously-skip-permissions`, an agent).
   */
  permissionMode?: string | null | undefined;
  /** Model alias or full model id passed to Claude Code's `--model`. */
  model?: string | undefined;
  /** Open-ended Claude effort value passed to `--effort`. */
  effort?: string | undefined;
  /** Whether the session starts with Claude's Ultracode; absent, as the person's own settings say. */
  ultracode?: boolean | undefined;
  /** Native settings layers passed to `--setting-sources` and used for delegate discovery. */
  settingSources?: readonly ClaudeSettingSource[] | undefined;
  /** Claude's user configuration root; else `env`'s `CLAUDE_CONFIG_DIR`, then this process's (config-root.ts). */
  configDir?: string | undefined;
  /** The home the user settings layer hangs off when no config root is set; the process home when absent. */
  home?: string | undefined;
  /**
   * Claude reads none of the person's settings files (`--restricted`, CLAUDE_CODE_RESTRICTED): no
   * status line in them is delegated to and no hook switch in them is read.
   */
  readsNoSettingsFiles?: boolean | undefined;
  /**
   * Refuse, before anything is written, a launch whose person's settings switch every hook off
   * ({@link ClaudeHooksOffError}), typed or a host's own spawn. Default true; `false` launches it
   * anyway, as a session its host cannot observe.
   */
  refuseHooksOff?: boolean | undefined;
  /** Override auto-resolution of the user/project status line; null means no delegate. */
  existingStatusLine?: ClaudeStatusLineConfig | null | undefined;
  /** Override auto-resolution of the user/project child line; null means no delegate. */
  existingSubagentStatusLine?: ClaudeStatusLineConfig | null | undefined;
  /** Claude FileChanged matcher (for example `.envrc|.env`); omitted means no file watcher is installed. */
  fileChangeMatcher?: string | undefined;
  /**
   * Resume an existing session by its id instead of starting fresh. Probed
   * (packages/surface/vendors/claude/findings.md §6): `--resume <id>` continues the SAME session and
   * transcript in place, so the id/join-contract is preserved automatically —
   * `--session-id` is NOT passed alongside it. When set, `sessionId` is
   * ignored in favor of this id.
   */
  resume?: string | undefined;
  /** Native resume/continue argv when Claude must choose the session after launch. */
  resumeInvocation?: string[] | undefined;
  /**
   * A typed launch's own arguments, verbatim and in the person's order, after the managed flags:
   * a trailing option of the person's can then never take a managed flag for its value.
   */
  carriedArgs?: readonly string[] | undefined;
  /**
   * A typed launch's operands, last and after `--`: no option before them (a managed one or the
   * person's) can take one for its value, and a prompt that starts with `-` stays a prompt.
   */
  prompt?: readonly string[] | undefined;
  /**
   * The directory every launch file is written in, the caller's (a runtime's per-run staging directory, the driver's
   * `stagingDir`): {@link cleanupClaudeSession} removes the files and never the directory. Default: a private mkdtemp
   * directory under the OS temp directory, removed with the files.
   */
  settingsDir?: string | undefined;
  /**
   * The program the host lends to run the builtin forwarder entry in the agent's process tree (core
   * `AgentHost.forwarderRuntime`): every command hook and status line runs it with its word, and no forwarder is
   * staged. Absent = this process's script runner runs one staged forwarder.
   */
  forwarderRuntime?: AgentForwarderRuntime | undefined;
  /**
   * Which program runs a script here (native-observation `resolveScriptRunner`): the staged forwarder and a script
   * executable. `null` = this process has none (a single executable). Absent = resolved from this process.
   * Injectable, as `hookBridgeFactory` is, for tests.
   */
  scriptRunner?: ScriptRunner | null | undefined;
  /**
   * Keep each `SessionStart` the bridge could not be reached for in a spool beside the settings, for an attach to read
   * back (observation/hook-spool.ts): the command hooks then run the forwarder's `claude.hook.v2` word. For a host that
   * keeps an attach record, which is how an attach finds the spool. Absent = `claude.hook.v1`, and no spool.
   */
  hookSpool?: boolean | undefined;
  /**
   * Load the session mod (`session-mod.ts`), which asks this host at `endpoint`. It is left out, and the
   * launch goes ahead, where this Claude Code would not start with it: `run` runs the launch's own Claude Code under
   * the environment it is handed, over the host's own.
   */
  sessionMod?:
    | {
        endpoint: string;
        run(executable: string, args: string[], env: Readonly<Record<string, string>>): Promise<unknown>;
      }
    | undefined;
}

/** DESIGN §11 PreparedNativeSession, narrowed to what this adapter fills. */
export interface PreparedClaudeSession {
  sessionId: string;
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  settingsPath: string;
  /** The staged forwarder the hooks and status lines run; absent when the host lends a forwarder runtime. */
  forwarderPath?: string | undefined;
  /** Where the command hooks keep a start no bridge took ({@link PrepareClaudeSessionOptions.hookSpool}). */
  hookSpool?: string | undefined;
  /** The folder of the session mod the launch names; absent when it goes ahead without one. */
  sessionMod?: string | undefined;
  filesToCleanup: string[];
  /** What of the briefing went unapplied under `briefingRefusal: 'withhold'`. */
  briefingWithheld?: readonly AgentBriefingWithheld[] | undefined;
}

/**
 * Whether `sessionId` can name a conversation's file: a bare name, never a path (no `/`, `\` or `..`). Claude's own
 * ids are UUIDs. An id read from where the agent can write (a hook's body, the launch's hook spool) is joined to a
 * folder under the config root, so an id with path segments would name a file anywhere.
 */
export function isClaudeSessionFileName(sessionId: string): boolean {
  return (
    sessionId.length > 0 &&
    !sessionId.includes('/') &&
    !sessionId.includes('\\') &&
    !sessionId.includes('..') &&
    !sessionId.includes('\0')
  );
}

/**
 * Where Claude keeps a conversation: `<root>/projects/<cwd slug>/<id>.jsonl`,
 * the root being the config dir (the imposter mirrors the layout under its
 * state root). Claude finds a session by id from any directory (probed
 * 2.1.269, 2026-09-11), so every project folder is searched. An id that is no
 * bare name ({@link isClaudeSessionFileName}) names no conversation.
 */
export function locateClaudeTranscript(sessionId: string, root: string): string | undefined {
  if (!isClaudeSessionFileName(sessionId)) return undefined;
  const projects = join(root, 'projects');
  let folders: string[];
  try {
    folders = readdirSync(projects);
  } catch {
    return undefined;
  }
  for (const folder of folders) {
    const candidate = join(projects, folder, `${sessionId}.jsonl`);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/**
 * A resume of a conversation that is not on disk: refused before launch rather than crashed after it.
 * Not an adapter's refusal whose words reach a person: its message names where the transcripts are
 * kept (a profile's root among them), so it stays text for logs. A host's restore falls back on it.
 */
export class ClaudeConversationMissingError extends Error {
  readonly code = 'CLAUDE_CONVERSATION_MISSING';
  constructor(
    readonly sessionId: string,
    readonly root: string,
  ) {
    super(`Claude conversation ${sessionId} is not on disk under ${join(root, 'projects')}; it cannot be resumed`);
    this.name = 'ClaudeConversationMissingError';
  }
}

/**
 * A launch whose person's settings switch every hook off (`disableAllHooks: true`): the managed
 * hooks would never fire (probed 2.1.283 and 2.1.308: F05, F08, findings.md §7.5), so it is
 * refused before launch, typed or a host's own spawn, rather than run as a session the host cannot
 * observe. The adapter's own refusal ({@link AgentLaunchRefusedError}): the runtime carries its
 * sentence and code to the person.
 */
export class ClaudeHooksOffError extends AgentLaunchRefusedError<'CLAUDE_HOOKS_OFF'> {
  constructor(
    readonly source: ClaudeSettingSource,
    readonly settingsPath: string,
  ) {
    super(
      'CLAUDE_HOOKS_OFF',
      `your ${source} settings turn hooks off (disableAllHooks), and a managed session is observed through hooks`,
    );
    this.name = 'ClaudeHooksOffError';
  }
}

const CLAUDE_OTEL_CONFLICT_KEYS = [
  'OTEL_LOGS_EXPORTER',
  'OTEL_EXPORTER_OTLP_ENDPOINT',
  'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT',
  'OTEL_EXPORTER_OTLP_PROTOCOL',
  'OTEL_EXPORTER_OTLP_LOGS_PROTOCOL',
  'OTEL_EXPORTER_OTLP_COMPRESSION',
  'OTEL_EXPORTER_OTLP_LOGS_COMPRESSION',
  'OTEL_EXPORTER_OTLP_HEADERS',
  'OTEL_EXPORTER_OTLP_LOGS_HEADERS',
  'OTEL_LOGS_EXPORT_INTERVAL',
] as const;

/** Preserve a caller's exporter; conflicting routes disable Puppeteer's OTLP observation. */
export function hasClaudeOtelExporterConflict(environment: NodeJS.ProcessEnv = process.env): boolean {
  return CLAUDE_OTEL_CONFLICT_KEYS.some((key) => Boolean(environment[key]?.trim()));
}

// A script executable (the Imposter's bin, PATH shims) is never exec'd directly: it runs under this process's
// script runner (native-observation script-runner.ts says which program that is, and why).
const SCRIPT_EXECUTABLE = /\.(mjs|cjs|js|ts)$/;

function posixQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function powershellLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/** Status lines are shell commands, so render one platform-specific, injection-safe invocation. */
export function statusLineForwarderCommand(
  command: string,
  args: readonly string[],
  targetPlatform: NodeJS.Platform = process.platform,
): string {
  if (targetPlatform === 'win32') {
    const encoded = Buffer.from(
      `& ${powershellLiteral(command)} ${args.map(powershellLiteral).join(' ')}`,
      'utf16le',
    ).toString('base64');
    // Explicit PowerShell works whether Claude selected Git Bash or PowerShell
    // as its outer Windows shell; encoded input keeps path metacharacters inert.
    return `powershell.exe -NoProfile -NonInteractive -EncodedCommand ${encoded}`;
  }
  return [posixQuote(command), ...args.map(posixQuote)].join(' ');
}

export async function prepareClaudeSession(options: PrepareClaudeSessionOptions): Promise<PreparedClaudeSession> {
  const refusal = options.briefingRefusal;
  let settled = settleAgentBriefing(options, CLAUDE_BRIEFING_CAPABILITIES, 'Claude', refusal);
  if (options.env?.AI_PERSONA === 'claude' || options.env?.PUPPETEER_IMPOSTER_HOME)
    settled = settleAgentBriefing(settled.briefing, undefined, 'Claude imposter', refusal, settled.withheld);
  const briefingFlags = {
    mcpServers: ['--mcp-config', '--strict-mcp-config'],
    allowTools: ['--allowedTools', '--allowed-tools'],
    instructions: [
      '--system-prompt',
      '--system-prompt-file',
      '--append-system-prompt',
      '--append-system-prompt-file',
      '--system-prompt-snapshot',
    ],
  } as const;
  for (const field of ['mcpServers', 'allowTools', 'instructions'] as const) {
    if (
      settled.briefing[field] !== undefined &&
      options.carriedArgs?.some(
        (argument) =>
          argument === '--restricted' ||
          briefingFlags[field].some((flag) => argument === flag || argument.startsWith(`${flag}=`)),
      )
    ) {
      // Under withhold a person's own flags win, and the receipt says what of ours they displaced.
      settled = absorbBriefingRefusal(
        settled,
        refusal,
        new AgentLaunchRefusedError(
          'CONFLICTING_LAUNCH_FIELD',
          `Launch field ${field} conflicts with native Claude arguments.`,
          field,
        ),
      );
    }
  }
  const briefing = settled.briefing;
  if (options.resume && options.resumeInvocation) {
    throw new Error('Claude preparation accepts resume or resumeInvocation, not both');
  }
  if (options.settingSources !== undefined && options.settingSources.length === 0) {
    throw new Error('Claude settingSources must contain at least one source');
  }
  // On resume the session keeps its own id + transcript, so that id IS the
  // session id; otherwise reuse a caller-chosen id or mint one.
  const sessionId = options.resume ?? options.sessionId ?? randomUUID();
  // The one root discovery, the spawn, a resume's check, an attach and the transcript pin read (config-root.ts).
  const claudeConfigDir = claudeConfigDirectory(options);
  // The person's own settings layers, as the launch will read them. Their hook switches decide what
  // the managed settings must restate, and whether the launch may start at all, before anything is
  // written. The imposter reads none of them.
  const personLayers = { settingSources: options.settingSources, configDir: claudeConfigDir, home: options.home };
  const hookSwitches: ClaudeHookSwitches =
    options.readsNoSettingsFiles || options.env?.PUPPETEER_IMPOSTER_HOME !== undefined
      ? {}
      : await readClaudeHookSwitches(options.cwd, personLayers);
  if (options.refuseHooksOff !== false && hookSwitches.hooksOff) {
    throw new ClaudeHooksOffError(hookSwitches.hooksOff.source, hookSwitches.hooksOff.path);
  }
  // The forwarder, decided before anything is written: the host's lent runtime, or this process's script runner on
  // one staged copy. The runner is asked only where one runs something: that copy, or a script executable.
  const executable = options.executable ?? 'claude';
  const scriptExecutable = SCRIPT_EXECUTABLE.test(executable);
  const runner =
    options.forwarderRuntime === undefined || scriptExecutable
      ? options.scriptRunner === undefined
        ? resolveScriptRunner(ownScriptRunnerFacts())
        : (options.scriptRunner ?? undefined)
      : undefined;
  const forwarder = options.forwarderRuntime ?? runner;
  if (forwarder === undefined) {
    // A single executable that lends nothing would run the staged forwarder as itself: never launched unobserved.
    throw new AgentLaunchRefusedError(
      'FORWARDER_RUNTIME_UNAVAILABLE',
      'this host cannot run the forwarder a managed Claude session is observed through',
    );
  }
  if (scriptExecutable && runner === undefined) {
    throw new AgentLaunchRefusedError('SCRIPT_RUNNER_UNAVAILABLE', 'this host cannot run a script as Claude');
  }
  const stagesForwarder = options.forwarderRuntime === undefined;
  const statusLinesWired = Boolean(options.statusLineEndpoint || options.subagentStatusLineEndpoint);
  // Own the temp dir only when we create it; a caller-supplied settingsDir is
  // the caller's to clean, so it stays out of filesToCleanup (§23: no
  // destroying state we didn't create).
  const ownsDir = options.settingsDir === undefined;
  const dir = options.settingsDir ?? (await mkdtemp(join(tmpdir(), 'puppeteer-claude-')));
  const briefingFiles: string[] = [];
  try {
    const settingsPath = join(dir, `${sessionId}.settings.json`);
    const forwarderPath = stagesForwarder ? join(dir, `${sessionId}.forwarder.mjs`) : undefined;
    // Only the forwarder writes it, and only when a start reaches no bridge: a launch whose bridge never went away
    // leaves no spool on disk.
    const hookSpool = options.hookSpool === true ? join(dir, `${sessionId}.hook-spool.jsonl`) : undefined;
    // What every hook and status line runs; its word and the word's arguments follow.
    const forwarderCommand = {
      command: forwarder.command,
      args: forwarderPath === undefined ? [...forwarder.args] : [...forwarder.args, forwarderPath],
    };
    if (options.resume !== undefined) {
      // `claude --resume <id>` for an id with no transcript exits at once with
      // "No conversation found", which a host can only read as a crash. A
      // provisional identity (a picker that was never answered, a session that
      // never took a turn) is the usual way a persisted continuation gets here.
      // Refuse before launch so the caller can fall back instead.
      const root = claudeConfigRoot(options);
      if (!locateClaudeTranscript(sessionId, root)) throw new ClaudeConversationMissingError(sessionId, root);
    }
    const discoveredStatusChannels =
      statusLinesWired && !options.readsNoSettingsFiles
        ? await resolveClaudeStatusChannels(options.cwd, personLayers)
        : {};
    const existingStatusLine = options.statusLineEndpoint
      ? options.existingStatusLine === undefined
        ? discoveredStatusChannels.statusLine
        : (options.existingStatusLine ?? undefined)
      : undefined;
    const existingSubagentStatusLine = options.subagentStatusLineEndpoint
      ? options.existingSubagentStatusLine === undefined
        ? discoveredStatusChannels.subagentStatusLine
        : (options.existingSubagentStatusLine ?? undefined)
      : undefined;
    const statusLine = options.statusLineEndpoint
      ? {
          type: 'command' as const,
          command: statusLineForwarderCommand(forwarderCommand.command, [
            ...forwarderCommand.args,
            CLAUDE_STATUS_LINE_FORWARDER_WORD,
          ]),
          padding: existingStatusLine?.padding,
          refreshInterval: existingStatusLine?.refreshInterval,
          hideVimModeIndicator: existingStatusLine?.hideVimModeIndicator,
        }
      : undefined;
    const subagentStatusLine = options.subagentStatusLineEndpoint
      ? {
          type: 'command' as const,
          command: statusLineForwarderCommand(forwarderCommand.command, [
            ...forwarderCommand.args,
            CLAUDE_STATUS_LINE_FORWARDER_WORD,
            CLAUDE_STATUS_LINE_SUBAGENT,
          ]),
          padding: existingSubagentStatusLine?.padding,
          refreshInterval: existingSubagentStatusLine?.refreshInterval,
          hideVimModeIndicator: existingSubagentStatusLine?.hideVimModeIndicator,
        }
      : undefined;
    // The flag turns it on as well, but only a setting can be read in the session (`launch/session-mod.ts`).
    const ultracode = options.effort === 'ultracode' ? true : options.ultracode;
    const settings = {
      ...generateHookSettings({
        endpoint: options.endpoint,
        tokenEnvVar: options.tokenEnvVar,
        forwarder: forwarderCommand,
        ...(hookSpool === undefined ? {} : { hookSpool }),
        ...(options.fileChangeMatcher !== undefined ? { matchers: { FileChanged: options.fileChangeMatcher } } : {}),
        statusLine,
        subagentStatusLine,
      }),
      // A person's allow-list would block the managed HTTP hooks, or strip their bearer (probed
      // 2.1.283 and 2.1.308: F09, F10). These settings rank above the person's layers, so each list is restated
      // with the bridge's entry added (F11): every HTTP hook of theirs is allowed and interpolated as before.
      ...(hookSwitches.allowedHttpHookUrls
        ? { allowedHttpHookUrls: [...hookSwitches.allowedHttpHookUrls, `${new URL(options.endpoint).origin}/*`] }
        : {}),
      ...(hookSwitches.httpHookAllowedEnvVars
        ? { httpHookAllowedEnvVars: [...hookSwitches.httpHookAllowedEnvVars, options.tokenEnvVar] }
        : {}),
      ...(ultracode === undefined ? {} : { ultracode }),
    };
    if (forwarderPath !== undefined) await writeFile(forwarderPath, CLAUDE_FORWARDER_SOURCE, 'utf8');
    await writeFile(settingsPath, JSON.stringify(settings, null, 2), 'utf8');
    const preparedBriefing = await prepareClaudeBriefing(briefing, dir, briefingFiles);
    // What Claude Code itself reads of the environment, before this launch's own channels are added to it.
    const env = {
      ...(options.env ?? {}),
      ...preparedBriefing.env,
      ...(claudeConfigDir ? { CLAUDE_CONFIG_DIR: claudeConfigDir } : {}),
    };
    const { sessionMod: mod } = options;
    const modFolder = join(dir, `${sessionId}.session-mod`);
    const sessionMod =
      mod !== undefined &&
      (await stageClaudeSessionMod({
        directory: modFolder,
        endpoint: mod.endpoint,
        run: (args) => mod.run(executable, args, env),
      }))
        ? modFolder
        : undefined;

    // --resume and --session-id are mutually exclusive: resume continues an
    // existing id, so passing --session-id would fight it. --settings composes
    // with both (the hook bridge attaches to resumed sessions too — probed §6).
    const args = options.resumeInvocation
      ? [...options.resumeInvocation]
      : options.resume
        ? ['--resume', sessionId]
        : ['--session-id', sessionId];
    if (options.title !== undefined) args.push('--name', options.title);
    if (options.model !== undefined) args.push('--model', options.model);
    if (options.effort !== undefined) args.push('--effort', options.effort);
    if (options.settingSources !== undefined) {
      args.push('--setting-sources', options.settingSources.join(','));
    }
    if (sessionMod !== undefined) args.push('--plugin-dir', sessionMod);
    args.push('--settings', settingsPath);
    if (options.permissionMode !== null) args.push('--permission-mode', options.permissionMode ?? 'default');
    args.push(...(options.carriedArgs ?? []), ...preparedBriefing.args);
    if (options.prompt !== undefined && options.prompt.length > 0) args.push('--', ...options.prompt);

    return {
      sessionId,
      command: runner && scriptExecutable ? runner.command : executable,
      args: runner && scriptExecutable ? [...runner.args, executable, ...args] : args,
      cwd: options.cwd,
      env: {
        ...env,
        [options.tokenEnvVar]: options.token,
        ...(options.otelLogsEndpoint
          ? {
              CLAUDE_CODE_ENABLE_TELEMETRY: '1',
              OTEL_LOGS_EXPORTER: 'otlp',
              OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
              OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: options.otelLogsEndpoint,
              OTEL_EXPORTER_OTLP_LOGS_HEADERS: `Authorization=Bearer%20${encodeURIComponent(options.token)}`,
              OTEL_LOGS_EXPORT_INTERVAL: '1000',
            }
          : {}),
        // What the runner needs to run a script (Electron as Node), wherever it runs one.
        ...runner?.env,
        ...(options.statusLineEndpoint
          ? {
              PUPPETEER_STATUSLINE_ENDPOINT: options.statusLineEndpoint,
              PUPPETEER_STATUSLINE_DELEGATE: existingStatusLine?.command ?? '',
            }
          : {}),
        ...(options.subagentStatusLineEndpoint
          ? {
              PUPPETEER_SUBAGENT_STATUSLINE_ENDPOINT: options.subagentStatusLineEndpoint,
              PUPPETEER_SUBAGENT_STATUSLINE_DELEGATE: existingSubagentStatusLine?.command ?? '',
            }
          : {}),
        ...(statusLinesWired ? { PUPPETEER_STATUSLINE_TOKEN_ENV_VAR: options.tokenEnvVar } : {}),
      },
      settingsPath,
      forwarderPath,
      ...(hookSpool === undefined ? {} : { hookSpool }),
      ...(sessionMod === undefined ? {} : { sessionMod }),
      filesToCleanup: [
        settingsPath,
        ...(forwarderPath === undefined ? [] : [forwarderPath]),
        ...(hookSpool === undefined ? [] : [hookSpool]),
        ...(sessionMod === undefined ? [] : [sessionMod]),
        ...briefingFiles,
        ...(ownsDir ? [dir] : []),
      ],
      ...(settled.withheld.length > 0 ? { briefingWithheld: settled.withheld } : {}),
    };
  } catch (error) {
    for (const path of ownsDir ? [dir] : briefingFiles)
      await rm(path, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

/** Remove the session's generated files; tolerant of already-gone paths. */
export async function cleanupClaudeSession(prepared: PreparedClaudeSession): Promise<void> {
  for (const path of prepared.filesToCleanup) {
    await rm(path, { recursive: true, force: true });
  }
}
