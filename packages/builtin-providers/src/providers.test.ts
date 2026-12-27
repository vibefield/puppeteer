import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AgentLaunchProviderSchema,
  AgentLaunchRefusedError,
  type AgentAdapterBinding,
  type AgentHost,
  type AgentProfile,
} from '@vibefield/puppeteer-core';
import type { AcpConnector } from '@vibefield/puppeteer-adapter-acp';

const adapters = vi.hoisted(() => {
  // Minimal valid provider-scoped capabilities so composition passes runtime schema checks.
  const fakeDistribution = (id: string, label: string, command: string) => ({
    provider: {
      id,
      label,
      commands: [command],
      npmPackages: [],
      brewNames: [],
      detectors: [],
      nativeUpdateCheck: false,
    },
    inspect: vi.fn(async () => undefined),
    recipeFor: vi.fn(() => ({ kind: 'manual' as const, instructions: 'not applicable' })),
  });
  const fakeProfiles = (id: string, label: string) => ({
    provider: { id, label, support: { supported: true, identity: 'none' as const, sharedSurfaces: [] } },
    bindingEnvironment: vi.fn(() => ({})),
    observationRoot: vi.fn((profile: { dataRoot: string }) => profile.dataRoot),
    loginInvocation: vi.fn(() => ({ command: id, args: ['login'], cwd: '/work' })),
    verify: vi.fn(async () => ({
      status: 'unsupported' as const,
      provider: id,
      message: 'no identity',
      retryable: false,
    })),
  });
  return {
    createAntigravityDistributionService: vi.fn(() => fakeDistribution('antigravity', 'Antigravity', 'agy')),
    createAntigravityProfileService: vi.fn(() => fakeProfiles('antigravity', 'Antigravity')),
    createAntigravityExtensionService: vi.fn(() => ({
      provider: { id: 'antigravity', label: 'Antigravity', support: {} },
      inventory: vi.fn(),
    })),
    createAntigravityAccountUsageService: vi.fn(),
    fetchAntigravityAccountUsage: vi.fn(),
    createClaudeDistributionService: vi.fn(() => fakeDistribution('claude', 'Claude', 'claude')),
    createClaudeProfileService: vi.fn(() => fakeProfiles('claude', 'Claude')),
    createClaudeExtensionService: vi.fn(() => ({
      provider: { id: 'claude', label: 'Claude', support: {} },
      inventory: vi.fn(),
    })),
    createCodexDistributionService: vi.fn(() => fakeDistribution('codex', 'Codex', 'codex')),
    createCodexProfileService: vi.fn(() => fakeProfiles('codex', 'Codex')),
    createCodexExtensionService: vi.fn(() => ({
      provider: { id: 'codex', label: 'Codex', support: {} },
      inventory: vi.fn(),
    })),
    createCopilotDistributionService: vi.fn(() => fakeDistribution('copilot', 'GitHub Copilot', 'copilot')),
    createCopilotProfileService: vi.fn(() => fakeProfiles('copilot', 'GitHub Copilot')),
    createGrokDistributionService: vi.fn(() => fakeDistribution('grok', 'Grok', 'grok')),
    createGrokProfileService: vi.fn(() => fakeProfiles('grok', 'Grok')),
    createGrokExtensionService: vi.fn(() => ({
      provider: { id: 'grok', label: 'Grok', support: {} },
      inventory: vi.fn(),
    })),
    createKimiDistributionService: vi.fn(() => fakeDistribution('kimi', 'Kimi', 'kimi')),
    createKimiProfileService: vi.fn(() => fakeProfiles('kimi', 'Kimi')),
    createKimiExtensionService: vi.fn(() => ({
      provider: { id: 'kimi', label: 'Kimi', support: {} },
      inventory: vi.fn(),
    })),
    createKimiAccountUsageService: vi.fn(),
    fetchKimiAccountUsage: vi.fn(),
    createOpenCodeDistributionService: vi.fn(() => fakeDistribution('opencode', 'OpenCode', 'opencode')),
    createOpenCodeProfileService: vi.fn(() => fakeProfiles('opencode', 'OpenCode')),
    createOpenCodeExtensionService: vi.fn(() => ({
      provider: { id: 'opencode', label: 'OpenCode', support: {} },
      inventory: vi.fn(),
    })),
    createHermesDistributionService: vi.fn(() => fakeDistribution('hermes', 'Hermes', 'hermes')),
    createHermesProfileService: vi.fn(() => fakeProfiles('hermes', 'Hermes')),
    createHermesExtensionService: vi.fn(() => ({
      provider: { id: 'hermes', label: 'Hermes', support: {} },
      inventory: vi.fn(),
    })),
    createPiDistributionService: vi.fn(() => fakeDistribution('pi', 'Pi', 'pi')),
    createPiProfileService: vi.fn(() => fakeProfiles('pi', 'Pi')),
    createPiExtensionService: vi.fn(() => ({
      provider: { id: 'pi', label: 'Pi', support: {} },
      inventory: vi.fn(),
    })),
    createAcpSession: vi.fn(),
    createAntigravityTuiSession: vi.fn(),
    prepareAntigravityTuiSession: vi.fn(),
    normalizeAntigravityNativeInvocation: vi.fn(() => ({ status: 'accepted' })),
    captureAntigravityContinuationState: vi.fn(),
    restoreAntigravityContinuationState: vi.fn(),
    createClaudeAccountUsageService: vi.fn(),
    createClaudeSession: vi.fn(),
    attachClaudeTuiSession: vi.fn(),
    fetchClaudeAccountUsage: vi.fn(),
    subscribeClaudeAccountUsage: vi.fn(() => () => undefined),
    preflightClaudeLaunch: vi.fn(),
    prepareClaudeTuiSession: vi.fn(),
    normalizeClaudeNativeInvocation: vi.fn(() => ({ status: 'accepted' })),
    captureClaudeContinuationState: vi.fn(),
    restoreClaudeContinuationState: vi.fn(),
    createCodexAccountUsageService: vi.fn(),
    createCodexTuiSession: vi.fn(),
    fetchCodexAccountUsage: vi.fn(),
    prepareCodexTuiSession: vi.fn(),
    prewarmCodex: vi.fn(),
    normalizeCodexNativeInvocation: vi.fn(() => ({ status: 'accepted' })),
    captureCodexContinuationState: vi.fn(),
    restoreCodexContinuationState: vi.fn(),
    createCopilotTuiSession: vi.fn(),
    prepareCopilotTuiSession: vi.fn(),
    normalizeCopilotNativeInvocation: vi.fn(() => ({ status: 'accepted' })),
    captureCopilotContinuationState: vi.fn(),
    restoreCopilotContinuationState: vi.fn(),
    createGrokAccountUsageService: vi.fn(),
    createGrokBackend: vi.fn(),
    fetchGrokAccountUsage: vi.fn(),
    normalizeGrokNativeInvocation: vi.fn(() => ({ status: 'accepted' })),
    captureGrokContinuationState: vi.fn(),
    restoreGrokContinuationState: vi.fn(),
    createKimiTuiSession: vi.fn(),
    prepareKimiTuiSession: vi.fn(),
    normalizeKimiNativeInvocation: vi.fn(() => ({ status: 'accepted' })),
    captureKimiContinuationState: vi.fn(),
    restoreKimiContinuationState: vi.fn(),
    createOpenCodeTuiSession: vi.fn(),
    prepareOpenCodeTuiSession: vi.fn(),
    normalizeOpenCodeNativeInvocation: vi.fn(() => ({ status: 'accepted' })),
    captureOpenCodeContinuationState: vi.fn(),
    restoreOpenCodeContinuationState: vi.fn(),
    createHermesTuiSession: vi.fn(),
    prepareHermesTuiSession: vi.fn(),
    normalizeHermesNativeInvocation: vi.fn(() => ({ status: 'accepted' })),
    captureHermesContinuationState: vi.fn(),
    restoreHermesContinuationState: vi.fn(),
    createPiTuiSession: vi.fn(),
    preparePiTuiSession: vi.fn(),
    normalizePiNativeInvocation: vi.fn(() => ({ status: 'accepted' })),
    capturePiContinuationState: vi.fn(),
    restorePiContinuationState: vi.fn(),
  };
});

vi.mock('@vibefield/puppeteer-adapter-acp', async (importOriginal) => ({
  ACP_BRIEFING_CAPABILITIES: (await importOriginal<typeof import('@vibefield/puppeteer-adapter-acp')>())
    .ACP_BRIEFING_CAPABILITIES,
  createAcpModelService: () => ({
    provider: { id: 'acp', label: 'Acp', discovery: 'session' },
    discover: vi.fn(),
    toAgentOptions: vi.fn(),
  }),
  createAcpSession: adapters.createAcpSession,
}));

vi.mock('@vibefield/puppeteer-adapter-antigravity', () => ({
  createAntigravityModelService: () => ({
    provider: { id: 'antigravity', label: 'Antigravity', discovery: 'prelaunch' },
    discover: vi.fn(),
    toAgentOptions: vi.fn(),
  }),
  createAntigravityDistributionService: adapters.createAntigravityDistributionService,
  createAntigravityProfileService: adapters.createAntigravityProfileService,
  createAntigravityExtensionService: adapters.createAntigravityExtensionService,
  createAntigravityAccountUsageService: adapters.createAntigravityAccountUsageService,
  createAntigravityTuiSession: adapters.createAntigravityTuiSession,
  prepareAntigravityTuiSession: adapters.prepareAntigravityTuiSession,
  normalizeAntigravityNativeInvocation: adapters.normalizeAntigravityNativeInvocation,
  captureAntigravityContinuationState: adapters.captureAntigravityContinuationState,
  restoreAntigravityContinuationState: adapters.restoreAntigravityContinuationState,
}));

