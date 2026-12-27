import {
  pickAgentBriefing,
  settleAgentBriefing,
  validateAgentBriefing,
  withholdUntilAccepted,
  type AgentBriefingRefusalPolicy,
  type AgentBriefingSettlement,
  type AgentRunBriefing,
} from '@vibefield/puppeteer-core';
import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import type {
  AgentNativeInvocation,
  AgentNativeInvocationResolution,
  AgentProfile,
  AgentProviderDescriptor,
  ProfileService,
} from '@vibefield/puppeteer-core';
import type { AgentProvider } from '@vibefield/puppeteer-runtime';
import {
  ACP_BRIEFING_CAPABILITIES,
  createAcpModelService,
  createAcpSession,
  type AcpConnector,
} from '@vibefield/puppeteer-adapter-acp';
import {
  captureAntigravityContinuationState,
  createAntigravityAccountUsageService,
  createAntigravityDistributionService,
  createAntigravityExtensionService,
  createAntigravityProfileService,
  createAntigravityModelService,
  createAntigravityTuiSession,
  normalizeAntigravityNativeInvocation,
  prepareAntigravityTuiSession,
  restoreAntigravityContinuationState,
  type AntigravityNativeInvocationOptions,
  type CreateAntigravityTuiSessionOptions,
} from '@vibefield/puppeteer-adapter-antigravity';
import {
  CLAUDE_BRIEFING_CAPABILITIES,
  CLAUDE_INVOCATION_ENVIRONMENT,
  claudeConfigRoot,
  createClaudeAccountUsageService,
  createClaudeDistributionService,
  createClaudeExtensionService,
  createClaudeLaunchPreflight,
  createClaudeProfileService,
  createClaudeModelService,
  captureClaudeContinuationState,
  attachClaudeTuiSession,
  createClaudeSession,
  defaultClaudeExec,
  identifyClaudeExecutable,
  normalizeClaudeNativeInvocation,
  preflightClaudeLaunch,
  prepareClaudeTuiSession,
  restoreClaudeContinuationState,
  type ClaudeAccountUsageSink,
  type ClaudeLaunchPreflight,
  type ClaudeNativeInvocationOptions,
} from '@vibefield/puppeteer-adapter-claude';
import {
  CODEX_BRIEFING_CAPABILITIES,
  CODEX_VOICE_SINCE,
  createCodexAccountUsageService,
  createCodexDistributionService,
  createCodexExtensionService,
  createCodexProfileService,
  createCodexModelService,
  captureCodexContinuationState,
  createCodexTuiSession,
  normalizeCodexNativeInvocation,
  prepareCodexTuiSession,
  prewarmCodex,
  restoreCodexContinuationState,
  type CodexNativeInvocationOptions,
} from '@vibefield/puppeteer-adapter-codex';
import {
  captureCopilotContinuationState,
  createCopilotDistributionService,
  createCopilotProfileService,
  createCopilotModelService,
  createCopilotTuiSession,
  normalizeCopilotNativeInvocation,
  prepareCopilotTuiSession,
  restoreCopilotContinuationState,
  type CopilotNativeInvocationOptions,
  type CreateCopilotTuiSessionOptions,
} from '@vibefield/puppeteer-adapter-copilot';
import {
  GROK_BRIEFING_CAPABILITIES,
  captureGrokContinuationState,
  createGrokDistributionService,
  createGrokExtensionService,
  createGrokProfileService,
  createGrokModelService,
  createGrokAccountUsageService,
  createGrokBackend,
  normalizeGrokNativeInvocation,
  restoreGrokContinuationState,
  type GrokBackend,
  type GrokNativeInvocationOptions,
} from '@vibefield/puppeteer-adapter-grok';
import {
  captureKimiContinuationState,
  createKimiAccountUsageService,
  createKimiDistributionService,
  createKimiExtensionService,
  createKimiProfileService,
  createKimiModelService,
  createKimiTuiSession,
  normalizeKimiNativeInvocation,
  prepareKimiTuiSession,
  restoreKimiContinuationState,
  type CreateKimiTuiSessionOptions,
  type KimiNativeInvocationOptions,
} from '@vibefield/puppeteer-adapter-kimi';
import {
  captureOpenCodeContinuationState,
  createOpenCodeDistributionService,
  createOpenCodeExtensionService,
  createOpenCodeProfileService,
  createOpenCodeModelService,
  createOpenCodeTuiSession,
  normalizeOpenCodeNativeInvocation,
  prepareOpenCodeTuiSession,
  restoreOpenCodeContinuationState,
  type CreateOpenCodeTuiSessionOptions,
  type OpenCodeNativeInvocationOptions,
} from '@vibefield/puppeteer-adapter-opencode';
import {
  captureHermesContinuationState,
  createHermesDistributionService,
  createHermesExtensionService,
  createHermesProfileService,
  createHermesModelService,
  createHermesTuiSession,
  normalizeHermesNativeInvocation,
  prepareHermesTuiSession,
  restoreHermesContinuationState,
  type CreateHermesTuiSessionOptions,
  type HermesNativeInvocationOptions,
} from '@vibefield/puppeteer-adapter-hermes';
import {
  capturePiContinuationState,
  createPiDistributionService,
  createPiExtensionService,
  createPiProfileService,
  createPiModelService,
  createPiTuiSession,
  normalizePiNativeInvocation,
  preparePiTuiSession,
  restorePiContinuationState,
  type CreatePiTuiSessionOptions,
  type PiNativeInvocationOptions,
} from '@vibefield/puppeteer-adapter-pi';
import type {
  AcpAgentOptions,
  AntigravityAgentOptions,
  BuiltinAgentKind,
  BuiltinExecutableAgentKind,
  ClaudeAgentOptions,
  CodexAgentOptions,
  CopilotAgentOptions,
  GrokAgentOptions,
  KimiAgentOptions,
  OpenCodeAgentOptions,
  PiAgentOptions,
  HermesAgentOptions,
} from './types.js';
import { sessionAccount } from './session-account.js';

type ClaudeProviderOptions = ClaudeAgentOptions & ClaudeNativeInvocationOptions;
type CodexProviderOptions = CodexAgentOptions & CodexNativeInvocationOptions;
type GrokProviderOptions = GrokAgentOptions & GrokNativeInvocationOptions;
type KimiProviderOptions = KimiAgentOptions &
  KimiNativeInvocationOptions &
  Pick<CreateKimiTuiSessionOptions, 'pollIntervalMs' | 'maxReplayBytes'>;
type OpenCodeProviderOptions = OpenCodeAgentOptions &
  OpenCodeNativeInvocationOptions &
  Pick<CreateOpenCodeTuiSessionOptions, 'backendStartupTimeoutMs' | 'backendShutdownTimeoutMs' | 'reconnectDelayMs'>;
type HermesProviderOptions = HermesAgentOptions &
  HermesNativeInvocationOptions &
  Pick<CreateHermesTuiSessionOptions, 'executable' | 'python' | 'env' | 'gatewayUrl' | 'gatewayToken'>;
type AntigravityProviderOptions = AntigravityAgentOptions &
  AntigravityNativeInvocationOptions &
  Pick<CreateAntigravityTuiSessionOptions, 'pollIntervalMs' | 'maxReplayBytes' | 'promptConfirmationTimeoutMs'>;