vi.mock('@vibefield/puppeteer-adapter-claude', async (importOriginal) => ({
  CLAUDE_BRIEFING_CAPABILITIES: (await importOriginal<typeof import('@vibefield/puppeteer-adapter-claude')>())
    .CLAUDE_BRIEFING_CAPABILITIES,
  createClaudeModelService: () => ({
    provider: { id: 'claude', label: 'Claude', discovery: 'prelaunch' },
    discover: vi.fn(),
    toAgentOptions: vi.fn(),
  }),
  // The adapter's own list, so the allow-list pin below reads what the adapter declares.
  CLAUDE_INVOCATION_ENVIRONMENT: (await importOriginal<typeof import('@vibefield/puppeteer-adapter-claude')>())
    .CLAUDE_INVOCATION_ENVIRONMENT,
  // The adapter's own root rule, so the account a session's quota is stamped with is read from the root it runs under.
  claudeConfigRoot: (await importOriginal<typeof import('@vibefield/puppeteer-adapter-claude')>()).claudeConfigRoot,
  createClaudeDistributionService: adapters.createClaudeDistributionService,
  createClaudeProfileService: adapters.createClaudeProfileService,
  createClaudeExtensionService: adapters.createClaudeExtensionService,
  createClaudeAccountUsageService: adapters.createClaudeAccountUsageService,
  createClaudeSession: adapters.createClaudeSession,
  attachClaudeTuiSession: adapters.attachClaudeTuiSession,
  fetchClaudeAccountUsage: adapters.fetchClaudeAccountUsage,
  createClaudeLaunchPreflight: () => adapters.preflightClaudeLaunch,
  preflightClaudeLaunch: adapters.preflightClaudeLaunch,
  prepareClaudeTuiSession: adapters.prepareClaudeTuiSession,
  normalizeClaudeNativeInvocation: adapters.normalizeClaudeNativeInvocation,
  captureClaudeContinuationState: adapters.captureClaudeContinuationState,
  restoreClaudeContinuationState: adapters.restoreClaudeContinuationState,
}));

vi.mock('@vibefield/puppeteer-adapter-codex', async (importOriginal) => ({
  CODEX_BRIEFING_CAPABILITIES: (await importOriginal<typeof import('@vibefield/puppeteer-adapter-codex')>())
    .CODEX_BRIEFING_CAPABILITIES,
  CODEX_VOICE_SINCE: (await importOriginal<typeof import('@vibefield/puppeteer-adapter-codex')>()).CODEX_VOICE_SINCE,
  createCodexModelService: () => ({
    provider: { id: 'codex', label: 'Codex', discovery: 'prelaunch' },
    discover: vi.fn(),
    toAgentOptions: vi.fn(),
  }),
  createCodexDistributionService: adapters.createCodexDistributionService,
  createCodexProfileService: adapters.createCodexProfileService,
  createCodexExtensionService: adapters.createCodexExtensionService,
  createCodexAccountUsageService: adapters.createCodexAccountUsageService,
  createCodexTuiSession: adapters.createCodexTuiSession,
  fetchCodexAccountUsage: adapters.fetchCodexAccountUsage,
  prepareCodexTuiSession: adapters.prepareCodexTuiSession,
  prewarmCodex: adapters.prewarmCodex,
  normalizeCodexNativeInvocation: adapters.normalizeCodexNativeInvocation,
  captureCodexContinuationState: adapters.captureCodexContinuationState,
  restoreCodexContinuationState: adapters.restoreCodexContinuationState,
}));

vi.mock('@vibefield/puppeteer-adapter-copilot', () => ({
  createCopilotModelService: () => ({
    provider: { id: 'copilot', label: 'Copilot', discovery: 'prelaunch' },
    discover: vi.fn(),
    toAgentOptions: vi.fn(),
  }),
  createCopilotDistributionService: adapters.createCopilotDistributionService,
  createCopilotProfileService: adapters.createCopilotProfileService,
  createCopilotTuiSession: adapters.createCopilotTuiSession,
  prepareCopilotTuiSession: adapters.prepareCopilotTuiSession,
  normalizeCopilotNativeInvocation: adapters.normalizeCopilotNativeInvocation,
  captureCopilotContinuationState: adapters.captureCopilotContinuationState,
  restoreCopilotContinuationState: adapters.restoreCopilotContinuationState,
}));

vi.mock('@vibefield/puppeteer-adapter-grok', async (importOriginal) => ({
  GROK_BRIEFING_CAPABILITIES: (await importOriginal<typeof import('@vibefield/puppeteer-adapter-grok')>())
    .GROK_BRIEFING_CAPABILITIES,
  createGrokModelService: () => ({
    provider: { id: 'grok', label: 'Grok', discovery: 'prelaunch' },
    discover: vi.fn(),
    toAgentOptions: vi.fn(),
  }),
  createGrokDistributionService: adapters.createGrokDistributionService,
  createGrokProfileService: adapters.createGrokProfileService,
  createGrokExtensionService: adapters.createGrokExtensionService,
  createGrokAccountUsageService: adapters.createGrokAccountUsageService,
  createGrokBackend: adapters.createGrokBackend,
  fetchGrokAccountUsage: adapters.fetchGrokAccountUsage,
  normalizeGrokNativeInvocation: adapters.normalizeGrokNativeInvocation,
  captureGrokContinuationState: adapters.captureGrokContinuationState,
  restoreGrokContinuationState: adapters.restoreGrokContinuationState,
}));

vi.mock('@vibefield/puppeteer-adapter-kimi', () => ({
  createKimiModelService: () => ({
    provider: { id: 'kimi', label: 'Kimi', discovery: 'prelaunch' },
    discover: vi.fn(),
    toAgentOptions: vi.fn(),
  }),
  createKimiDistributionService: adapters.createKimiDistributionService,
  createKimiProfileService: adapters.createKimiProfileService,
  createKimiExtensionService: adapters.createKimiExtensionService,
  createKimiAccountUsageService: adapters.createKimiAccountUsageService,
  createKimiTuiSession: adapters.createKimiTuiSession,
  prepareKimiTuiSession: adapters.prepareKimiTuiSession,
  normalizeKimiNativeInvocation: adapters.normalizeKimiNativeInvocation,
  captureKimiContinuationState: adapters.captureKimiContinuationState,
  restoreKimiContinuationState: adapters.restoreKimiContinuationState,
}));

vi.mock('@vibefield/puppeteer-adapter-opencode', () => ({
  createOpenCodeModelService: () => ({
    provider: { id: 'opencode', label: 'OpenCode', discovery: 'prelaunch' },
    discover: vi.fn(),
    toAgentOptions: vi.fn(),
  }),
  createOpenCodeDistributionService: adapters.createOpenCodeDistributionService,
  createOpenCodeProfileService: adapters.createOpenCodeProfileService,
  createOpenCodeExtensionService: adapters.createOpenCodeExtensionService,
  createOpenCodeTuiSession: adapters.createOpenCodeTuiSession,
  prepareOpenCodeTuiSession: adapters.prepareOpenCodeTuiSession,
  normalizeOpenCodeNativeInvocation: adapters.normalizeOpenCodeNativeInvocation,
  captureOpenCodeContinuationState: adapters.captureOpenCodeContinuationState,
  restoreOpenCodeContinuationState: adapters.restoreOpenCodeContinuationState,
}));

vi.mock('@vibefield/puppeteer-adapter-hermes', () => ({
  createHermesModelService: () => ({
    provider: { id: 'hermes', label: 'Hermes', discovery: 'prelaunch' },
    discover: vi.fn(),
    toAgentOptions: vi.fn(),
  }),
  createHermesDistributionService: adapters.createHermesDistributionService,
  createHermesProfileService: adapters.createHermesProfileService,
  createHermesExtensionService: adapters.createHermesExtensionService,
  createHermesTuiSession: adapters.createHermesTuiSession,
  prepareHermesTuiSession: adapters.prepareHermesTuiSession,
  normalizeHermesNativeInvocation: adapters.normalizeHermesNativeInvocation,
  captureHermesContinuationState: adapters.captureHermesContinuationState,
  restoreHermesContinuationState: adapters.restoreHermesContinuationState,
}));

vi.mock('@vibefield/puppeteer-adapter-pi', () => ({
  createPiModelService: () => ({
    provider: { id: 'pi', label: 'Pi', discovery: 'prelaunch' },
    discover: vi.fn(),
    toAgentOptions: vi.fn(),
  }),
  createPiDistributionService: adapters.createPiDistributionService,
  createPiProfileService: adapters.createPiProfileService,
  createPiExtensionService: adapters.createPiExtensionService,
  createPiTuiSession: adapters.createPiTuiSession,
  preparePiTuiSession: adapters.preparePiTuiSession,
  normalizePiNativeInvocation: adapters.normalizePiNativeInvocation,
  capturePiContinuationState: adapters.capturePiContinuationState,
  restorePiContinuationState: adapters.restorePiContinuationState,
}));

import { createBuiltinProviders } from './providers.js';
import { createBuiltinAgentRuntime } from './runtime.js';
import type { BuiltinAgentRuntime, BuiltinCreateAgentSessionOptions } from './types.js';

const host: AgentHost = {
  async spawnTerminal() {
    return { runtimeSessionId: 'runtime-1' };
  },
  async automateTerminal() {
    return { accepted: true };
  },
};

function fakeSession(kind: string): AgentAdapterBinding {
  return {
    sessionId: `${kind}-session`,
    runtimeSessionId: `${kind}-runtime`,
    observationLevel: () => 'structured',
    events: { onCandidate: () => () => undefined },
    services: {
      prompt: {
        async submit() {
          return { status: 'confirmed' };
        },
      },
    },
    async dispose() {},
  };
}

function fakePreparation(kind: string) {
  return {
    sessionId: `${kind}-session`,
    launch: {
      command: `/opt/${kind}`,
      args: ['--prepared'],
      cwd: '/work/repo',
      env: { SECRET: 'value' },
      settingsPath: '/private/internal',
      filesToCleanup: ['/private/internal'],
    },
    adopt: vi.fn(async (runtimeSessionId: string) => ({ ...fakeSession(kind), runtimeSessionId })),
    dispose: vi.fn(),
  };
}

describe('createBuiltinProviders launch options', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    adapters.createClaudeAccountUsageService.mockReturnValue({
      provider: {
        id: 'claude',
        label: 'Claude',
        refresh: { pollIntervalMs: 30 * 60_000, pushUpdatePollIntervalMs: 30 * 60_000 },
      },
      fetch: adapters.fetchClaudeAccountUsage,
      subscribe: adapters.subscribeClaudeAccountUsage,
    });
    adapters.createCodexAccountUsageService.mockImplementation((options: { executable?: string } = {}) => ({
      provider: { id: 'codex', label: 'Codex', refresh: { pollIntervalMs: 60_000 } },
      fetch: () => adapters.fetchCodexAccountUsage(options),
    }));
    adapters.createGrokAccountUsageService.mockImplementation((options: { executable?: string } = {}) => ({
      provider: { id: 'grok', label: 'Grok', refresh: { pollIntervalMs: 15 * 60_000 } },
      fetch: () => adapters.fetchGrokAccountUsage(options),
    }));
    adapters.createAntigravityAccountUsageService.mockImplementation((options: { executable?: string } = {}) => ({
      provider: { id: 'antigravity', label: 'Antigravity', refresh: { pollIntervalMs: 5 * 60_000 } },
      fetch: () => adapters.fetchAntigravityAccountUsage(options),
    }));
    adapters.createKimiAccountUsageService.mockReturnValue({
      provider: { id: 'kimi', label: 'Kimi', refresh: { pollIntervalMs: 5 * 60_000 } },
      fetch: adapters.fetchKimiAccountUsage,
    });
    adapters.createAcpSession.mockResolvedValue(fakeSession('acp'));
    adapters.createAntigravityTuiSession.mockResolvedValue(fakeSession('antigravity'));
    adapters.prepareAntigravityTuiSession.mockResolvedValue(fakePreparation('antigravity'));
    adapters.createClaudeSession.mockResolvedValue(fakeSession('claude'));
    adapters.fetchClaudeAccountUsage.mockResolvedValue({
      status: 'unauthenticated',
      provider: 'claude',
      message: 'missing',
      retryable: false,
    });
    adapters.preflightClaudeLaunch.mockImplementation(async ({ executable }: { executable?: string }) => ({
      executable: executable ?? 'claude',
      version: '2.1.226',
      flags: {
        sessionId: true,
        settings: true,
        settingSources: true,
        name: true,
        permissionMode: true,
        resume: true,
        model: true,
        effort: true,
      },
      warnings: [],
    }));
    adapters.prepareClaudeTuiSession.mockResolvedValue(fakePreparation('claude'));
    adapters.createCodexTuiSession.mockResolvedValue(fakeSession('codex'));
    adapters.fetchCodexAccountUsage.mockResolvedValue({
      status: 'unavailable',
      provider: 'codex',
      message: 'missing',
      retryable: true,
    });
    adapters.prepareCodexTuiSession.mockResolvedValue(fakePreparation('codex'));
    adapters.createCopilotTuiSession.mockResolvedValue(fakeSession('copilot'));
    adapters.prepareCopilotTuiSession.mockResolvedValue(fakePreparation('copilot'));
    adapters.createGrokBackend.mockReturnValue({
      createSession: vi.fn(),
      prepareSession: vi.fn(async () => fakePreparation('grok')),
      dispose: vi.fn(),
    });
    adapters.fetchGrokAccountUsage.mockResolvedValue({
      status: 'unsupported',
      provider: 'grok',
      message: 'missing',
      retryable: false,
    });
    adapters.fetchAntigravityAccountUsage.mockResolvedValue({
      status: 'unauthenticated',
      provider: 'antigravity',
      message: 'missing',
      retryable: false,
    });
    adapters.fetchKimiAccountUsage.mockResolvedValue({
      status: 'unauthenticated',
      provider: 'kimi',
      message: 'missing',
      retryable: false,
    });
    adapters.createKimiTuiSession.mockResolvedValue(fakeSession('kimi'));
    adapters.prepareKimiTuiSession.mockResolvedValue(fakePreparation('kimi'));
    adapters.createOpenCodeTuiSession.mockResolvedValue(fakeSession('opencode'));
    adapters.prepareOpenCodeTuiSession.mockResolvedValue(fakePreparation('opencode'));
    adapters.createHermesTuiSession.mockResolvedValue(fakeSession('hermes'));
    adapters.prepareHermesTuiSession.mockResolvedValue(fakePreparation('hermes'));
    adapters.createPiTuiSession.mockResolvedValue(fakeSession('pi'));
    adapters.preparePiTuiSession.mockResolvedValue(fakePreparation('pi'));
  });

  it.each(['claude', 'codex', 'acp', 'grok'] as const)(
    'forwards typed MCP servers through %s without hiding them in agentOptions',
    async (id) => {
      const provider = createBuiltinProviders({ acpConnector: (() => {}) as never }).find(
        (candidate) => candidate.descriptor.id === id,
      )!;
      const mcpServers = { field: { command: 'door', env: { TOKEN: 'secret' } } };
      await provider.createSession({ cwd: '/work', host, mcpServers });
      const create = {
        claude: adapters.createClaudeSession,
        codex: adapters.createCodexTuiSession,
        acp: adapters.createAcpSession,
        grok: adapters.createGrokBackend.mock.results.at(-1)?.value.createSession,
      }[id];
      expect(create).toHaveBeenCalledWith(expect.objectContaining({ mcpServers }));
      expect(provider.descriptor.briefing?.mcpServers).toBe(true);
      if (provider.prepareSession) {
        await provider.prepareSession({ cwd: '/work', host, mcpServers });
        const prepare = {
          claude: adapters.prepareClaudeTuiSession,
          codex: adapters.prepareCodexTuiSession,
          grok: adapters.createGrokBackend.mock.results.at(-1)?.value.prepareSession,
        }[id as 'claude' | 'codex' | 'grok'];
        expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ mcpServers }));
      }
    },
  );

  it('refuses unsupported briefing fields even for direct builtin callers', async () => {
    for (const provider of createBuiltinProviders()) {
      if (provider.descriptor.briefing?.instructions) continue;
      await expect(provider.createSession({ cwd: '/work', host, instructions: 'private role' })).rejects.toMatchObject({
        code: 'UNSUPPORTED_LAUNCH_FIELD',
        message: expect.stringContaining('instructions'),
      });
    }
  });

  it('exposes distribution and profile capabilities on every executable provider', () => {
    for (const provider of createBuiltinProviders()) {
      if (provider.descriptor.id === 'acp') {
        expect(provider.distribution).toBeUndefined();
        expect(provider.profiles).toBeUndefined();
        continue;
      }
      expect(provider.distribution?.provider.id).toBe(provider.descriptor.id);
      expect(provider.distribution?.provider.label).toBe(provider.descriptor.label);
      expect(provider.profiles?.provider.id).toBe(provider.descriptor.id);
    }
  });

  it('names a voice for Codex alone, the one adapter that holds a call, since the version it is held on', () => {
    const speaking = createBuiltinProviders().filter(({ descriptor }) => descriptor.voiceSince);
    expect(speaking.map(({ descriptor }) => [descriptor.id, descriptor.voiceSince])).toEqual([['codex', '0.179.0']]);
  });

  it('names the history kind of every executable provider, each owned by one provider', () => {
    const owners = new Map<string, string>();
    for (const provider of createBuiltinProviders()) {
      const kinds = AgentLaunchProviderSchema.parse(provider.launch?.provider).historyKinds;
      if (provider.descriptor.id === 'acp') {
        expect(kinds).toBeUndefined();
        continue;
      }
      expect(kinds?.length).toBeGreaterThan(0);
      for (const kind of kinds ?? []) {
        expect(owners.get(kind)).toBeUndefined();
        owners.set(kind, provider.descriptor.id);
      }
    }
    expect(owners.get('claude-code')).toBe('claude');
    expect(owners.get('kimi-code')).toBe('kimi');
  });

  it('prewarms Codex with the configured executable and selected account, without launching a session', async () => {
    const codex = createBuiltinProviders({ executables: { codex: '/opt/codex' } }).find(
      (provider) => provider.descriptor.id === 'codex',
    )!;
    const signal = new AbortController().signal;
    const profile: AgentProfile = {
      id: 'work',
      provider: 'codex',
      label: 'Work',
      kind: 'managed',
      dataRoot: '/roots/codex/work',
      createdAt: '2026-09-11T00:00:00.000Z',
    };
    vi.mocked(codex.profiles!.bindingEnvironment).mockReturnValue({ CODEX_HOME: profile.dataRoot });
    await codex.prewarm!({ profile, signal });
    expect(adapters.prewarmCodex).toHaveBeenCalledWith({
      executable: '/opt/codex',
      env: { CODEX_HOME: profile.dataRoot },
      signal,
    });
    await codex.prewarm!({ signal });
    expect(adapters.prewarmCodex).toHaveBeenLastCalledWith({ executable: '/opt/codex', signal });
    expect(adapters.createCodexTuiSession).not.toHaveBeenCalled();
    expect(adapters.prepareCodexTuiSession).not.toHaveBeenCalled();
  });

  it('binds a selected profile through the adapter normalizer, never through a consumer-side recipe', async () => {
    const providers = createBuiltinProviders({ executables: { claude: '/opt/claude', codex: '/opt/codex' } });
    const claude = providers.find((provider) => provider.descriptor.id === 'claude')!;
    const codex = providers.find((provider) => provider.descriptor.id === 'codex')!;
    const profile: AgentProfile = {
      id: 'p1',
      provider: 'claude',
      label: 'Work',
      kind: 'managed',
      dataRoot: '/roots/claude/p1',
      createdAt: '2026-09-06T00:00:00.000Z',
    };
    vi.mocked(claude.profiles!.bindingEnvironment).mockReturnValue({ CLAUDE_CONFIG_DIR: '/roots/claude/p1' });
    adapters.normalizeClaudeNativeInvocation.mockReturnValue({
      status: 'accepted',
      options: { configDir: '/roots/claude/p1' },
    } as ReturnType<typeof adapters.normalizeClaudeNativeInvocation>);

    await claude.createSession({ cwd: '/work/repo', host, profile, agentOptions: { model: 'claude-fable-5' } });

    expect(adapters.normalizeClaudeNativeInvocation).toHaveBeenCalledWith({
      providerId: 'claude',
      cwd: '/work/repo',
      argv: [],
      environment: { CLAUDE_CONFIG_DIR: '/roots/claude/p1' },
      implementation: { kind: 'native' },
    });
    expect(adapters.createClaudeSession).toHaveBeenCalledWith(
      expect.objectContaining({ configDir: '/roots/claude/p1', model: 'claude-fable-5' }),
    );

    const codexProfile: AgentProfile = { ...profile, id: 'p2', provider: 'codex', dataRoot: '/roots/codex/p2' };
    vi.mocked(codex.profiles!.bindingEnvironment).mockReturnValue({ CODEX_HOME: '/roots/codex/p2' });
    adapters.normalizeCodexNativeInvocation.mockReturnValue({
      status: 'accepted',
      options: { env: { CODEX_HOME: '/roots/codex/p2' }, appServerEnv: { CODEX_HOME: '/roots/codex/p2' } },
    } as ReturnType<typeof adapters.normalizeCodexNativeInvocation>);

    await codex.createSession({
      cwd: '/work/repo',
      host,
      profile: codexProfile,
      agentOptions: { model: 'gpt-5.6-sol' },
    });

    expect(adapters.createCodexTuiSession).toHaveBeenCalledWith(
      expect.objectContaining({
        env: { CODEX_HOME: '/roots/codex/p2' },
        appServerEnv: { CODEX_HOME: '/roots/codex/p2' },
        model: 'gpt-5.6-sol',
      }),
    );
  });

  it('binds each Claude session’s status-line quota to the registered account its root names', async () => {
    const actual = await vi.importActual<typeof import('@vibefield/puppeteer-adapter-claude')>(
      '@vibefield/puppeteer-adapter-claude',
    );
    adapters.createClaudeAccountUsageService.mockImplementation(actual.createClaudeAccountUsageService);
    // The host's own CLAUDE_CONFIG_DIR never decides: a launch names its root, or its root is the native one.
    vi.stubEnv('CLAUDE_CONFIG_DIR', undefined);
    try {
      const claude = createBuiltinProviders({ executables: { claude: '/opt/claude' } }).find(
        (provider) => provider.descriptor.id === 'claude',
      )!;
      claude.profiles!.provider.support.nativeDefaultRoot = join(homedir(), '.claude');
      const heard: Array<string | undefined> = [];
      claude.accountUsage!.subscribe!((result) => {
        heard.push(result.status === 'available' ? result.snapshot.profileId : result.status);
      });
      const statusLine = { rate_limits: { five_hour: { used_percentage: 10, resets_at: 1_800_000_000 } } };
      // What the driver does with each status line: hand it to the sink its launch was given.
      const report = (options: unknown): void => {
        const { accountUsage } = options as { accountUsage: { observeStatusLine(body: unknown, at: string): void } };
        accountUsage.observeStatusLine(statusLine, '2026-11-06T12:00:00.000Z');
      };
      const profile: AgentProfile = {
        id: 'p1',
        provider: 'claude',
        label: 'Work',
        kind: 'managed',
        dataRoot: '/roots/claude/p1',
        createdAt: '2026-09-06T00:00:00.000Z',
      };
      vi.mocked(claude.profiles!.bindingEnvironment).mockReturnValue({ CLAUDE_CONFIG_DIR: '/roots/claude/p1' });
      adapters.normalizeClaudeNativeInvocation.mockReturnValue({
        status: 'accepted',
        options: { configDir: '/roots/claude/p1' },
      } as ReturnType<typeof adapters.normalizeClaudeNativeInvocation>);

      // A managed account's root: created, attached and prepared.
      await claude.createSession({ cwd: '/work/repo', host, profile });
      report(adapters.createClaudeSession.mock.lastCall?.[0]);
      const ingress = { port: 4242, token: 'pinned' };
      await claude.attachSession!({
        sessionId: 'native-1',
        runtimeSessionId: 'pane-1',
        cwd: '/work/repo',
        host,
        profile,
        ingress,
      });
      report(adapters.attachClaudeTuiSession.mock.lastCall?.[0]);
      await claude.prepareSession!({ cwd: '/work/repo', host, profile });
      report(adapters.prepareClaudeTuiSession.mock.lastCall?.[0]);
      // The native root: the native default account.
      await claude.createSession({ cwd: '/work/repo', host });
      report(adapters.createClaudeSession.mock.lastCall?.[0]);
      await claude.prepareSession!({ cwd: '/work/repo', host });
      report(adapters.prepareClaudeTuiSession.mock.lastCall?.[0]);
      // A typed root no profile names, and an imposter: no registered account names them, so their sessions are
      // handed no sink, created, attached or prepared. The registry is the account authority: a reading no account
      // owns is shown nowhere.
      const sinkOf = (options: unknown): unknown => (options as { accountUsage?: unknown } | undefined)?.accountUsage;
      await claude.createSession({ cwd: '/work/repo', host, environment: { CLAUDE_CONFIG_DIR: '/elsewhere' } });
      expect(sinkOf(adapters.createClaudeSession.mock.lastCall?.[0])).toBeUndefined();
      await claude.createSession({
        cwd: '/work/repo',
        host,
        agentOptions: { env: { PUPPETEER_IMPOSTER_HOME: '/fake' } },
      });
      expect(sinkOf(adapters.createClaudeSession.mock.lastCall?.[0])).toBeUndefined();
      await claude.attachSession!({
        sessionId: 'native-2',
        runtimeSessionId: 'pane-2',
        cwd: '/work/repo',
        host,
        agentOptions: { configDir: '/elsewhere' },
        ingress,
      });
      expect(sinkOf(adapters.attachClaudeTuiSession.mock.lastCall?.[0])).toBeUndefined();
      await claude.prepareSession!({ cwd: '/work/repo', host, agentOptions: { env: { AI_PERSONA: 'calm' } } });
      expect(sinkOf(adapters.prepareClaudeTuiSession.mock.lastCall?.[0])).toBeUndefined();

      expect(heard).toEqual(['p1', 'p1', 'p1', 'claude:native-default', 'claude:native-default']);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("gives a created session the host's launch values beneath its own variables, where its MCP servers run", async () => {
    const providers = createBuiltinProviders({
      executables: { claude: '/opt/claude', codex: '/opt/codex', grok: '/opt/grok' },
    });
    const find = (id: string) => providers.find((provider) => provider.descriptor.id === id)!;
    const environment = { LINEAR_API_KEY: 'lin_api_secret' };

    // Claude runs its servers from the terminal's process
    await find('claude').createSession({ cwd: '/work/repo', host, environment });
    expect(adapters.createClaudeSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ env: { LINEAR_API_KEY: 'lin_api_secret' } }),
    );

    // Codex runs them from its app-server: the terminal gets nothing, and the binding wins
    const codex = find('codex');
    const profile: AgentProfile = {
      id: 'p2',
      provider: 'codex',
      label: 'Work',
      kind: 'managed',
      dataRoot: '/roots/codex/p2',
      createdAt: '2026-09-06T00:00:00.000Z',
    };
    vi.mocked(codex.profiles!.bindingEnvironment).mockReturnValue({ CODEX_HOME: '/roots/codex/p2' });
    adapters.normalizeCodexNativeInvocation.mockReturnValue({
      status: 'accepted',
      options: { env: { CODEX_HOME: '/roots/codex/p2' }, appServerEnv: { CODEX_HOME: '/roots/codex/p2' } },
    } as ReturnType<typeof adapters.normalizeCodexNativeInvocation>);
    await codex.createSession({
      cwd: '/work/repo',
      host,
      profile,
      environment: { ...environment, CODEX_HOME: '/elsewhere' },
    });
    expect(adapters.createCodexTuiSession).toHaveBeenLastCalledWith(
      expect.objectContaining({
        env: { CODEX_HOME: '/roots/codex/p2' },
        appServerEnv: { LINEAR_API_KEY: 'lin_api_secret', CODEX_HOME: '/roots/codex/p2' },
      }),
    );

    // Grok runs them from its leader, one per environment: two sets' values never share one
    const grok = find('grok');
    await grok.createSession({ cwd: '/work/repo', host, environment });
    await grok.createSession({ cwd: '/work/repo', host, environment: { LINEAR_API_KEY: 'another' } });
    await grok.createSession({ cwd: '/work/repo', host, environment });
    expect(adapters.createGrokBackend).toHaveBeenCalledTimes(2);
    expect(adapters.createGrokBackend).toHaveBeenNthCalledWith(1, {
      executable: '/opt/grok',
      appServerEnv: { LINEAR_API_KEY: 'lin_api_secret' },
      host,
    });

    // a prepared recipe goes back to its caller: it never takes them
    await codex.prepareSession!({ cwd: '/work/repo', host, environment } as Parameters<
      NonNullable<typeof codex.prepareSession>
    >[0]);
    expect(adapters.prepareCodexTuiSession).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ appServerEnv: expect.objectContaining(environment) }),
    );
  });

  it('leaves launches without a profile untouched by profile binding', async () => {
    const claude = createBuiltinProviders({ executables: { claude: '/opt/claude' } }).find(
      (provider) => provider.descriptor.id === 'claude',
    )!;
    await claude.createSession({ cwd: '/work/repo', host, agentOptions: { model: 'claude-fable-5' } });
    expect(adapters.normalizeClaudeNativeInvocation).not.toHaveBeenCalled();
  });

  it('forwards Claude model and permission mode to the native driver', async () => {
    const claude = createBuiltinProviders({ executables: { claude: '/opt/claude' } }).find(
      (provider) => provider.descriptor.id === 'claude',
    )!;

    const onDiagnostic = vi.fn();
    await claude.createSession({
      cwd: '/work/repo',
      title: 'review',
      host,
      agentOptions: {
        model: 'claude-fable-5',
        effort: 'high',
        ultracode: true,
        settingSources: ['project', 'local'],
        permissionMode: 'plan',
        fileChangeMatcher: '.env|.envrc',
        onDiagnostic,
      },
    });

    expect(adapters.preflightClaudeLaunch).toHaveBeenCalledWith({
      executable: '/opt/claude',
      freshSession: true,
      resume: false,
      title: true,
      model: true,
      effort: true,
      settingSources: true,
      mcpServers: false,
      allowTools: false,
      instructions: false,
    });
    expect(adapters.createClaudeSession).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: '/work/repo',
        title: 'review',
        executable: '/opt/claude',
        providerVersion: '2.1.226',
        model: 'claude-fable-5',
        effort: 'high',
        ultracode: true,
        settingSources: ['project', 'local'],
        permissionMode: 'plan',
        fileChangeMatcher: '.env|.envrc',
        onDiagnostic,
        observeSubagentStatus: true,
      }),
    );
  });

  it('lends the host’s forwarder runtime to both Claude launch paths', async () => {
    const claude = createBuiltinProviders({ executables: { claude: '/opt/claude' } }).find(
      (provider) => provider.descriptor.id === 'claude',
    )!;
    // A single-executable host lends the program that runs the builtin forwarder entry in the agent's tree.
    const forwarderRuntime = { command: '/opt/Host/host-executable', args: ['--host-role=agent-forwarder'] };
    const lending: AgentHost = { ...host, forwarderRuntime };

    await claude.createSession({ cwd: '/work/repo', host: lending });
    expect(adapters.createClaudeSession).toHaveBeenLastCalledWith(expect.objectContaining({ forwarderRuntime }));
    await claude.prepareSession!({ cwd: '/work/repo', host: lending });
    expect(adapters.prepareClaudeTuiSession).toHaveBeenLastCalledWith(expect.objectContaining({ forwarderRuntime }));
  });

  it('hands the run’s staging directory to both Claude launch paths', async () => {
    const claude = createBuiltinProviders({ executables: { claude: '/opt/claude' } }).find(
      (provider) => provider.descriptor.id === 'claude',
    )!;
    // The runtime's directory for this run: the adapter writes the launch's files in it and never removes it.
    const stagingDir = '/host/agents/staging/run-1';

    await claude.createSession({ cwd: '/work/repo', host, stagingDir });
    expect(adapters.createClaudeSession).toHaveBeenLastCalledWith(expect.objectContaining({ stagingDir }));
    await claude.prepareSession!({ cwd: '/work/repo', host, stagingDir });
    expect(adapters.prepareClaudeTuiSession).toHaveBeenLastCalledWith(expect.objectContaining({ stagingDir }));
  });

  it('names the environment Claude Code is run in beside a launch to both launch paths, when the host names one', async () => {
    const serviceEnvironment = { PATH: '/service/bin', HOME: '/service/home' };
    const composed = (options: Parameters<typeof createBuiltinProviders>[0]) =>
      createBuiltinProviders(options).find((provider) => provider.descriptor.id === 'claude')!;

    const named = composed({ executables: { claude: '/opt/claude' }, serviceEnvironment });
    await named.createSession({ cwd: '/work/repo', host });
    expect(adapters.createClaudeSession).toHaveBeenLastCalledWith(expect.objectContaining({ serviceEnvironment }));
    await named.prepareSession!({ cwd: '/work/repo', host });
    expect(adapters.prepareClaudeTuiSession).toHaveBeenLastCalledWith(expect.objectContaining({ serviceEnvironment }));

    await composed({ executables: { claude: '/opt/claude' } }).createSession({ cwd: '/work/repo', host });
    expect(adapters.createClaudeSession.mock.lastCall?.[0]).not.toHaveProperty('serviceEnvironment');
  });

  it('does not spawn Claude when capability preflight fails', async () => {
    const claude = createBuiltinProviders({ executables: { claude: '/old/claude' } }).find(
      (provider) => provider.descriptor.id === 'claude',
    )!;
    const error = Object.assign(new Error('missing --settings'), {
      name: 'ClaudeCapabilityError',
      code: 'CLAUDE_CAPABILITY_MISSING',
      missingFlags: ['settings'],
    });
    adapters.preflightClaudeLaunch.mockRejectedValueOnce(error);

    await expect(claude.createSession({ cwd: '/work/repo', host })).rejects.toBe(error);
    expect(adapters.createClaudeSession).not.toHaveBeenCalled();
  });

  it('leaves alternate per-session Claude executables to their owning launcher contract', async () => {
    const claude = createBuiltinProviders().find((provider) => provider.descriptor.id === 'claude')!;

    await claude.createSession({
      cwd: '/work/repo',
      host,
      agentOptions: { executable: '/opt/ai' },
    });

    expect(adapters.preflightClaudeLaunch).not.toHaveBeenCalled();
    expect(adapters.createClaudeSession).toHaveBeenCalledWith(expect.objectContaining({ executable: '/opt/ai' }));
  });

  it('still preflights custom-named Claude wrappers', async () => {
    const claude = createBuiltinProviders({ executables: { claude: '/opt/company-claude' } }).find(
      (provider) => provider.descriptor.id === 'claude',
    )!;

    await claude.createSession({ cwd: '/work/repo', host });

    expect(adapters.preflightClaudeLaunch).toHaveBeenCalledWith(
      expect.objectContaining({ executable: '/opt/company-claude' }),
    );
  });

  it('declares that the Claude adapter classifies what it does not run as a session', () => {
    const claude = createBuiltinProviders().find((provider) => provider.descriptor.id === 'claude')!;
    expect(claude.launch!.provider.nativeInvocation!.classifies).toBe(true);
  });

  it('takes from a Claude shell every variable that changes what the session is, and nothing else', () => {
    const claude = createBuiltinProviders().find((provider) => provider.descriptor.id === 'claude')!;
    // The switches stand for --bare, --safe-mode and --restricted; the session inherits them at exec.
    expect(claude.launch!.provider.nativeInvocation!.environmentVariables).toEqual([
      'CLAUDE_CONFIG_DIR',
      'CLAUDE_CODE_SIMPLE',
      'CLAUDE_CODE_SAFE_MODE',
      'CLAUDE_CODE_RESTRICTED',
    ]);
  });

  it('prepares a typed Claude launch as typed: the person’s name, their arguments and prompt, their permission mode only', async () => {
    const claude = createBuiltinProviders({ executables: { claude: '/opt/claude' } }).find(
      (provider) => provider.descriptor.id === 'claude',
    )!;
    await claude.prepareSession!({
      cwd: '/work/repo',
      title: 'host title',
      host,
      agentOptions: {
        typed: true,
        title: 'mine',
        carriedArgs: ['--dangerously-skip-permissions', '--verbose'],
        prompt: ['fix the bug'],
        readsNoSettingsFiles: true,
      },
    });
    expect(adapters.preflightClaudeLaunch).toHaveBeenCalledWith(expect.objectContaining({ title: true }));
    expect(adapters.prepareClaudeTuiSession).toHaveBeenLastCalledWith(
      expect.objectContaining({
        title: 'mine',
        permissionMode: null,
        carriedArgs: ['--dangerously-skip-permissions', '--verbose'],
        prompt: ['fix the bug'],
        readsNoSettingsFiles: true,
      }),
    );

    await claude.prepareSession!({ cwd: '/work/repo', host, agentOptions: { typed: true, permissionMode: 'plan' } });
    expect(adapters.prepareClaudeTuiSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ permissionMode: 'plan' }),
    );

    // A host's own preparation is not typed: its permission mode is its own, defaulted downstream.
    await claude.prepareSession!({ cwd: '/work/repo', title: 'host title', host, agentOptions: { model: 'sonnet' } });
    expect(adapters.prepareClaudeTuiSession).toHaveBeenLastCalledWith(
      expect.objectContaining({
        title: 'host title',
        permissionMode: undefined,
        carriedArgs: undefined,
        prompt: undefined,
      }),
    );
    // Typed or a host's own, the provider leaves hooks off to the adapter, which refuses every launch it would blind.
    for (const [options] of adapters.prepareClaudeTuiSession.mock.calls) {
      expect(options).not.toHaveProperty('refuseHooksOff');
    }
  });

  it('reads what a person typed from the invocation, never from the profile binding’s empty argv', async () => {
    const claude = createBuiltinProviders({ executables: { claude: '/opt/claude' } }).find(
      (provider) => provider.descriptor.id === 'claude',
    )!;
    const profile: AgentProfile = {
      id: 'p1',
      provider: 'claude',
      label: 'Work',
      kind: 'managed',
      dataRoot: '/roots/claude/p1',
      createdAt: '2026-09-27T00:00:00.000Z',
    };
    vi.mocked(claude.profiles!.bindingEnvironment).mockReturnValue({ CLAUDE_CONFIG_DIR: '/roots/claude/p1' });
    // The empty argv the binding normalizes is itself a typed launch.
    adapters.normalizeClaudeNativeInvocation.mockReturnValue({
      status: 'accepted',
      options: { typed: true, configDir: '/roots/claude/p1' },
    } as ReturnType<typeof adapters.normalizeClaudeNativeInvocation>);

    await claude.prepareSession!({
      cwd: '/work/repo',
      host,
      profile,
      agentOptions: { typed: true, carriedArgs: ['--verbose'], prompt: ['fix it'] },
    });
    expect(adapters.prepareClaudeTuiSession).toHaveBeenLastCalledWith(
      expect.objectContaining({
        configDir: '/roots/claude/p1',
        permissionMode: null,
        carriedArgs: ['--verbose'],
        prompt: ['fix it'],
      }),
    );

    await claude.prepareSession!({ cwd: '/work/repo', host, profile, agentOptions: { permissionMode: 'plan' } });
    expect(adapters.prepareClaudeTuiSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ configDir: '/roots/claude/p1', permissionMode: 'plan' }),
    );
    await claude.prepareSession!({ cwd: '/work/repo', host, profile });
    expect(adapters.prepareClaudeTuiSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ configDir: '/roots/claude/p1', permissionMode: undefined }),
    );
    for (const [options] of adapters.prepareClaudeTuiSession.mock.calls) {
      expect(options).not.toHaveProperty('refuseHooksOff');
    }
  });

  it('carries the Claude adapter’s refusal through the provider and the runtime to the failure a host reads', async () => {
    const { ClaudeHooksOffError } = await vi.importActual<typeof import('@vibefield/puppeteer-adapter-claude')>(
      '@vibefield/puppeteer-adapter-claude',
    );
    adapters.prepareClaudeTuiSession.mockRejectedValueOnce(
      new ClaudeHooksOffError('user', '/home/someone/.claude/settings.json'),
    );
    const runtime = createBuiltinAgentRuntime({ host, defaultCwd: tmpdir() });
    const refused = await runtime.prepareInvocation({
      providerId: 'claude',
      cwd: tmpdir(),
      argv: [],
      environment: {},
      implementation: { kind: 'native' },
    });
    expect('error' in refused && refused.error).toEqual({
      code: 'AGENT_LAUNCH_REFUSED',
      message: 'your user settings turn hooks off (disableAllHooks), and a managed session is observed through hooks',
      refusal: { code: 'CLAUDE_HOOKS_OFF' },
    });
    // The error's other fields are the reporter's: the settings file's path does not reach the failure.
    expect(JSON.stringify(refused)).not.toContain('/home/someone');
    await runtime.dispose();
  });

  it('exposes provider-level account usage independently of sessions', async () => {
    const providers = createBuiltinProviders({
      executables: { codex: '/opt/codex', antigravity: '/opt/agy', grok: '/opt/grok' },
    });
    const claude = providers.find((provider) => provider.descriptor.id === 'claude')!;
    const codex = providers.find((provider) => provider.descriptor.id === 'codex')!;
    const acp = providers.find((provider) => provider.descriptor.id === 'acp')!;
    const grok = providers.find((provider) => provider.descriptor.id === 'grok')!;
    const antigravity = providers.find((provider) => provider.descriptor.id === 'antigravity')!;
    const kimi = providers.find((provider) => provider.descriptor.id === 'kimi')!;

    await claude.accountUsage!.fetch();
    await codex.accountUsage!.fetch();
    await grok.accountUsage!.fetch();
    await antigravity.accountUsage!.fetch();
    await kimi.accountUsage!.fetch();

    expect(adapters.fetchClaudeAccountUsage).toHaveBeenCalledWith();
    expect(adapters.fetchCodexAccountUsage).toHaveBeenCalledWith({ executable: '/opt/codex' });
    expect(adapters.fetchGrokAccountUsage).toHaveBeenCalledWith({ executable: '/opt/grok' });
    expect(adapters.fetchAntigravityAccountUsage).toHaveBeenCalledWith({ executable: '/opt/agy' });
    expect(adapters.fetchKimiAccountUsage).toHaveBeenCalledWith();
    expect(acp.accountUsage).toBeUndefined();
    expect(claude.accountUsage?.subscribe).toEqual(expect.any(Function));
    expect(codex.accountUsage?.subscribe).toBeUndefined();
    expect(antigravity.accountUsage?.subscribe).toBeUndefined();
    expect(kimi.accountUsage?.subscribe).toBeUndefined();
  });

  it('advertises only durable Imposter routes and resolves opaque continuation topology in adapters', () => {
    const providers = createBuiltinProviders({ imposterExecutable: '/opt/ai' });
    const imposterProviders = providers
      .filter((provider) => provider.launch?.provider.nativeInvocation?.imposter)
      .map((provider) => [provider.descriptor.id, provider.launch!.provider.nativeInvocation!.imposter] as const);

    expect(imposterProviders).toEqual([
      ['claude', { state: 'isolated-root' }],
      ['codex', { state: 'isolated-root' }],
      ['grok', { state: 'isolated-root' }],
      ['kimi', { state: 'isolated-root' }],
      ['opencode', { state: 'isolated-root' }],
      ['antigravity', { state: 'isolated-root' }],
      ['copilot', { state: 'isolated-root' }],
      ['pi', { state: 'isolated-root' }],
    ]);
    const opencode = providers.find((provider) => provider.descriptor.id === 'opencode')!;
    opencode.launch!.continuation!.restore('opaque-state', { cwd: '/repo' });
    expect(adapters.restoreOpenCodeContinuationState).toHaveBeenCalledWith('opaque-state', {
      imposterExecutable: '/opt/ai',
    });
  });

  it('forwards Codex safety posture to the native-TUI thread bootstrap', async () => {
    const codex = createBuiltinProviders({ executables: { codex: '/opt/codex' } }).find(
      (provider) => provider.descriptor.id === 'codex',
    )!;

    const onApproval = vi.fn(() => 'approved' as const);
    await codex.createSession({
      cwd: '/work/repo',
      host,
      agentOptions: { model: 'gpt-5.6-sol', sandbox: 'read-only', approvalPolicy: 'never', onApproval },
    });

    expect(adapters.createCodexTuiSession).toHaveBeenCalledWith({
      cwd: '/work/repo',
      resume: undefined,
      executable: '/opt/codex',
      host,
      model: 'gpt-5.6-sol',
      sandbox: 'read-only',
      approvalPolicy: 'never',
      onApproval,
    });
  });

  it('forwards generic ACP capabilities, approvals, and elicitations through a configured connector', async () => {
    const connector = vi.fn() as unknown as AcpConnector;
    const onApproval = vi.fn(() => 'approved' as const);
    const onElicitation = vi.fn(() => ({ action: 'decline' as const }));
    const clientCapabilities = { terminal: true };
    const acp = createBuiltinProviders({ acpConnector: connector }).find(
      (provider) => provider.descriptor.id === 'acp',
    )!;

    await acp.createSession({
      cwd: '/work/repo',
      resume: 'session-1',
      host,
      agentOptions: { clientCapabilities, onApproval, onElicitation },
    });

    expect(adapters.createAcpSession).toHaveBeenCalledWith({
      cwd: '/work/repo',
      resume: 'session-1',
      connector,
      clientCapabilities,
      onApproval,
      onElicitation,
    });
  });

  it('forwards Grok model, effort, safety posture, capabilities, approvals, and elicitations', async () => {
    const onApproval = vi.fn(() => 'denied' as const);
    const onElicitation = vi.fn(() => ({ action: 'decline' as const }));
    const clientCapabilities = { terminal: true };
    const providers = createBuiltinProviders({ executables: { grok: '/opt/grok' } });
    const grok = providers.find((provider) => provider.descriptor.id === 'grok')!;

    await grok.createSession({
      cwd: '/work/repo',
      host,
      agentOptions: {
        model: 'grok-code-fast',
        effort: 'low',
        permissionMode: 'plan',
        sandbox: 'workspace-write',
        clientCapabilities,
        onApproval,
        onElicitation,
      },
    });

    expect(adapters.createGrokBackend).toHaveBeenCalledWith({ executable: '/opt/grok', host });
    const backend = adapters.createGrokBackend.mock.results[0]!.value;
    expect(backend.createSession).toHaveBeenCalledWith({
      cwd: '/work/repo',
      resume: undefined,
      model: 'grok-code-fast',
      effort: 'low',
      permissionMode: 'plan',
      sandbox: 'workspace-write',
      clientCapabilities,
      onApproval,
      onElicitation,
    });
  });

  it('isolates and reuses Grok backends by per-session executable and environment', async () => {
    const providers = createBuiltinProviders({ executables: { grok: '/opt/grok' } });
    const grok = providers.find((provider) => provider.descriptor.id === 'grok')!;
    const appServerEnv = { AI_PERSONA: 'grok', GROK_HOME: '/tmp/grok-home' };

    await grok.createSession({
      cwd: '/work/repo',
      host,
      agentOptions: { executable: '/opt/ai', appServerEnv },
    });
    await grok.prepareSession!({
      cwd: '/work/repo',
      host,
      agentOptions: {
        executable: '/opt/ai',
        appServerEnv: { GROK_HOME: '/tmp/grok-home', AI_PERSONA: 'grok' },
      },
    });

    expect(adapters.createGrokBackend).toHaveBeenCalledTimes(1);
    expect(adapters.createGrokBackend).toHaveBeenCalledWith({ executable: '/opt/ai', appServerEnv, host });
  });

  it('forwards Kimi native launch, durable-store, and permission options', async () => {
    const kimi = createBuiltinProviders({ executables: { kimi: '/opt/kimi' } }).find(
      (provider) => provider.descriptor.id === 'kimi',
    )!;
    const env = { KIMI_CODE_HOME: '/tmp/kimi-home', AI_PERSONA: 'kimi' };

    await kimi.createSession({
      cwd: '/work/repo',
      resume: 'session-1',
      title: 'review',
      host,
      agentOptions: {
        env,
        kimiHome: '/tmp/kimi-home',
        model: 'kimi-for-coding',
        permissionMode: 'auto',
        plan: true,
        pollIntervalMs: 25,
      },
    });

    expect(adapters.createKimiTuiSession).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: '/work/repo',
        resume: 'session-1',
        host,
        executable: '/opt/kimi',
        env,
        kimiHome: '/tmp/kimi-home',
        model: 'kimi-for-coding',
        permissionMode: 'auto',
        plan: true,
        pollIntervalMs: 25,
      }),
    );
    expect(kimi.accountUsage?.provider.id).toBe('kimi');
  });

  it('tells Kimi and Antigravity a run owns its root only under a profile that binds one of its own', async () => {
    const providers = createBuiltinProviders({ executables: { kimi: '/opt/kimi', antigravity: '/opt/agy' } });
    const doors = [
      ['kimi', adapters.createKimiTuiSession, adapters.prepareKimiTuiSession],
      ['antigravity', adapters.createAntigravityTuiSession, adapters.prepareAntigravityTuiSession],
    ] as const;
    for (const [id, create, prepare] of doors) {
      const provider = providers.find(({ descriptor }) => descriptor.id === id)!;
      const nativeDefault: AgentProfile = {
        id: `${id}:native-default`,
        provider: id,
        label: 'Default',
        kind: 'native-default',
        dataRoot: `/home/${id}`,
        createdAt: '2026-11-27T00:00:00.000Z',
      };
      const managed: AgentProfile = {
        ...nativeDefault,
        id: 'p1',
        label: 'Work',
        kind: 'managed',
        dataRoot: `/roots/${id}`,
      };
      const binding = vi.mocked(provider.profiles!.bindingEnvironment);
      // the native default binds nothing: the person's own root, which other terminals write too
      binding.mockReturnValue({});
      await provider.createSession({ cwd: '/work/repo', host, profile: nativeDefault });
      await provider.prepareSession!({ cwd: '/work/repo', host, profile: nativeDefault });
      // no profile at all
      await provider.createSession({ cwd: '/work/repo', host });
      for (const call of [...create.mock.calls, ...prepare.mock.calls]) expect(call[0]).not.toHaveProperty('ownedRoot');
      create.mockClear();
      prepare.mockClear();
      // a managed profile binds its own root
      binding.mockReturnValue({ ROOT: `/roots/${id}` });
      await provider.createSession({ cwd: '/work/repo', host, profile: managed });
      await provider.prepareSession!({ cwd: '/work/repo', host, profile: managed });
      expect(binding).toHaveBeenCalledWith(managed);
      expect(create).toHaveBeenCalledWith(expect.objectContaining({ ownedRoot: true }));
      expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ ownedRoot: true }));
      binding.mockReset();
      binding.mockReturnValue({});
    }
  });

  it('forwards OpenCode private-backend, model, and permission options', async () => {
    const opencode = createBuiltinProviders({ executables: { opencode: '/opt/opencode' } }).find(
      (provider) => provider.descriptor.id === 'opencode',
    )!;
    const env = { OPENCODE_CONFIG_DIR: '/tmp/opencode-config' };
    const model = { providerID: 'imposter', modelID: 'opencode-imposter', variant: 'fast' };
    const permission = [{ permission: '*', pattern: '*', action: 'allow' }];

    await opencode.createSession({
      cwd: '/work/repo',
      resume: 'ses_existing',
      title: 'review',
      host,
      agentOptions: {
        env,
        agent: 'reviewer',
        experimentalV2DataHome: '/tmp/opencode-v2',
        model,
        permission,
        contextWindowCapacityTokens: 128_000,
        promptConfirmationTimeoutMs: 250,
        backendStartupTimeoutMs: 1_000,
        backendShutdownTimeoutMs: 500,
        reconnectDelayMs: 25,
      },
    });

    expect(adapters.createOpenCodeTuiSession).toHaveBeenCalledWith({
      cwd: '/work/repo',
      resume: 'ses_existing',
      title: 'review',
      host,
      executable: '/opt/opencode',
      env,
      agent: 'reviewer',
      experimentalV2DataHome: '/tmp/opencode-v2',
      model,
      permission,
      contextWindowCapacityTokens: 128_000,
      promptConfirmationTimeoutMs: 250,
      backendStartupTimeoutMs: 1_000,
      backendShutdownTimeoutMs: 500,
      reconnectDelayMs: 25,
    });
    expect(opencode.accountUsage).toBeUndefined();
  });

  it('forwards Hermes isolated-home, gateway, and attach options', async () => {
    const hermes = createBuiltinProviders({ executables: { hermes: '/opt/hermes' } }).find(
      (provider) => provider.descriptor.id === 'hermes',
    )!;
    const env = { HERMES_HOME: '/tmp/hermes-home', AI_PERSONA: 'hermes' };

    await hermes.createSession({
      cwd: '/work/repo',
      resume: '20260812_132919_ae981b',
      host,
      agentOptions: {
        env,
        hermesHome: '/tmp/hermes-home',
        python: '/opt/python',
        gatewayUrl: 'ws://127.0.0.1:9/api/ws',
        gatewayToken: 'joined-token',
        promptConfirmationTimeoutMs: 250,
      },
    });

    expect(adapters.createHermesTuiSession).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: '/work/repo',
        resume: '20260812_132919_ae981b',
        host,
        executable: '/opt/hermes',
        env,
        hermesHome: '/tmp/hermes-home',
        python: '/opt/python',
        gatewayUrl: 'ws://127.0.0.1:9/api/ws',
        gatewayToken: 'joined-token',
        promptConfirmationTimeoutMs: 250,
      }),
    );
    expect(hermes.accountUsage).toBeUndefined();
  });

  it('forwards Antigravity, Copilot, and Pi native launch options without consumer-side recipes', async () => {
    const providers = createBuiltinProviders({
      executables: {
        antigravity: '/opt/agy',
        copilot: '/opt/copilot',
        pi: '/opt/pi',
      },
    });
    const antigravity = providers.find((provider) => provider.descriptor.id === 'antigravity')!;
    const copilot = providers.find((provider) => provider.descriptor.id === 'copilot')!;
    const pi = providers.find((provider) => provider.descriptor.id === 'pi')!;

    await antigravity.createSession({
      cwd: '/work/repo',
      resume: 'conversation-1',
      host,
      agentOptions: {
        dataRoot: '/tmp/antigravity-data',
        model: 'gemini-pro',
        effort: 'high',
        mode: 'plan',
        skipPermissions: true,
      },
    });
    expect(adapters.createAntigravityTuiSession).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: '/work/repo',
        resume: 'conversation-1',
        host,
        executable: '/opt/agy',
        dataRoot: '/tmp/antigravity-data',
        model: 'gemini-pro',
        effort: 'high',
        mode: 'plan',
        skipPermissions: true,
      }),
    );

    await copilot.createSession({
      cwd: '/work/repo',
      resume: 'session-1',
      title: 'review',
      host,
      agentOptions: {
        copilotHome: '/tmp/copilot-home',
        sandbox: true,
        name: 'native-review',
        model: 'gpt-5',
        effort: 'high',
        mode: 'autopilot',
        allowAll: true,
      },
    });
    expect(adapters.createCopilotTuiSession).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: '/work/repo',
        resume: 'session-1',
        title: 'native-review',
        host,
        executable: '/opt/copilot',
        copilotHome: '/tmp/copilot-home',
        sandbox: true,
        model: 'gpt-5',
        effort: 'high',
        mode: 'autopilot',
        allowAll: true,
      }),
    );

    await pi.createSession({
      cwd: '/work/repo',
      resume: 'session-2',
      title: 'review',
      host,
      agentOptions: {
        sessionDir: '/tmp/pi-sessions',
        provider: 'openai',
        model: 'gpt-5',
        thinking: 'high',
      },
    });
    expect(adapters.createPiTuiSession).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: '/work/repo',
        resume: 'session-2',
        host,
        executable: '/opt/pi',
        sessionDir: '/tmp/pi-sessions',
        provider: 'openai',
        model: 'gpt-5',
        thinking: 'high',
        name: 'review',
      }),
    );

    await antigravity.prepareSession!({ cwd: '/work/repo', host });
    await copilot.prepareSession!({
      cwd: '/work/repo',
      title: 'consumer-title',
      host,
      agentOptions: { name: 'native-title', sandbox: true },
    });
    await pi.prepareSession!({ cwd: '/work/repo', host });
    expect(adapters.prepareAntigravityTuiSession).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: '/work/repo', executable: '/opt/agy', host }),
    );
    expect(adapters.prepareCopilotTuiSession).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: '/work/repo',
        executable: '/opt/copilot',
        title: 'native-title',
        sandbox: true,
        host,
      }),
    );
    expect(adapters.preparePiTuiSession).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: '/work/repo', executable: '/opt/pi', host }),
    );
  });

  it('exposes prepare/adopt for native providers while generic ACP stays explicitly unsupported', async () => {
    const providers = createBuiltinProviders({
      executables: {
        claude: '/opt/claude',
        codex: '/opt/codex',
        grok: '/opt/grok',
        kimi: '/opt/kimi',
        opencode: '/opt/opencode',
        hermes: '/opt/hermes',
      },
    });
    const claude = providers.find((provider) => provider.descriptor.id === 'claude')!;
    const codex = providers.find((provider) => provider.descriptor.id === 'codex')!;
    const acp = providers.find((provider) => provider.descriptor.id === 'acp')!;
    const grok = providers.find((provider) => provider.descriptor.id === 'grok')!;
    const kimi = providers.find((provider) => provider.descriptor.id === 'kimi')!;
    const opencode = providers.find((provider) => provider.descriptor.id === 'opencode')!;
    const hermes = providers.find((provider) => provider.descriptor.id === 'hermes')!;

    const claudePrepared = await claude.prepareSession!({
      cwd: '/work/repo',
      title: 'review',
      host,
      ingress: { port: 4242, token: 'prepared-ingress' },
      agentOptions: {
        model: 'sonnet',
        ultracode: false,
        permissionMode: 'plan',
        configDir: '/work/claude-config',
        fileChangeMatcher: '.env',
      },
    });
    expect(adapters.prepareClaudeTuiSession).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: '/work/repo',
        title: 'review',
        executable: '/opt/claude',
        providerVersion: '2.1.226',
        model: 'sonnet',
        ultracode: false,
        permissionMode: 'plan',
        configDir: '/work/claude-config',
        fileChangeMatcher: '.env',
        observeSubagentStatus: true,
        ingress: { port: 4242, token: 'prepared-ingress' },
      }),
    );
    expect(claudePrepared.launch).toEqual({
      command: '/opt/claude',
      args: ['--prepared'],
      cwd: '/work/repo',
      env: { SECRET: 'value' },
    });

    await codex.prepareSession!({ cwd: '/work/repo', host, agentOptions: { sandbox: 'read-only' } });
    expect(adapters.prepareCodexTuiSession).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: '/work/repo', executable: '/opt/codex', sandbox: 'read-only', host }),
    );

    const onApproval = vi.fn(() => 'approved' as const);
    await grok.prepareSession!({
      cwd: '/work/repo',
      host,
      agentOptions: { permissionMode: 'plan', onApproval },
    });
    const backend = adapters.createGrokBackend.mock.results[0]!.value;
    expect(backend.prepareSession).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: '/work/repo', permissionMode: 'plan', onApproval }),
    );
    await kimi.prepareSession!({
      cwd: '/work/repo',
      host,
      agentOptions: { permissionMode: 'yolo', agent: 'reviewer' },
    });
    expect(adapters.prepareKimiTuiSession).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: '/work/repo',
        executable: '/opt/kimi',
        permissionMode: 'yolo',
        agent: 'reviewer',
        host,
      }),
    );
    await opencode.prepareSession!({
      cwd: '/work/repo',
      title: 'review',
      host,
      agentOptions: { agent: 'reviewer', experimentalV2DataHome: '/tmp/opencode-v2', reconnectDelayMs: 25 },
    });
    expect(adapters.prepareOpenCodeTuiSession).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: '/work/repo',
        title: 'review',
        executable: '/opt/opencode',
        agent: 'reviewer',
        experimentalV2DataHome: '/tmp/opencode-v2',
        reconnectDelayMs: 25,
        host,
      }),
    );
    await hermes.prepareSession!({
      cwd: '/work/repo',
      host,
      agentOptions: {
        hermesHome: '/tmp/hermes-home',
        yolo: true,
        gatewayUrl: 'ws://127.0.0.1:9/api/ws',
        gatewayToken: 'joined-token',
      },
    });
    expect(adapters.prepareHermesTuiSession).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: '/work/repo',
        executable: '/opt/hermes',
        hermesHome: '/tmp/hermes-home',
        yolo: true,
        gatewayUrl: 'ws://127.0.0.1:9/api/ws',
        gatewayToken: 'joined-token',
        host,
      }),
    );
    expect(acp.prepareSession).toBeUndefined();
  });
});