type CopilotProviderOptions = CopilotAgentOptions &
  CopilotNativeInvocationOptions &
  Pick<CreateCopilotTuiSessionOptions, 'pollIntervalMs' | 'maxReplayBytes' | 'promptConfirmationTimeoutMs'>;
type PiProviderOptions = PiAgentOptions &
  PiNativeInvocationOptions &
  Pick<CreatePiTuiSessionOptions, 'pollIntervalMs' | 'maxReplayBytes'>;

export interface BuiltinProviderOptions {
  executables?: Partial<Record<BuiltinExecutableAgentKind, string>> | undefined;
  /** Generic executable used only when an opaque continuation records an Imposter implementation. */
  imposterExecutable?: string | undefined;
  /** Default connector for generic ACP sessions; individual sessions may override it. */
  acpConnector?: AcpConnector | undefined;
  /**
   * The home directory native-default roots hang off, for the services that
   * read them (profiles and extensions); the process home when absent. A host's
   * tests pass a temporary one, so no inventory of the native set reads the
   * real home.
   */
  home?: string | undefined;
  /**
   * The environment every service here reads and hands the vendor programs it
   * runs for a lookup (a version, a sign-in, usage, models, extensions, Claude's
   * launch preflight, Codex's prewarm), in place of this process's own. A host
   * whose own environment holds what an agent must not reach names the one it
   * means. Absent, the services read and hand this process's, as before.
   */
  serviceEnvironment?: Readonly<Record<string, string>> | undefined;
}

const BUILTIN_PROVIDER_DESCRIPTORS = {
  claude: { id: 'claude', label: 'Claude', briefing: CLAUDE_BRIEFING_CAPABILITIES },
  codex: {
    id: 'codex',
    label: 'Codex',
    briefing: CODEX_BRIEFING_CAPABILITIES,
    voiceSince: `0.${CODEX_VOICE_SINCE}.0`,
  },
  acp: { id: 'acp', label: 'ACP', briefing: ACP_BRIEFING_CAPABILITIES },
  grok: { id: 'grok', label: 'Grok', briefing: GROK_BRIEFING_CAPABILITIES },
  kimi: { id: 'kimi', label: 'Kimi' },
  opencode: { id: 'opencode', label: 'OpenCode' },
  hermes: { id: 'hermes', label: 'Hermes' },
  antigravity: { id: 'antigravity', label: 'Antigravity' },
  copilot: { id: 'copilot', label: 'GitHub Copilot' },
  pi: { id: 'pi', label: 'Pi' },
} as const satisfies Record<BuiltinAgentKind, AgentProviderDescriptor>;

/**
 * Whether a run owns the agent's data root: a profile that binds an environment of its own (a managed profile's root,
 * which only its runs write). A run under a person's own root, the native default with nothing to bind, never does.
 * An adapter that binds a fresh run by discovery reads it to decide what it may take for the run's own session.
 */
function ownsRoot(profile: AgentProfile | undefined, profiles: ProfileService): boolean {
  return profile !== undefined && Object.keys(profiles.bindingEnvironment(profile)).length > 0;
}

/**
 * A selected profile binds exactly like a shell-forwarded launch: the adapter's
 * own native-invocation normalizer turns the binding variables into native
 * options, so this composition root never learns which variable a provider
 * uses or how it maps to a launch option.
 */
function withProfileBinding<
  Options extends { env?: Record<string, string> | undefined; appServerEnv?: Record<string, string> | undefined },
  Bound extends Partial<Options>,
>(
  providerId: string,
  cwd: string,
  profile: AgentProfile | undefined,
  profiles: ProfileService,
  normalize: (invocation: AgentNativeInvocation) => AgentNativeInvocationResolution<Bound>,
  launch: Options | undefined,
): Options | undefined {
  if (!profile) return launch;
  const environment = profiles.bindingEnvironment(profile);
  if (Object.keys(environment).length === 0) return launch;
  const resolution = normalize({ providerId, cwd, argv: [], environment, implementation: { kind: 'native' } });
  if (resolution.status === 'passthrough') {
    // An empty argv is the bare session. A normalizer that calls it anything else is wrong about its own CLI.
    throw new Error(
      `profile ${profile.id} cannot bind ${providerId}: the adapter's normalizer calls an empty argv a ${resolution.kind} passthrough (${resolution.reason}), which is an adapter bug`,
    );
  }
  if (resolution.status !== 'accepted') {
    throw new Error(`profile ${profile.id} cannot bind ${providerId}: ${resolution.reason}`);
  }
  const bound: Partial<Options> = resolution.options ?? {};
  return {
    ...launch,
    ...bound,
    ...(launch?.env || bound.env ? { env: { ...launch?.env, ...bound.env } } : {}),
    ...(launch?.appServerEnv || bound.appServerEnv
      ? { appServerEnv: { ...launch?.appServerEnv, ...bound.appServerEnv } }
      : {}),
  } as Options;
}

/**
 * A host's launch values (RFC 006 C2: the keys of MCP servers the agent's
 * settings name as variables) beneath a launch's own variables, in each
 * environment the provider starts a process with for the run: the terminal's,
 * or the helper's that runs the agent's MCP servers (Codex's app-server,
 * Grok's leader). The profile binding and the adapter's own variables win.
 * Only a created session takes them: a prepared recipe goes back to its
 * caller, and an attach starts nothing.
 */
function withLaunchEnvironment<
  Options extends { env?: Record<string, string> | undefined; appServerEnv?: Record<string, string> | undefined },
>(
  launch: Options | undefined,
  environment: Readonly<Record<string, string>> | undefined,
  into: ReadonlyArray<'env' | 'appServerEnv'>,
): Options | undefined {
  if (environment === undefined || Object.keys(environment).length === 0) return launch;
  const next: Options = { ...launch } as Options;
  for (const key of into) next[key] = { ...environment, ...launch?.[key] } as Options[typeof key];
  return next;
}

/**
 * Construct the built-in providers. All CLI-specific recipes and shared service
 * lifetimes terminate here; callers only see AgentProvider/AgentRuntime.
 */