const typedClaudeRequest: BuiltinCreateAgentSessionOptions = {
  agent: 'claude',
  agentOptions: { model: 'sonnet', permissionMode: 'plan' },
};
void typedClaudeRequest;

const mismatchedRequest: BuiltinCreateAgentSessionOptions = {
  agent: 'claude',
  // @ts-expect-error a Codex sandbox is not a Claude launch option
  agentOptions: { sandbox: 'read-only' },
};
void mismatchedRequest;

const typedConnector = vi.fn() as unknown as AcpConnector;
const typedAcpRequest: BuiltinCreateAgentSessionOptions = {
  agent: 'acp',
  agentOptions: { connector: typedConnector, clientCapabilities: { terminal: true }, onApproval: () => 'approved' },
};
void typedAcpRequest;

const typedGrokRequest: BuiltinCreateAgentSessionOptions = {
  agent: 'grok',
  agentOptions: { model: 'grok-code-fast', permissionMode: 'plan', sandbox: 'workspace-write' },
};
void typedGrokRequest;

const typedKimiRequest: BuiltinCreateAgentSessionOptions = {
  agent: 'kimi',
  agentOptions: { model: 'kimi-for-coding', permissionMode: 'auto', plan: true },
};
void typedKimiRequest;

const typedOpenCodeRequest: BuiltinCreateAgentSessionOptions = {
  agent: 'opencode',
  agentOptions: {
    agent: 'reviewer',
    model: { providerID: 'openai', modelID: 'gpt-5' },
    permission: [{ permission: '*', pattern: '*', action: 'ask' }],
  },
};
void typedOpenCodeRequest;

const typedHermesRequest: BuiltinCreateAgentSessionOptions = {
  agent: 'hermes',
  agentOptions: { yolo: false },
};
void typedHermesRequest;

const typedAntigravityRequest: BuiltinCreateAgentSessionOptions = {
  agent: 'antigravity',
  agentOptions: { model: 'gemini-pro', effort: 'high', mode: 'plan' },
};
void typedAntigravityRequest;

const typedCopilotRequest: BuiltinCreateAgentSessionOptions = {
  agent: 'copilot',
  agentOptions: { model: 'gpt-5', effort: 'high', mode: 'autopilot' },
};
void typedCopilotRequest;

const typedPiRequest: BuiltinCreateAgentSessionOptions = {
  agent: 'pi',
  agentOptions: { provider: 'openai', model: 'gpt-5', thinking: 'high' },
};
void typedPiRequest;

type BuiltinPrepareRequest = Parameters<BuiltinAgentRuntime['prepareSession']>[0];
const typedCodexPreparation: BuiltinPrepareRequest = {
  agent: 'codex',
  agentOptions: { model: 'gpt-5.6-sol', sandbox: 'read-only', onApproval: () => 'denied' },
};
void typedCodexPreparation;

const mismatchedPreparation: BuiltinPrepareRequest = {
  agent: 'grok',
  // @ts-expect-error a Codex approvalPolicy is not a Grok launch option
  agentOptions: { approvalPolicy: 'never' },
};
void mismatchedPreparation;