export function createBuiltinProviders(options: BuiltinProviderOptions = {}): AgentProvider[] {
  const { executables = {}, acpConnector } = options;
  const homeOption = options.home === undefined ? {} : { home: options.home };
  // One environment for every service, when the host names one; each service hands it on as its whole environment.
  const serviceEnvironment = options.serviceEnvironment;
  const envOption = serviceEnvironment === undefined ? {} : { env: serviceEnvironment };
  // A distribution that took `env` before reads it; `inheritEnvironment: false` makes it the version run's whole one.
  const distributionOption =
    serviceEnvironment === undefined ? {} : { env: serviceEnvironment, inheritEnvironment: false as const };
  // Codex's profiles, extensions, usage read and prewarm take `env` as an overlay unless told not to inherit.
  const codexEnvironment = (binding: Record<string, string> = {}) =>
    serviceEnvironment === undefined
      ? {}
      : { env: { ...serviceEnvironment, ...binding }, inheritEnvironment: false as const };
  // Claude's launch preflight runs `claude --version` and `--help`: under a named environment, on an exec with it.
  const claudePreflight: ClaudeLaunchPreflight | undefined =
    serviceEnvironment === undefined
      ? undefined
      : createClaudeLaunchPreflight((file, args) => defaultClaudeExec(file, args, { env: serviceEnvironment }), {
          identify: (executable) => identifyClaudeExecutable(executable, serviceEnvironment),
        });
  // Under a named environment, that preflight, and whatever else Claude Code is run for beside a launch.
  const claudeBesideLaunch = claudePreflight === undefined ? {} : { preflight: claudePreflight, serviceEnvironment };
  const resolved = {
    claude: executables.claude ?? process.env.PUPPETEER_CLAUDE_BIN,
    codex: executables.codex ?? process.env.PUPPETEER_CODEX_BIN,
    grok: executables.grok ?? process.env.PUPPETEER_GROK_BIN,
    kimi: executables.kimi ?? process.env.PUPPETEER_KIMI_BIN,
    opencode: executables.opencode ?? process.env.PUPPETEER_OPENCODE_BIN,
    hermes: executables.hermes ?? process.env.PUPPETEER_HERMES_BIN,
    antigravity: executables.antigravity ?? process.env.PUPPETEER_ANTIGRAVITY_BIN,
    copilot: executables.copilot ?? process.env.PUPPETEER_COPILOT_BIN,
    pi: executables.pi ?? process.env.PUPPETEER_PI_BIN,
  };
  const chosen = (executable: string | undefined): { executable?: string } =>
    executable === undefined ? {} : { executable };
  // Provider-scoped capabilities live for the composition's lifetime, like account usage.
  // Profile services get the same executable the launch uses: a login, an identity
  // read or a sign-out must reach the install the host chose, not whatever PATH holds.
  const services = {
    claude: {
      distribution: createClaudeDistributionService({ executable: resolved.claude, ...distributionOption }),
      profiles: createClaudeProfileService({ ...chosen(resolved.claude), ...homeOption, ...envOption }),
      extensions: createClaudeExtensionService({ ...chosen(resolved.claude), ...homeOption, ...envOption }),
    },
    codex: {
      distribution: createCodexDistributionService({ executable: resolved.codex, ...distributionOption }),
      profiles: createCodexProfileService({ ...chosen(resolved.codex), ...homeOption, ...codexEnvironment() }),
      extensions: createCodexExtensionService({ ...chosen(resolved.codex), ...homeOption, ...codexEnvironment() }),
    },
    grok: {
      distribution: createGrokDistributionService({ executable: resolved.grok, ...envOption }),
      profiles: createGrokProfileService({ ...chosen(resolved.grok), ...homeOption, ...envOption }),
      extensions: createGrokExtensionService({ ...chosen(resolved.grok), ...homeOption, ...envOption }),
    },
    kimi: {
      distribution: createKimiDistributionService({ executable: resolved.kimi, ...envOption }),
      profiles: createKimiProfileService({ ...chosen(resolved.kimi), ...homeOption, ...envOption }),
      extensions: createKimiExtensionService({ ...homeOption, ...envOption }),
    },
    opencode: {
      distribution: createOpenCodeDistributionService({ executable: resolved.opencode, ...distributionOption }),
      profiles: createOpenCodeProfileService({ ...chosen(resolved.opencode), ...homeOption, ...envOption }),
      extensions: createOpenCodeExtensionService({ ...chosen(resolved.opencode), ...homeOption, ...envOption }),
    },
    hermes: {
      distribution: createHermesDistributionService({ executable: resolved.hermes, ...envOption }),
      profiles: createHermesProfileService({ ...chosen(resolved.hermes), ...homeOption, ...envOption }),
      extensions: createHermesExtensionService({ ...chosen(resolved.hermes), ...homeOption, ...envOption }),
    },
    antigravity: {
      distribution: createAntigravityDistributionService({ executable: resolved.antigravity, ...distributionOption }),
      profiles: createAntigravityProfileService({ ...chosen(resolved.antigravity), ...homeOption, ...envOption }),
      extensions: createAntigravityExtensionService({ ...chosen(resolved.antigravity), ...homeOption, ...envOption }),
    },
    copilot: {
      distribution: createCopilotDistributionService({ executable: resolved.copilot, ...distributionOption }),
      profiles: createCopilotProfileService({ ...chosen(resolved.copilot), ...homeOption, ...envOption }),
    },
    pi: {
      distribution: createPiDistributionService({ executable: resolved.pi, ...envOption }),
      profiles: createPiProfileService({ ...chosen(resolved.pi), ...homeOption, ...envOption }),
      extensions: createPiExtensionService({ ...chosen(resolved.pi), ...homeOption, ...envOption }),
    },
  };
  // Use the same profile-bound paths for preparation, creation and continuation capture.
  const piLaunchFor = (cwd: string, profile: AgentProfile | undefined, agentOptions: unknown) =>
    withProfileBinding(
      'pi',
      cwd,
      profile,
      services.pi.profiles,
      normalizePiNativeInvocation,
      agentOptions as PiProviderOptions | undefined,
    );
  const claudeLaunchFor = async (
    resume: string | undefined,
    title: string | undefined,
    launch: ClaudeProviderOptions | undefined,
    asked: AgentRunBriefing,
    refusal?: AgentBriefingRefusalPolicy,
  ): Promise<{ executable: string; providerVersion?: string; settled: AgentBriefingSettlement }> => {
    const executable = launch?.executable ?? resolved.claude ?? 'claude';
    // The unified Imposter selects its vendor outside Claude's argv surface,
    // so probing an unselected `ai` entry point would fail before the owning
    // launcher can add that selection. Other custom paths still get probed.
    if (/^ai(?:\.(?:mjs|cjs|js|ts|exe))?$/i.test(basename(executable))) {
      return { executable, settled: settleAgentBriefing(asked, undefined, 'Claude imposter', refusal) };
    }
    const { result: detection, settled } = await withholdUntilAccepted(
      { briefing: pickAgentBriefing(asked), withheld: [] },
      refusal,
      (briefing) =>
        (claudePreflight ?? preflightClaudeLaunch)({
          executable,
          freshSession: resume === undefined && launch?.resumeInvocation === undefined,
          resume: resume !== undefined,
          title: title !== undefined,
          model: launch?.model !== undefined,
          effort: launch?.effort !== undefined,
          settingSources: launch?.settingSources !== undefined,
          mcpServers: briefing.mcpServers !== undefined,
          allowTools: briefing.allowTools !== undefined && briefing.allowTools.length > 0,
          instructions: briefing.instructions !== undefined,
        }),
    );
    return {
      executable: detection.executable,
      ...(detection.version ? { providerVersion: detection.version } : {}),
      settled,
    };
  };
  // One Claude usage service for the composition: each session's status line reaches its listeners, stamped with the
  // registered account the session's root names (session-account.ts). A root no registered account names (a typed
  // root, an imposter) is handed no sink: the registry is the account authority, so its quota is shown nowhere. Its
  // renewal of an aged sign-in starts the same Claude Code the launches use.
  const claudeAccountUsage = createClaudeAccountUsageService({ ...envOption, ...chosen(resolved.claude) });
  const claudeAccountUsageSink = (
    cwd: string,
    profile: AgentProfile | undefined,
    launch: ClaudeProviderOptions | undefined,
  ): ClaudeAccountUsageSink | undefined => {
    const account = sessionAccount({
      root: claudeConfigRoot({ cwd, configDir: launch?.configDir, env: launch?.env }),
      profile,
      profiles: services.claude.profiles,
      env: launch?.env,
    });
    if (!account) return undefined;
    return {
      observeStatusLine: (payload, receivedAt) => claudeAccountUsage.observeStatusLine(account, payload, receivedAt),
    };
  };
  const grokBackends = new Map<string, GrokBackend>();
  const grokBackendFor = (
    launch: GrokProviderOptions | undefined,
    host: Parameters<typeof createGrokBackend>[0]['host'],
  ) => {
    const executable = launch?.executable ?? resolved.grok;
    const appServerEnv = launch?.appServerEnv;
    // a digest: the environment may carry a host's launch values, which no key repeats
    const key = createHash('sha256')
      .update(
        JSON.stringify([executable ?? null, Object.entries(appServerEnv ?? {}).sort(([a], [b]) => a.localeCompare(b))]),
      )
      .digest('hex');
    let backend = grokBackends.get(key);
    if (!backend) {
      backend = createGrokBackend({
        executable,
        host,
        ...(appServerEnv ? { appServerEnv } : {}),
      });
      grokBackends.set(key, backend);
    }
    return backend;
  };

  const providers: AgentProvider[] = [
    {
      descriptor: BUILTIN_PROVIDER_DESCRIPTORS.claude,
      executionMode: 'native-tui',
      distribution: services.claude.distribution,
      profiles: services.claude.profiles,
      models: createClaudeModelService({ ...chosen(resolved.claude), ...homeOption, ...envOption }),
      extensions: services.claude.extensions,
      accountUsage: claudeAccountUsage,
      launch: {
        provider: {
          ...BUILTIN_PROVIDER_DESCRIPTORS.claude,
          resume: true,
          historyKinds: ['claude-code'],
          nativeInvocation: {
            commands: [{ name: 'claude', executable: resolved.claude ?? 'claude' }],
            // The config root and every switch that stands for a flag: the session inherits them.
            environmentVariables: [...CLAUDE_INVOCATION_ENVIRONMENT],
            imposter: { state: 'isolated-root' },
            // The adapter reads Claude's own grammar: its `rejected` is always a session it cannot carry.
            classifies: true,
          },
        },
        normalizeInvocation: normalizeClaudeNativeInvocation,
        continuation: {
          capture: ({ agentOptions, cwd }) =>
            captureClaudeContinuationState(agentOptions as ClaudeProviderOptions | undefined, cwd),
          restore: (state) => restoreClaudeContinuationState(state, { imposterExecutable: options.imposterExecutable }),
        },
      },
      async createSession({
        cwd,
        resume,
        title,
        host,
        agentOptions,
        profile,
        ingress,
        environment,
        stagingDir,
        ...briefing
      }) {
        const launch = withLaunchEnvironment(
          withProfileBinding(
            'claude',
            cwd,
            profile,
            services.claude.profiles,
            normalizeClaudeNativeInvocation,
            agentOptions as ClaudeProviderOptions | undefined,
          ),
          environment,
          ['env'],
        );
        const { executable, providerVersion } = await claudeLaunchFor(resume, title, launch, briefing);
        return createClaudeSession({
          ...pickAgentBriefing(briefing),
          ...claudeBesideLaunch,
          cwd,
          resume,
          title,
          executable,
          env: launch?.env,
          providerVersion,
          permissionMode: launch?.permissionMode,
          model: launch?.model,
          effort: launch?.effort,
          ultracode: launch?.ultracode,
          settingSources: launch?.settingSources,
          configDir: launch?.configDir,
          fileChangeMatcher: launch?.fileChangeMatcher,
          resumeInvocation: launch?.resumeInvocation,
          onDiagnostic: launch?.onDiagnostic,
          observeSubagentStatus: true,
          ingress,
          forwarderRuntime: host.forwarderRuntime,
          stagingDir,
          accountUsage: claudeAccountUsageSink(cwd, profile, launch),
          ports: {
            spawn: (prepared) => host.spawnTerminal(prepared),
            automate: host.automateTerminal,
          },
        });
      },
      // Stable ingress, the restart half: a Claude that outlived its host keeps
      // posting to the bridge it was launched against; rebinding that ingress
      // and tailing the transcript by id is the whole re-attach. The profile
      // binding resolves the config root the same way a launch does.
      async attachSession({
        sessionId,
        runtimeSessionId,
        cwd,
        host,
        agentOptions,
        profile,
        ingress,
        replayAfter,
        attachRecord,
      }) {
        if (!ingress) {
          throw new Error('Claude attach needs the ingress the process was launched against');
        }
        const launch = withProfileBinding(
          'claude',
          cwd,
          profile,
          services.claude.profiles,
          normalizeClaudeNativeInvocation,
          agentOptions as ClaudeProviderOptions | undefined,
        );
        return attachClaudeTuiSession({
          sessionId,
          runtimeSessionId,
          cwd,
          ingress,
          env: launch?.env,
          permissionMode: launch?.permissionMode,
          model: launch?.model,
          effort: launch?.effort,
          configDir: launch?.configDir,
          onDiagnostic: launch?.onDiagnostic,
          observeSubagentStatus: true,
          accountUsage: claudeAccountUsageSink(cwd, profile, launch),
          automate: host.automateTerminal,
          ...(replayAfter === undefined ? {} : { replayAfter }),
          // The record the launch reported, which names the spool of starts no bridge took while the host was away.
          ...(attachRecord === undefined ? {} : { attachRecord }),
        });
      },
      async prepareSession({
        cwd,
        resume,
        title,
        host,
        agentOptions,
        profile,
        ingress,
        stagingDir,
        briefingRefusal,
        ...briefing
      }) {
        // A typed launch is prepared, never created. What the person typed is read from the
        // invocation's own options: the profile binding normalizes an empty argv of its own, which
        // binds the environment and says nothing of the argv.
        const typed = agentOptions as ClaudeProviderOptions | undefined;
        const launch = withProfileBinding(
          'claude',
          cwd,
          profile,
          services.claude.profiles,
          normalizeClaudeNativeInvocation,
          typed,
        );
        const sessionTitle = typed?.title ?? title;
        const { executable, providerVersion, settled } = await claudeLaunchFor(
          resume,
          sessionTitle,
          launch,
          briefing,
          briefingRefusal,
        );
        const prepared = await prepareClaudeTuiSession({
          ...settled.briefing,
          ...claudeBesideLaunch,
          ...(briefingRefusal === undefined ? {} : { briefingRefusal }),
          cwd,
          resume,
          title: sessionTitle,
          executable,
          env: launch?.env,
          providerVersion,
          permissionMode: typed?.typed === true ? (typed.permissionMode ?? null) : launch?.permissionMode,
          model: launch?.model,
          effort: launch?.effort,
          ultracode: launch?.ultracode,
          settingSources: launch?.settingSources,
          configDir: launch?.configDir,
          fileChangeMatcher: launch?.fileChangeMatcher,
          resumeInvocation: launch?.resumeInvocation,
          carriedArgs: typed?.carriedArgs,
          prompt: typed?.prompt,
          readsNoSettingsFiles: typed?.readsNoSettingsFiles,
          onDiagnostic: launch?.onDiagnostic,
          observeSubagentStatus: true,
          automate: host.automateTerminal,
          ingress,
          forwarderRuntime: host.forwarderRuntime,
          stagingDir,
          accountUsage: claudeAccountUsageSink(cwd, profile, launch),
        });
        const { command, args, cwd: launchCwd, env } = prepared.launch;
        const briefingWithheld = [...settled.withheld, ...(prepared.briefingWithheld ?? [])];
        return {
          sessionId: prepared.sessionId,
          launch: { command, args, cwd: launchCwd, env },
          ...(briefingWithheld.length > 0 ? { briefingWithheld } : {}),
          adopt: (runtimeSessionId) => prepared.adopt(runtimeSessionId),
          dispose: () => prepared.dispose(),
        };
      },
    },
    {
      descriptor: BUILTIN_PROVIDER_DESCRIPTORS.codex,
      executionMode: 'native-tui',
      distribution: services.codex.distribution,
      profiles: services.codex.profiles,
      models: createCodexModelService({ ...chosen(resolved.codex), ...homeOption, ...envOption }),
      extensions: services.codex.extensions,
      accountUsage: createCodexAccountUsageService({ executable: resolved.codex, ...codexEnvironment() }),
      prewarm: ({ profile, signal }) =>
        prewarmCodex({
          executable: resolved.codex,
          ...(serviceEnvironment === undefined
            ? profile
              ? { env: services.codex.profiles.bindingEnvironment(profile) }
              : {}
            : codexEnvironment(profile ? services.codex.profiles.bindingEnvironment(profile) : {})),
          signal,
        }),
      launch: {
        provider: {
          ...BUILTIN_PROVIDER_DESCRIPTORS.codex,
          resume: true,
          historyKinds: ['codex'],
          nativeInvocation: {
            commands: [{ name: 'codex', executable: resolved.codex ?? 'codex' }],
            environmentVariables: ['CODEX_HOME'],
            imposter: { state: 'isolated-root' },
            classifies: true,
          },
        },
        normalizeInvocation: normalizeCodexNativeInvocation,
        continuation: {
          capture: ({ agentOptions, cwd }) =>
            captureCodexContinuationState(agentOptions as CodexProviderOptions | undefined, cwd),
          restore: (state) => restoreCodexContinuationState(state, { imposterExecutable: options.imposterExecutable }),
        },
      },
      createSession: ({ cwd, resume, host, agentOptions, profile, environment, ingress, ...briefing }) => {
        const launch = withLaunchEnvironment(
          withProfileBinding(
            'codex',
            cwd,
            profile,
            services.codex.profiles,
            normalizeCodexNativeInvocation,
            agentOptions as CodexProviderOptions | undefined,
          ),
          environment,
          ['appServerEnv'],
        );
        return createCodexTuiSession({
          ...pickAgentBriefing(briefing),
          cwd,
          resume,
          executable: launch?.executable ?? resolved.codex,
          host,
          ingress,
          env: launch?.env,
          model: launch?.model,
          effort: launch?.effort,
          sandbox: launch?.sandbox,
          approvalPolicy: launch?.approvalPolicy,
          onApproval: launch?.onApproval,
          resumeInvocation: launch?.resumeInvocation,
          appServerEnv: launch?.appServerEnv,
          appServerArguments: launch?.appServerArguments,
          tuiArguments: launch?.tuiArguments,
          prompt: launch?.prompt,
        });
      },
      async prepareSession({ cwd, resume, host, agentOptions, profile, ingress, briefingRefusal, ...briefing }) {
        const own = agentOptions as CodexProviderOptions | undefined;
        const launch = withProfileBinding(
          'codex',
          cwd,
          profile,
          services.codex.profiles,
          normalizeCodexNativeInvocation,
          own,
        );
        return prepareCodexTuiSession({
          ...pickAgentBriefing(briefing),
          ...(briefingRefusal === undefined ? {} : { briefingRefusal }),
          cwd,
          resume,
          executable: launch?.executable ?? resolved.codex,
          host,
          ingress,
          env: launch?.env,
          model: launch?.model,
          effort: launch?.effort,
          sandbox: launch?.sandbox,
          approvalPolicy: launch?.approvalPolicy,
          // The launch's own word only: a profile binding normalizes an empty argv as
          // well, and must not start a host's own spawn from the configuration.
          permissionDefaults: own?.permissionDefaults,
          keepThreadCwd: own?.keepThreadCwd,
          onApproval: launch?.onApproval,
          resumeInvocation: launch?.resumeInvocation,
          appServerEnv: launch?.appServerEnv,
          appServerArguments: launch?.appServerArguments,
          tuiArguments: launch?.tuiArguments,
          prompt: launch?.prompt,
        });
      },
    },
    {
      descriptor: BUILTIN_PROVIDER_DESCRIPTORS.acp,
      models: createAcpModelService(),
      executionMode: 'acp',
      launch: { provider: { ...BUILTIN_PROVIDER_DESCRIPTORS.acp, resume: true } },
      createSession: ({ cwd, resume, agentOptions, ...briefing }) => {
        const launch = agentOptions as AcpAgentOptions | undefined;
        const connector = launch?.connector ?? acpConnector;
        if (!connector) {
          throw new Error('ACP sessions require agentOptions.connector or BuiltinProviderOptions.acpConnector');
        }
        return createAcpSession({
          ...pickAgentBriefing(briefing),
          cwd,
          resume,
          connector,
          clientCapabilities: launch?.clientCapabilities,
          onApproval: launch?.onApproval,
          onElicitation: launch?.onElicitation,
        });
      },
    },
    {
      descriptor: BUILTIN_PROVIDER_DESCRIPTORS.grok,
      executionMode: 'native-tui',
      distribution: services.grok.distribution,
      profiles: services.grok.profiles,
      models: createGrokModelService({ ...chosen(resolved.grok), ...homeOption, ...envOption }),
      extensions: services.grok.extensions,
      accountUsage: createGrokAccountUsageService({
        executable: resolved.grok,
        ...(serviceEnvironment === undefined ? {} : { ambient: serviceEnvironment }),
      }),
      launch: {
        provider: {
          ...BUILTIN_PROVIDER_DESCRIPTORS.grok,
          resume: true,
          historyKinds: ['grok'],
          nativeInvocation: {
            classifies: true,
            commands: [{ name: 'grok', executable: resolved.grok ?? 'grok' }],
            environmentVariables: ['GROK_HOME'],
            imposter: { state: 'isolated-root' },
          },
        },
        normalizeInvocation: normalizeGrokNativeInvocation,
        continuation: {
          capture: ({ agentOptions, cwd, host }) =>
            captureGrokContinuationState(agentOptions as GrokProviderOptions | undefined, cwd, host),
          restore: (state) => restoreGrokContinuationState(state, { imposterExecutable: options.imposterExecutable }),
        },
      },
      createSession: ({ cwd, resume, host, agentOptions, profile, environment, ingress, ...briefing }) => {
        const launch = withLaunchEnvironment(
          withProfileBinding(
            'grok',
            cwd,
            profile,
            services.grok.profiles,
            normalizeGrokNativeInvocation,
            agentOptions as GrokProviderOptions | undefined,
          ),
          environment,
          ['appServerEnv'],
        );
        return grokBackendFor(launch, host).createSession({
          ...pickAgentBriefing(briefing),
          cwd,
          resume,
          ingress,
          model: launch?.model,
          effort: launch?.effort,
          permissionMode: launch?.permissionMode,
          sandbox: launch?.sandbox,
          resumeLatest: launch?.resumeLatest,
          clientCapabilities: launch?.clientCapabilities,
          onApproval: launch?.onApproval,
          onElicitation: launch?.onElicitation,
        });
      },
      prepareSession: ({ cwd, resume, host, agentOptions, profile, ingress, briefingRefusal, ...briefing }) => {
        const launch = withProfileBinding(
          'grok',
          cwd,
          profile,
          services.grok.profiles,
          normalizeGrokNativeInvocation,
          agentOptions as GrokProviderOptions | undefined,
        );
        return grokBackendFor(launch, host).prepareSession({
          ...pickAgentBriefing(briefing),
          ...(briefingRefusal === undefined ? {} : { briefingRefusal }),
          cwd,
          resume,
          ingress,
          model: launch?.model,
          effort: launch?.effort,
          permissionMode: launch?.permissionMode,
          sandbox: launch?.sandbox,
          resumeLatest: launch?.resumeLatest,
          clientCapabilities: launch?.clientCapabilities,
          onApproval: launch?.onApproval,
          onElicitation: launch?.onElicitation,
        });
      },
      dispose() {
        for (const backend of grokBackends.values()) backend.dispose();
        grokBackends.clear();
      },
    },
    {
      descriptor: BUILTIN_PROVIDER_DESCRIPTORS.kimi,
      executionMode: 'native-tui',
      distribution: services.kimi.distribution,
      profiles: services.kimi.profiles,
      models: createKimiModelService({ ...chosen(resolved.kimi), ...homeOption, ...envOption }),
      extensions: services.kimi.extensions,
      accountUsage: createKimiAccountUsageService(envOption),
      launch: {
        provider: {
          ...BUILTIN_PROVIDER_DESCRIPTORS.kimi,
          resume: true,
          historyKinds: ['kimi-code'],
          nativeInvocation: {
            classifies: true,
            commands: [{ name: 'kimi', executable: resolved.kimi ?? 'kimi' }],
            environmentVariables: ['KIMI_CODE_HOME'],
            imposter: { state: 'isolated-root' },
          },
        },
        normalizeInvocation: normalizeKimiNativeInvocation,
        continuation: {
          capture: ({ agentOptions, cwd }) => {
            const launch = agentOptions as KimiProviderOptions | undefined;
            return captureKimiContinuationState(launch, cwd);
          },
          restore: (state) => restoreKimiContinuationState(state, { imposterExecutable: options.imposterExecutable }),
        },
      },
      createSession: ({ cwd, resume, host, agentOptions, profile, environment }) => {
        const launch = withLaunchEnvironment(
          withProfileBinding(
            'kimi',
            cwd,
            profile,
            services.kimi.profiles,
            normalizeKimiNativeInvocation,
            agentOptions as KimiProviderOptions | undefined,
          ),
          environment,
          ['env'],
        );
        return createKimiTuiSession({
          cwd,
          resume,
          host,
          executable: launch?.executable ?? resolved.kimi,
          env: launch?.env,
          kimiHome: launch?.kimiHome,
          model: launch?.model,
          permissionMode: launch?.permissionMode,
          plan: launch?.plan,
          agent: launch?.agent,
          agentFile: launch?.agentFile,
          ...(ownsRoot(profile, services.kimi.profiles) ? { ownedRoot: true } : {}),
          pollIntervalMs: launch?.pollIntervalMs,
          maxReplayBytes: launch?.maxReplayBytes,
          promptConfirmationTimeoutMs: launch?.promptConfirmationTimeoutMs,
        });
      },
      prepareSession: ({ cwd, resume, host, agentOptions, profile }) => {
        const launch = withProfileBinding(
          'kimi',
          cwd,
          profile,
          services.kimi.profiles,
          normalizeKimiNativeInvocation,
          agentOptions as KimiProviderOptions | undefined,
        );
        return prepareKimiTuiSession({
          cwd,
          resume,
          host,
          executable: launch?.executable ?? resolved.kimi,
          env: launch?.env,
          kimiHome: launch?.kimiHome,
          model: launch?.model,
          permissionMode: launch?.permissionMode,
          plan: launch?.plan,
          agent: launch?.agent,
          agentFile: launch?.agentFile,
          ...(ownsRoot(profile, services.kimi.profiles) ? { ownedRoot: true } : {}),
          pollIntervalMs: launch?.pollIntervalMs,
          maxReplayBytes: launch?.maxReplayBytes,
          promptConfirmationTimeoutMs: launch?.promptConfirmationTimeoutMs,
        });
      },
    },
    {
      descriptor: BUILTIN_PROVIDER_DESCRIPTORS.opencode,
      executionMode: 'native-tui',
      distribution: services.opencode.distribution,
      profiles: services.opencode.profiles,
      models: createOpenCodeModelService({ ...chosen(resolved.opencode), ...homeOption, ...envOption }),
      extensions: services.opencode.extensions,
      launch: {
        provider: {
          ...BUILTIN_PROVIDER_DESCRIPTORS.opencode,
          resume: true,
          historyKinds: ['opencode'],
          nativeInvocation: {
            classifies: true,
            commands: [{ name: 'opencode', executable: resolved.opencode ?? 'opencode' }],
            environmentVariables: ['XDG_DATA_HOME'],
            imposter: { state: 'isolated-root' },
          },
        },
        normalizeInvocation: normalizeOpenCodeNativeInvocation,
        continuation: {
          capture: ({ agentOptions, cwd }) =>
            captureOpenCodeContinuationState(agentOptions as OpenCodeProviderOptions | undefined, cwd),
          restore: (state) =>
            restoreOpenCodeContinuationState(state, { imposterExecutable: options.imposterExecutable }),
        },
      },
      createSession: ({ cwd, resume, title, host, agentOptions, profile, environment }) => {
        const launch = withLaunchEnvironment(
          withProfileBinding(
            'opencode',
            cwd,
            profile,
            services.opencode.profiles,
            normalizeOpenCodeNativeInvocation,
            agentOptions as OpenCodeProviderOptions | undefined,
          ),
          environment,
          ['env'],
        );
        return createOpenCodeTuiSession({
          cwd,
          resume,
          title,
          host,
          executable: launch?.executable ?? resolved.opencode,
          experimentalV2DataHome: launch?.experimentalV2DataHome,
          env: launch?.env,
          agent: launch?.agent,
          model: launch?.model,
          permission: launch?.permission,
          contextWindowCapacityTokens: launch?.contextWindowCapacityTokens,
          promptConfirmationTimeoutMs: launch?.promptConfirmationTimeoutMs,
          backendStartupTimeoutMs: launch?.backendStartupTimeoutMs,
          backendShutdownTimeoutMs: launch?.backendShutdownTimeoutMs,
          reconnectDelayMs: launch?.reconnectDelayMs,
        });
      },
      prepareSession: ({ cwd, resume, title, host, agentOptions, profile }) => {
        const launch = withProfileBinding(
          'opencode',
          cwd,
          profile,
          services.opencode.profiles,
          normalizeOpenCodeNativeInvocation,
          agentOptions as OpenCodeProviderOptions | undefined,
        );
        return prepareOpenCodeTuiSession({
          cwd,
          resume,
          title,
          host,
          executable: launch?.executable ?? resolved.opencode,
          experimentalV2DataHome: launch?.experimentalV2DataHome,
          env: launch?.env,
          agent: launch?.agent,
          model: launch?.model,
          permission: launch?.permission,
          contextWindowCapacityTokens: launch?.contextWindowCapacityTokens,
          promptConfirmationTimeoutMs: launch?.promptConfirmationTimeoutMs,
          backendStartupTimeoutMs: launch?.backendStartupTimeoutMs,
          backendShutdownTimeoutMs: launch?.backendShutdownTimeoutMs,
          reconnectDelayMs: launch?.reconnectDelayMs,
        });
      },
    },
    {
      descriptor: BUILTIN_PROVIDER_DESCRIPTORS.antigravity,
      executionMode: 'native-tui',
      distribution: services.antigravity.distribution,
      profiles: services.antigravity.profiles,
      models: createAntigravityModelService({ ...chosen(resolved.antigravity), ...homeOption, ...envOption }),
      extensions: services.antigravity.extensions,
      accountUsage: createAntigravityAccountUsageService({ executable: resolved.antigravity, ...envOption }),
      launch: {
        provider: {
          ...BUILTIN_PROVIDER_DESCRIPTORS.antigravity,
          resume: true,
          historyKinds: ['antigravity'],
          nativeInvocation: {
            classifies: true,
            commands: [
              { name: 'agy', executable: resolved.antigravity ?? 'agy' },
              { name: 'antigravity', executable: resolved.antigravity ?? 'agy' },
            ],
            environmentVariables: ['PUPPETEER_ANTIGRAVITY_HOME', 'PUPPETEER_ANTIGRAVITY_DATA_ROOT'],
            imposter: { state: 'isolated-root' },
          },
        },
        normalizeInvocation: normalizeAntigravityNativeInvocation,
        continuation: {
          capture: ({ agentOptions, cwd }) =>
            captureAntigravityContinuationState(agentOptions as AntigravityProviderOptions | undefined, cwd),
          restore: (state) =>
            restoreAntigravityContinuationState(state, { imposterExecutable: options.imposterExecutable }),
        },
      },
      createSession: ({ cwd, resume, host, agentOptions, profile, environment }) => {
        const launch = withLaunchEnvironment(
          withProfileBinding(
            'antigravity',
            cwd,
            profile,
            services.antigravity.profiles,
            normalizeAntigravityNativeInvocation,
            agentOptions as AntigravityProviderOptions | undefined,
          ),
          environment,
          ['env'],
        );
        return createAntigravityTuiSession({
          cwd,
          resume,
          host,
          executable: launch?.executable ?? resolved.antigravity,
          env: launch?.env,
          antigravityHome: launch?.antigravityHome,
          dataRoot: launch?.dataRoot,
          model: launch?.model,
          effort: launch?.effort,
          mode: launch?.mode,
          skipPermissions: launch?.skipPermissions,
          sandbox: launch?.sandbox,
          agent: launch?.agent,
          project: launch?.project,
          addDirs: launch?.addDirs,
          ...(ownsRoot(profile, services.antigravity.profiles) ? { ownedRoot: true } : {}),
          pollIntervalMs: launch?.pollIntervalMs,
          maxReplayBytes: launch?.maxReplayBytes,
          promptConfirmationTimeoutMs: launch?.promptConfirmationTimeoutMs,
        });
      },
      prepareSession: ({ cwd, resume, host, agentOptions, profile }) => {
        const launch = withProfileBinding(
          'antigravity',
          cwd,
          profile,
          services.antigravity.profiles,
          normalizeAntigravityNativeInvocation,
          agentOptions as AntigravityProviderOptions | undefined,
        );
        return prepareAntigravityTuiSession({
          cwd,
          resume,
          host,
          executable: launch?.executable ?? resolved.antigravity,
          env: launch?.env,
          antigravityHome: launch?.antigravityHome,
          dataRoot: launch?.dataRoot,
          model: launch?.model,
          effort: launch?.effort,
          mode: launch?.mode,
          skipPermissions: launch?.skipPermissions,
          sandbox: launch?.sandbox,
          agent: launch?.agent,
          project: launch?.project,
          addDirs: launch?.addDirs,
          ...(ownsRoot(profile, services.antigravity.profiles) ? { ownedRoot: true } : {}),
          pollIntervalMs: launch?.pollIntervalMs,
          maxReplayBytes: launch?.maxReplayBytes,
          promptConfirmationTimeoutMs: launch?.promptConfirmationTimeoutMs,
        });
      },
    },
    {
      descriptor: BUILTIN_PROVIDER_DESCRIPTORS.copilot,
      executionMode: 'native-tui',
      distribution: services.copilot.distribution,
      profiles: services.copilot.profiles,
      models: createCopilotModelService({ ...chosen(resolved.copilot), ...homeOption, ...envOption }),
      launch: {
        provider: {
          ...BUILTIN_PROVIDER_DESCRIPTORS.copilot,
          resume: true,
          historyKinds: ['copilot'],
          nativeInvocation: {
            classifies: true,
            commands: [{ name: 'copilot', executable: resolved.copilot ?? 'copilot' }],
            environmentVariables: ['COPILOT_HOME'],
            imposter: { state: 'isolated-root' },
          },
        },
        normalizeInvocation: normalizeCopilotNativeInvocation,
        continuation: {
          capture: ({ agentOptions, cwd }) =>
            captureCopilotContinuationState(agentOptions as CopilotProviderOptions | undefined, cwd),
          restore: (state) =>
            restoreCopilotContinuationState(state, { imposterExecutable: options.imposterExecutable }),
        },
      },
      createSession: ({ cwd, resume, title, host, agentOptions, profile, environment }) => {
        const launch = withLaunchEnvironment(
          withProfileBinding(
            'copilot',
            cwd,
            profile,
            services.copilot.profiles,
            normalizeCopilotNativeInvocation,
            agentOptions as CopilotProviderOptions | undefined,
          ),
          environment,
          ['env'],
        );
        return createCopilotTuiSession({
          cwd,
          resume,
          title: launch?.name ?? title,
          host,
          executable: launch?.executable ?? resolved.copilot,
          env: launch?.env,
          copilotHome: launch?.copilotHome,
          sandbox: launch?.sandbox,
          model: launch?.model,
          effort: launch?.effort,
          mode: launch?.mode,
          allowAll: launch?.allowAll,
          agent: launch?.agent,
          context: launch?.context,
          pollIntervalMs: launch?.pollIntervalMs,
          maxReplayBytes: launch?.maxReplayBytes,
          promptConfirmationTimeoutMs: launch?.promptConfirmationTimeoutMs,
        });
      },
      prepareSession: ({ cwd, resume, title, host, agentOptions, profile }) => {
        const launch = withProfileBinding(
          'copilot',
          cwd,
          profile,
          services.copilot.profiles,
          normalizeCopilotNativeInvocation,
          agentOptions as CopilotProviderOptions | undefined,
        );
        return prepareCopilotTuiSession({
          cwd,
          resume,
          title: launch?.name ?? title,
          host,
          executable: launch?.executable ?? resolved.copilot,
          env: launch?.env,
          copilotHome: launch?.copilotHome,
          sandbox: launch?.sandbox,
          model: launch?.model,
          effort: launch?.effort,
          mode: launch?.mode,
          allowAll: launch?.allowAll,
          agent: launch?.agent,
          context: launch?.context,
          pollIntervalMs: launch?.pollIntervalMs,
          maxReplayBytes: launch?.maxReplayBytes,
          promptConfirmationTimeoutMs: launch?.promptConfirmationTimeoutMs,
        });
      },
    },
    {
      descriptor: BUILTIN_PROVIDER_DESCRIPTORS.pi,
      executionMode: 'native-tui',
      distribution: services.pi.distribution,
      profiles: services.pi.profiles,
      models: createPiModelService({ ...chosen(resolved.pi), ...homeOption, ...envOption }),
      extensions: services.pi.extensions,
      launch: {
        provider: {
          ...BUILTIN_PROVIDER_DESCRIPTORS.pi,
          resume: true,
          historyKinds: ['pi'],
          nativeInvocation: {
            classifies: true,
            commands: [{ name: 'pi', executable: resolved.pi ?? 'pi' }],
            environmentVariables: ['PI_CODING_AGENT_DIR', 'PI_CODING_AGENT_SESSION_DIR', 'HOME'],
            imposter: { state: 'isolated-root' },
          },
        },
        normalizeInvocation: normalizePiNativeInvocation,
        continuation: {
          capture: ({ agentOptions, cwd, profile }) =>
            capturePiContinuationState(piLaunchFor(cwd, profile, agentOptions), cwd),
          restore: (state) => restorePiContinuationState(state, { imposterExecutable: options.imposterExecutable }),
        },
      },
      createSession: ({ cwd, resume, title, host, agentOptions, profile, environment }) => {
        const launch = withLaunchEnvironment(piLaunchFor(cwd, profile, agentOptions), environment, ['env']);
        return createPiTuiSession({
          cwd,
          resume,
          host,
          executable: launch?.executable ?? resolved.pi,
          env: launch?.env,
          piAgentDir: launch?.piAgentDir,
          sessionDir: launch?.sessionDir,
          provider: launch?.provider,
          model: launch?.model,
          thinking: launch?.thinking,
          name: launch?.name ?? title,
          pollIntervalMs: launch?.pollIntervalMs,
          maxReplayBytes: launch?.maxReplayBytes,
        });
      },
      prepareSession: ({ cwd, resume, title, host, agentOptions, profile }) => {
        const launch = piLaunchFor(cwd, profile, agentOptions);
        return preparePiTuiSession({
          cwd,
          resume,
          host,
          executable: launch?.executable ?? resolved.pi,
          env: launch?.env,
          piAgentDir: launch?.piAgentDir,
          sessionDir: launch?.sessionDir,
          provider: launch?.provider,
          model: launch?.model,
          thinking: launch?.thinking,
          name: launch?.name ?? title,
          pollIntervalMs: launch?.pollIntervalMs,
          maxReplayBytes: launch?.maxReplayBytes,
        });
      },
    },
    {
      descriptor: BUILTIN_PROVIDER_DESCRIPTORS.hermes,
      executionMode: 'native-tui',
      distribution: services.hermes.distribution,
      profiles: services.hermes.profiles,
      models: createHermesModelService({ ...chosen(resolved.hermes), ...homeOption, ...envOption }),
      extensions: services.hermes.extensions,
      launch: {
        provider: {
          ...BUILTIN_PROVIDER_DESCRIPTORS.hermes,
          resume: true,
          historyKinds: ['hermes'],
          nativeInvocation: {
            classifies: true,
            commands: [{ name: 'hermes', executable: resolved.hermes ?? 'hermes' }],
            environmentVariables: ['HERMES_HOME'],
          },
        },
        normalizeInvocation: normalizeHermesNativeInvocation,
        continuation: {
          capture: ({ agentOptions, cwd }) => {
            const launch = agentOptions as HermesProviderOptions | undefined;
            return captureHermesContinuationState(launch?.hermesHome, launch?.env, cwd);
          },
          restore: restoreHermesContinuationState,
        },
      },
      createSession: ({ cwd, resume, host, agentOptions, profile, environment }) => {
        const launch = withLaunchEnvironment(
          withProfileBinding(
            'hermes',
            cwd,
            profile,
            services.hermes.profiles,
            normalizeHermesNativeInvocation,
            agentOptions as HermesProviderOptions | undefined,
          ),
          environment,
          ['env'],
        );
        return createHermesTuiSession({
          cwd,
          resume,
          host,
          executable: launch?.executable ?? resolved.hermes,
          python: launch?.python,
          hermesHome: launch?.hermesHome,
          env: launch?.env,
          yolo: launch?.yolo,
          model: launch?.model,
          provider: launch?.provider,
          effort: launch?.effort,
          gatewayUrl: launch?.gatewayUrl,
          gatewayToken: launch?.gatewayToken,
          promptConfirmationTimeoutMs: launch?.promptConfirmationTimeoutMs,
        });
      },
      prepareSession: ({ cwd, resume, host, agentOptions, profile }) => {
        const launch = withProfileBinding(
          'hermes',
          cwd,
          profile,
          services.hermes.profiles,
          normalizeHermesNativeInvocation,
          agentOptions as HermesProviderOptions | undefined,
        );
        return prepareHermesTuiSession({
          cwd,
          resume,
          host,
          executable: launch?.executable ?? resolved.hermes,
          python: launch?.python,
          hermesHome: launch?.hermesHome,
          env: launch?.env,
          yolo: launch?.yolo,
          model: launch?.model,
          provider: launch?.provider,
          effort: launch?.effort,
          gatewayUrl: launch?.gatewayUrl,
          gatewayToken: launch?.gatewayToken,
          promptConfirmationTimeoutMs: launch?.promptConfirmationTimeoutMs,
        });
      },
    },
  ];
  // Public built-ins also serve callers that bypass Runtime. Never silently drop a supplied field.
  return providers.map((provider) => ({
    ...provider,
    async createSession(options) {
      const briefing = validateAgentBriefing(options, provider.descriptor.briefing, provider.descriptor.label);
      return provider.createSession({ ...options, ...briefing });
    },
    ...(provider.prepareSession
      ? {
          async prepareSession(options: Parameters<NonNullable<AgentProvider['prepareSession']>>[0]) {
            const briefing = validateAgentBriefing(options, provider.descriptor.briefing, provider.descriptor.label);
            return provider.prepareSession!({ ...options, ...briefing });
          },
        }
      : {}),
  }));
}