describe('stable ingress (AR-4 / PU-1)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    adapters.createClaudeAccountUsageService.mockReturnValue({
      provider: {
        id: 'claude',
        label: 'Claude',
        refresh: { pollIntervalMs: 30 * 60_000, pushUpdatePollIntervalMs: 30 * 60_000 },
      },
      fetch: adapters.fetchClaudeAccountUsage,
      subscribe: adapters.subscribeClaudeAccountUsage,
    });
    adapters.createCodexAccountUsageService.mockImplementation((options: { executable?: string } = {}) => ({
      provider: { id: 'codex', label: 'Codex', refresh: { pollIntervalMs: 60_000 } },
      fetch: () => adapters.fetchCodexAccountUsage(options),
    }));
    adapters.createGrokAccountUsageService.mockImplementation((options: { executable?: string } = {}) => ({
      provider: { id: 'grok', label: 'Grok', refresh: { pollIntervalMs: 15 * 60_000 } },
      fetch: () => adapters.fetchGrokAccountUsage(options),
    }));
    adapters.createAntigravityAccountUsageService.mockImplementation((options: { executable?: string } = {}) => ({
      provider: { id: 'antigravity', label: 'Antigravity', refresh: { pollIntervalMs: 5 * 60_000 } },
      fetch: () => adapters.fetchAntigravityAccountUsage(options),
    }));
    adapters.createKimiAccountUsageService.mockReturnValue({
      provider: { id: 'kimi', label: 'Kimi', refresh: { pollIntervalMs: 5 * 60_000 } },
      fetch: adapters.fetchKimiAccountUsage,
    });
    adapters.createClaudeSession.mockResolvedValue(fakeSession('claude'));
    adapters.attachClaudeTuiSession.mockResolvedValue(fakeSession('claude'));
    adapters.preflightClaudeLaunch.mockImplementation(async ({ executable }: { executable?: string }) => ({
      executable: executable ?? 'claude',
    }));
  });

  it('forwards the host ingress through Claude createSession and exposes attachSession on Claude only', async () => {
    const providers = createBuiltinProviders({ executables: { claude: '/opt/claude' } });
    const claude = providers.find((provider) => provider.descriptor.id === 'claude')!;
    const onBound = vi.fn();
    await claude.createSession({ cwd: '/work/repo', host, ingress: { port: 4242, token: 'pinned', onBound } });
    expect(adapters.createClaudeSession).toHaveBeenCalledWith(
      expect.objectContaining({ ingress: { port: 4242, token: 'pinned', onBound } }),
    );

    expect(typeof claude.attachSession).toBe('function');
    for (const provider of providers) {
      if (provider.descriptor.id !== 'claude') expect(provider.attachSession).toBeUndefined();
    }
    await claude.attachSession!({
      sessionId: 'native-1',
      runtimeSessionId: 'pane-1',
      cwd: '/work/repo',
      host,
      ingress: { port: 4242, token: 'pinned' },
      agentOptions: { model: 'claude-fable-5' },
    });
    expect(adapters.attachClaudeTuiSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'native-1',
        runtimeSessionId: 'pane-1',
        cwd: '/work/repo',
        ingress: { port: 4242, token: 'pinned' },
        model: 'claude-fable-5',
        automate: host.automateTerminal,
      }),
    );
    // no record kept: the attach is handed none
    expect(adapters.attachClaudeTuiSession.mock.lastCall?.[0]).not.toHaveProperty('attachRecord');
    // the record the launch reported reaches the adapter as it was kept
    const attachRecord = { version: 1, state: JSON.stringify({ hookSpool: '/private/run/launch.hook-spool.jsonl' }) };
    await claude.attachSession!({
      sessionId: 'native-1',
      runtimeSessionId: 'pane-1',
      cwd: '/work/repo',
      host,
      ingress: { port: 4242, token: 'pinned' },
      attachRecord,
    });
    expect(adapters.attachClaudeTuiSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ sessionId: 'native-1', attachRecord }),
    );
  });

  it('hands Codex and Grok the host ingress on both launch doors, so a run helper can be named', async () => {
    adapters.createCodexTuiSession.mockResolvedValue(fakeSession('codex'));
    adapters.prepareCodexTuiSession.mockResolvedValue(fakePreparation('codex'));
    const grok = {
      createSession: vi.fn(async () => fakeSession('grok')),
      prepareSession: vi.fn(async () => fakePreparation('grok')),
      dispose: vi.fn(async () => undefined),
    };
    adapters.createGrokBackend.mockReturnValue(grok);
    const providers = createBuiltinProviders({ executables: { codex: '/opt/codex', grok: '/opt/grok' } });
    const ingress = { onHelperProcess: vi.fn() };
    const launch = { cwd: '/work/repo', host, ingress };
    for (const id of ['codex', 'grok']) {
      const provider = providers.find(({ descriptor }) => descriptor.id === id)!;
      await provider.createSession(launch);
      await provider.prepareSession!(launch);
    }
    for (const door of [
      adapters.createCodexTuiSession,
      adapters.prepareCodexTuiSession,
      grok.createSession,
      grok.prepareSession,
    ]) {
      expect(door).toHaveBeenCalledWith(expect.objectContaining({ ingress }));
    }
  });

  describe('a typed launch under withhold', () => {
    const servers = { field: { command: 'door' } };

    it('Claude: drops what the executable has no flag for and carries the receipt to the runtime', async () => {
      adapters.preflightClaudeLaunch.mockImplementation(
        async ({ executable, mcpServers }: { executable?: string; mcpServers: boolean }) => {
          if (mcpServers) {
            throw new AgentLaunchRefusedError('UNSUPPORTED_LAUNCH_FIELD', 'no flag', 'mcpServers');
          }
          return { executable: executable ?? 'claude' };
        },
      );
      adapters.prepareClaudeTuiSession.mockResolvedValue({
        ...fakePreparation('claude'),
        launch: { command: 'claude', args: [], cwd: '/work/repo', env: {} },
        briefingWithheld: [{ field: 'instructions', code: 'CONFLICTING_LAUNCH_FIELD' }],
      });
      const claude = createBuiltinProviders({ executables: { claude: '/opt/claude' } }).find(
        ({ descriptor }) => descriptor.id === 'claude',
      )!;
      const prepared = await claude.prepareSession!({
        cwd: '/work/repo',
        host,
        mcpServers: servers,
        allowTools: ['field/*'],
        instructions: 'role',
        briefingRefusal: 'withhold',
      });
      const [handed] = adapters.prepareClaudeTuiSession.mock.lastCall as unknown as [Record<string, unknown>];
      expect(handed).not.toHaveProperty('mcpServers');
      expect(handed).not.toHaveProperty('allowTools');
      expect(handed).toMatchObject({ instructions: 'role', briefingRefusal: 'withhold' });
      expect(prepared.briefingWithheld).toEqual([
        { field: 'mcpServers', code: 'UNSUPPORTED_LAUNCH_FIELD' },
        { field: 'allowTools', code: 'UNSUPPORTED_LAUNCH_FIELD' },
        { field: 'instructions', code: 'CONFLICTING_LAUNCH_FIELD' },
      ]);
    });

    it('Claude: still refuses by default', async () => {
      adapters.preflightClaudeLaunch.mockImplementation(async () => {
        throw new AgentLaunchRefusedError('UNSUPPORTED_LAUNCH_FIELD', 'no flag', 'mcpServers');
      });
      const claude = createBuiltinProviders({ executables: { claude: '/opt/claude' } }).find(
        ({ descriptor }) => descriptor.id === 'claude',
      )!;
      await expect(claude.prepareSession!({ cwd: '/work/repo', host, mcpServers: servers })).rejects.toMatchObject({
        code: 'UNSUPPORTED_LAUNCH_FIELD',
      });
    });

    it("hands Codex a typed resume's own word about its directory, and none from a profile binding", async () => {
      adapters.prepareCodexTuiSession.mockResolvedValue(fakePreparation('codex'));
      const codex = createBuiltinProviders({ executables: { codex: '/opt/codex' } }).find(
        ({ descriptor }) => descriptor.id === 'codex',
      )!;
      await codex.prepareSession!({ cwd: '/work/repo', host, resume: 't', agentOptions: { keepThreadCwd: true } });
      expect(adapters.prepareCodexTuiSession).toHaveBeenLastCalledWith(
        expect.objectContaining({ keepThreadCwd: true }),
      );
      await codex.prepareSession!({ cwd: '/work/repo', host, resume: 't' });
      expect(adapters.prepareCodexTuiSession).toHaveBeenLastCalledWith(
        expect.not.objectContaining({ keepThreadCwd: true }),
      );
    });

    it('hands the policy to Codex and Grok', async () => {
      adapters.prepareCodexTuiSession.mockResolvedValue(fakePreparation('codex'));
      const grok = {
        createSession: vi.fn(async () => fakeSession('grok')),
        prepareSession: vi.fn(async () => fakePreparation('grok')),
        dispose: vi.fn(async () => undefined),
      };
      adapters.createGrokBackend.mockReturnValue(grok);
      const providers = createBuiltinProviders({ executables: { codex: '/opt/codex', grok: '/opt/grok' } });
      for (const id of ['codex', 'grok']) {
        await providers.find(({ descriptor }) => descriptor.id === id)!.prepareSession!({
          cwd: '/work/repo',
          host,
          briefingRefusal: 'withhold',
        });
      }
      expect(adapters.prepareCodexTuiSession).toHaveBeenCalledWith(
        expect.objectContaining({ briefingRefusal: 'withhold' }),
      );
      expect(grok.prepareSession).toHaveBeenCalledWith(expect.objectContaining({ briefingRefusal: 'withhold' }));
    });
  });

  it('refuses a Claude attach without the ingress the process was launched against', async () => {
    const claude = createBuiltinProviders({ executables: { claude: '/opt/claude' } }).find(
      (provider) => provider.descriptor.id === 'claude',
    )!;
    await expect(
      claude.attachSession!({ sessionId: 'native-1', runtimeSessionId: 'pane-1', cwd: '/work/repo', host }),
    ).rejects.toThrow(/ingress/);
    expect(adapters.attachClaudeTuiSession).not.toHaveBeenCalled();
  });
});
