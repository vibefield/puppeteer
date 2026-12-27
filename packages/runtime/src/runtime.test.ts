import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AgentAttachRefusedError,
  AgentLaunchRefusedError,
  agentEventCategory,
  agentEventType,
  createAdapterEventCandidate,
  createEnvelopeStamper,
  type AccountUsageFetchResult,
  type AdapterEventCandidate,
  type AgentContextReading,
  type AgentEvent,
  type AgentEventEnvelope,
  type AgentHost,
  type AgentModelSwitchOffer,
  type AgentModelSwitchService,
  type AgentProfile,
  type AgentAdapterBinding,
  type AgentAttachRecord,
  type AgentVoiceService,
  type DistributionService,
  type InstallRecipe,
  type ObservationLevel,
  type ProfileService,
} from '@vibefield/puppeteer-core';
import type { AdapterMonitorObservationBatch } from '@vibefield/puppeteer-core/monitor-spi';
import { createActionRecorder, isOwnActionV2 } from '@vibefield/puppeteer-record';
import { createWorkspace } from '@vibefield/puppeteer-workspaces';
import {
  createFileCreationRequestRegistry,
  type CreationRequestClaim,
  type CreationRequestRegistry,
} from './identity/creation-registry.js';
import { MAX_REFUSAL_MESSAGE_LENGTH } from './host/spawn-through/protocol.js';
import { parseProfileRegistrySnapshot } from './profiles/registry.js';
import { createAgentRuntime } from './runtime.js';
import { AgentStateService } from './services/state-service.js';
import { installArgv } from './distribution/install.js';
import type { UpdateCommandRunner } from './distribution/update.js';
import type {
  AgentProvider,
  AgentProviderDisposeOptions,
  AgentSessionInfo,
  LaunchEnvironmentRequest,
  ProfileRegistrySnapshot,
  ProfileStore,
} from './types.js';

const itPosix = it.skipIf(process.platform === 'win32');

const host: AgentHost = {
  async spawnTerminal() {
    throw new Error('fake providers do not spawn');
  },
  async automateTerminal() {
    return { accepted: true };
  },
};

const execFileAsync = promisify(execFile);

function testEnvelope(
  event: AgentEvent,
  fields: Partial<Omit<AgentEventEnvelope, 'type' | 'category' | 'event'>> = {},
): AgentEventEnvelope {
  return {
    sequence: 1,
    sessionId: 'test-native',
    timestamp: new Date().toISOString(),
    monotonicTime: 1,
    source: 'native-protocol',
    confidence: 'authoritative',
    ...fields,
    type: agentEventType(event),
    category: agentEventCategory(event),
    event,
  };
}

function candidateFromEnvelope(envelope: AgentEventEnvelope): AdapterEventCandidate {
  const { sequence: _sequence, category: _category, ...candidate } = envelope;
  return candidate as AdapterEventCandidate;
}

afterEach(() => {
  vi.useRealTimers();
});

async function makeRepo(): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-repo-'));
  const run = (...args: string[]) => execFileAsync('git', ['-C', repo, ...args]);
  await run('init', '-b', 'main');
  await writeFile(join(repo, 'README.md'), 'hello\n');
  await run('add', '.');
  await run('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'init');
  return repo;
}

function fakeProvider(
  kind: string,
  handles: Map<string, { emit: (event: AgentEventEnvelope) => void }>,
  observation: ObservationLevel = 'structured',
): AgentProvider {
  let counter = 0;
  return {
    descriptor: { id: kind, label: kind },
    async createSession(): Promise<AgentAdapterBinding> {
      const n = ++counter;
      const runtimeSessionId = `${kind}-runtime-${n}`;
      const listeners = new Set<(event: AdapterEventCandidate) => void>();
      handles.set(runtimeSessionId, {
        emit: (event) => listeners.forEach((listener) => listener(candidateFromEnvelope(event))),
      });
      return {
        sessionId: `${kind}-native-${n}`,
        runtimeSessionId,
        observationLevel: () => observation,
        events: {
          onCandidate(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
        },
        services: {
          prompt: {
            async submit() {
              return { status: 'confirmed', turnId: `${kind}-turn` };
            },
          },
        },
        async dispose() {},
      };
    },
  };
}

function preparableProvider(
  kind: string,
  hooks: {
    prepareCount: number;
    adoptCount: number;
    disposeCount: number;
    preparedCwd?: string | undefined;
    preparedRuntimeRunId?: string | undefined;
    preparedProfile?: string | undefined;
    adoptionGate?: Promise<void> | undefined;
  },
): AgentProvider {
  const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
  const managed = fakeProvider(kind, handles);
  return {
    ...managed,
    async prepareSession(options) {
      hooks.prepareCount += 1;
      hooks.preparedCwd = options.cwd;
      hooks.preparedRuntimeRunId = options.runtimeRunId;
      hooks.preparedProfile = options.profile?.id;
      const sessionId = `${kind}-prepared-${hooks.prepareCount}`;
      let disposed = false;
      let adopted: AgentAdapterBinding | undefined;
      return {
        sessionId,
        launch: {
          command: `/opt/${kind}`,
          args: ['--session-id', sessionId],
          cwd: options.cwd,
          env: { PREPARED_TOKEN: 'secret' },
        },
        async adopt(runtimeSessionId) {
          hooks.adoptCount += 1;
          await hooks.adoptionGate;
          if (adopted) return adopted;
          const listeners = new Set<(event: AdapterEventCandidate) => void>();
          adopted = {
            sessionId,
            runtimeSessionId,
            observationLevel: () => 'structured',
            events: {
              onCandidate(listener) {
                listeners.add(listener);
                return () => listeners.delete(listener);
              },
            },
            services: {
              prompt: {
                async submit() {
                  return { status: 'confirmed', turnId: `${kind}-turn` };
                },
              },
            },
            async dispose() {
              if (disposed) return;
              disposed = true;
              hooks.disposeCount += 1;
            },
          };
          return adopted!;
        },
        async dispose() {
          if (disposed) return;
          disposed = true;
          hooks.disposeCount += 1;
        },
      };
    },
  };
}

function sessionHarness(
  sessionId: string,
  runtimeSessionId: string,
): {
  session: AgentAdapterBinding;
  emit: (event: AgentEventEnvelope) => void;
} {
  const listeners = new Set<(event: AdapterEventCandidate) => void>();
  return {
    session: {
      sessionId,
      runtimeSessionId,
      observationLevel: () => 'structured',
      events: {
        onCandidate(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
      services: {
        prompt: {
          async submit() {
            return { status: 'confirmed' };
          },
        },
      },
      async dispose() {},
    },
    emit: (event) => listeners.forEach((listener) => listener(candidateFromEnvelope(event))),
  };
}

function standaloneSession(sessionId: string, runtimeSessionId: string): AgentAdapterBinding {
  return sessionHarness(sessionId, runtimeSessionId).session;
}

/** A provider-neutral profile capability whose binding variable is its own root. */
function exampleProfileService(id = 'example', label = 'Example'): ProfileService {
  const variable = `${id.toUpperCase()}_HOME`;
  return {
    provider: {
      id,
      label,
      support: {
        supported: true,
        identity: 'native-status',
        sharedSurfaces: [],
        nativeDefaultRoot: `/home/user/.${id}`,
      },
    },
    bindingEnvironment: (profile) => (profile.kind === 'native-default' ? {} : { [variable]: profile.dataRoot }),
    observationRoot: (profile) => (profile.kind === 'native-default' ? `/home/user/.${id}` : profile.dataRoot),
    loginInvocation: (_profile, options) => ({ command: id, args: ['login'], cwd: options.cwd }),
    async verify() {
      return {
        loggedIn: true,
        verifiedAt: '2026-09-06T12:00:00.000Z',
        source: { kind: 'native-status', stability: 'documented' },
      };
    },
  };
}

function memoryProfileStore(): ProfileStore {
  let snapshot: ProfileRegistrySnapshot | undefined;
  return {
    async load() {
      return snapshot;
    },
    async save(next) {
      snapshot = next;
    },
  };
}

describe('createAgentRuntime', () => {
  it('normalizes native invocations and resumes opaque continuations without provider quirks in callers', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-launch-'));
    const hooks = { prepareCount: 0, adoptCount: 0, disposeCount: 0 };
    const normalizeInvocation = vi.fn(() => ({
      status: 'accepted' as const,
      resume: 'native-selected',
      options: { profileRoot: '/profiles/example' },
    }));
    const restore = vi.fn((state: string | undefined) => ({ profileRoot: JSON.parse(state!).profileRoot }));
    const provider: AgentProvider = {
      ...preparableProvider('example', hooks),
      descriptor: { id: 'example', label: 'Example' },
      launch: {
        provider: {
          id: 'example',
          label: 'Example',
          resume: true,
          nativeInvocation: {
            commands: [{ name: 'example', executable: '/opt/example' }],
            environmentVariables: ['EXAMPLE_HOME'],
            imposter: { state: 'isolated-root' },
          },
        },
        normalizeInvocation,
        continuation: {
          capture: ({ agentOptions }) => {
            const profileRoot = (agentOptions as { profileRoot?: string } | undefined)?.profileRoot;
            return profileRoot ? JSON.stringify({ profileRoot }) : undefined;
          },
          restore,
        },
      },
    };
    const runtime = createAgentRuntime({ host, defaultCwd: root, providers: [provider] });

    expect(runtime.launchProviders()).toEqual([provider.launch!.provider]);
    const prepared = await runtime.prepareInvocation({
      providerId: 'example',
      cwd: root,
      argv: ['--resume', 'native-selected'],
      environment: { EXAMPLE_HOME: '/profiles/example' },
      implementation: { kind: 'imposter', executable: '/opt/ai', stateRoot: '/profiles/imposter' },
    });
    if ('error' in prepared) throw new Error(prepared.error.message);
    expect(normalizeInvocation).toHaveBeenCalledWith({
      providerId: 'example',
      cwd: root,
      argv: ['--resume', 'native-selected'],
      environment: { EXAMPLE_HOME: '/profiles/example' },
      implementation: { kind: 'imposter', executable: '/opt/ai', stateRoot: '/profiles/imposter' },
    });
    expect(prepared.continuation).toEqual({
      providerId: 'example',
      nativeSessionId: 'example-prepared-1',
      implementation: 'imposter',
      state: JSON.stringify({ profileRoot: '/profiles/example' }),
    });

    const resumed = await runtime.resume({ continuation: prepared.continuation, cwd: root });
    if ('error' in resumed) throw new Error(resumed.error.message);
    expect(restore).toHaveBeenCalledWith(prepared.continuation.state, { cwd: root });
    expect(resumed.info.continuation).toMatchObject({
      providerId: 'example',
      implementation: 'imposter',
      state: prepared.continuation.state,
    });

    await runtime.cancelPrepared(prepared.preparationId);
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  });

  it('rejects undeclared invocation environment before calling an adapter', async () => {
    const normalizeInvocation = vi.fn(() => ({ status: 'accepted' as const }));
    const provider: AgentProvider = {
      ...preparableProvider('example', { prepareCount: 0, adoptCount: 0, disposeCount: 0 }),
      descriptor: { id: 'example', label: 'Example' },
      launch: {
        provider: {
          id: 'example',
          label: 'Example',
          resume: true,
          nativeInvocation: {
            commands: [{ name: 'example', executable: 'example' }],
            environmentVariables: [],
          },
        },
        normalizeInvocation,
      },
    };
    const runtime = createAgentRuntime({ host, defaultCwd: '/repo', providers: [provider] });
    await expect(
      runtime.prepareInvocation({
        providerId: 'example',
        cwd: '/repo',
        argv: [],
        environment: { SECRET: 'no' },
        implementation: { kind: 'native' },
      }),
    ).resolves.toMatchObject({ error: { code: 'INVALID_NATIVE_INVOCATION' } });
    expect(normalizeInvocation).not.toHaveBeenCalled();
    await runtime.dispose();
  });

  it('rejects duplicate provider ids and ambiguous native command ownership at construction', () => {
    const provider = (kind: string, command: string): AgentProvider => ({
      ...fakeProvider(kind, new Map()),
      launch: {
        provider: {
          id: kind,
          label: kind,
          resume: true,
          nativeInvocation: {
            commands: [{ name: command, executable: `/opt/${command}` }],
            environmentVariables: [],
          },
        },
        normalizeInvocation: () => ({ status: 'accepted' }),
      },
    });

    expect(() =>
      createAgentRuntime({ host, defaultCwd: '/repo', providers: [provider('one', 'one'), provider('one', 'two')] }),
    ).toThrow('duplicate agent provider');
    expect(() =>
      createAgentRuntime({
        host,
        defaultCwd: '/repo',
        providers: [provider('one', 'agent'), provider('two', 'agent')],
      }),
    ).toThrow('advertised by both');

    const nonDurableImposter = provider('imposter-without-codec', 'imposter-without-codec');
    nonDurableImposter.launch!.provider.nativeInvocation!.imposter = { state: 'isolated-root' };
    expect(() => createAgentRuntime({ host, defaultCwd: '/repo', providers: [nonDurableImposter] })).toThrow(
      'advertises an imposter without a continuation codec',
    );

    const mislabeledLaunch = provider('mislabeled', 'mislabeled');
    mislabeledLaunch.launch!.provider.label = 'Different label';
    expect(() => createAgentRuntime({ host, defaultCwd: '/repo', providers: [mislabeledLaunch] })).toThrow(
      'does not match agent provider',
    );
  });

  it('validates and defensively exposes the open provider catalog on sessions and Runtime', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-providers-'));
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const configured = fakeProvider('company.agent-v2', handles);
    configured.descriptor.label = 'Company Agent';
    configured.descriptor.voiceSince = '1.2.0';
    const runtime = createAgentRuntime({ host, defaultCwd: root, providers: [configured] });

    const firstCatalog = runtime.providers();
    expect(firstCatalog).toEqual([{ id: 'company.agent-v2', label: 'Company Agent', voiceSince: '1.2.0' }]);
    firstCatalog[0]!.label = 'mutated consumer copy';
    expect(runtime.providers()).toEqual([{ id: 'company.agent-v2', label: 'Company Agent', voiceSince: '1.2.0' }]);

    const spawned = await runtime.spawn({ agent: 'company.agent-v2', cwd: root });
    if ('error' in spawned) throw new Error(spawned.error.message);
    expect(spawned.info.provider).toEqual({ id: 'company.agent-v2', label: 'Company Agent', voiceSince: '1.2.0' });
    const info = spawned.info;
    info.provider.label = 'mutated session copy';
    expect(spawned.info.provider.label).toBe('Company Agent');

    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  });

  it('spawns one Agent instance and observes namespaced service events through Agent.on()', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-agent-api-'));
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const runtime = createAgentRuntime({ host, defaultCwd: root, providers: [fakeProvider('one', handles)] });

    const spawned = await runtime.spawn({ agent: 'one', cwd: root });
    if ('error' in spawned) throw new Error(spawned.error.message);

    expect(runtime.agent(spawned.terminalSessionId)).toBe(spawned);
    expect(runtime.agent(spawned.runtimeRunId)).toBe(spawned);
    expect('accept' in spawned).toBe(false);
    expect('dispose' in spawned).toBe(false);
    expect('conversation' in spawned).toBe(false);
    expect('conversationSnapshot' in runtime).toBe(false);

    const turnEvents: string[] = [];
    const contextEvents: number[] = [];
    const conversationEvents: string[] = [];
    let stateSeenByListener: string | undefined;
    let assistantStateSeenByListener: string | undefined;
    spawned.on('turn:*', (envelope) => turnEvents.push(envelope.type));
    spawned.on('turn:started', () => {
      stateSeenByListener = spawned.state.lifecycle;
    });
    spawned.on('context-window:updated', (envelope) => contextEvents.push(envelope.event.usedTokens));
    spawned.on('conversation:*', (envelope) => {
      conversationEvents.push(envelope.event.text);
      assistantStateSeenByListener = spawned.state.lastAssistantMessage;
    });

    const source = handles.get(spawned.terminalSessionId);
    source?.emit(testEnvelope({ type: 'turn:started', turnId: 'turn-1', prompt: 'hello' }));
    source?.emit(testEnvelope({ type: 'context-window:updated', usedTokens: 25, capacityTokens: 100 }));
    source?.emit(
      testEnvelope({
        type: 'conversation:assistant-message',
        turnId: 'turn-1',
        text: 'hi',
        final: true,
        displayOnly: false,
      }),
    );
    source?.emit(testEnvelope({ type: 'turn:completed', turnId: 'turn-1' }));

    expect(turnEvents).toEqual(['turn:started', 'turn:completed']);
    expect(stateSeenByListener).toBe('running');
    expect(contextEvents).toEqual([25]);
    expect(conversationEvents).toEqual(['hi']);
    expect(assistantStateSeenByListener).toBe('hi');
    expect(spawned.state).toMatchObject({ lifecycle: 'ready', lastAssistantMessage: 'hi' });
    await vi.waitFor(() => {
      expect(spawned.monitor.lastAssistantMessage).toMatchObject({ text: 'hi', final: true });
    });
    const exposedState = spawned.state;
    exposedState.counters.toolsCompleted = 99;
    exposedState.tools.set('forged', { toolCallId: 'forged', state: 'running' });
    expect(spawned.state.counters.toolsCompleted).toBe(0);
    expect(spawned.state.tools.has('forged')).toBe(false);

    const exposedInfo = spawned.info;
    const expectedNativeSessionId = exposedInfo.nativeSession.id;
    const expectedWorkspaceRoot = exposedInfo.workspace.root;
    exposedInfo.nativeSession.id = 'forged';
    exposedInfo.externalRefs.push({ namespace: 'test', id: 'forged', kind: 'other' });
    exposedInfo.workspace.root = '/forged';
    expect(spawned.info.nativeSession.id).toBe(expectedNativeSessionId);
    expect(spawned.info.externalRefs).toHaveLength(0);
    expect(spawned.info.workspace.root).toBe(expectedWorkspaceRoot);

    const compatibilityInfo = runtime.sessionInfo(spawned.terminalSessionId)!;
    compatibilityInfo.nativeSession.id = 'also-forged';
    expect(runtime.sessionInfo(spawned.terminalSessionId)?.nativeSession.id).not.toBe('also-forged');
    await expect(spawned.submitPrompt({ text: 'again' })).resolves.toMatchObject({ status: 'confirmed' });

    await runtime.dispose();
  });

  it("exposes the adapter's own turn stop, and refuses a stop the adapter does not name or an idle agent has no turn for", async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-turn-stop-'));
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const stopped: string[] = [];
    const escaping = (provider: AgentProvider): AgentProvider => ({
      ...provider,
      async createSession(options) {
        const binding = await provider.createSession(options);
        return {
          ...binding,
          services: {
            ...binding.services,
            turnStop: {
              stop: { kind: 'key', key: 'escape' },
              async submit() {
                stopped.push(binding.runtimeSessionId);
                return { accepted: true };
              },
            },
          },
        };
      },
    });
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [
        fakeProvider('plain', handles),
        escaping(fakeProvider('keyed', handles)),
        escaping(fakeProvider('unseen', handles, 'terminal-only')),
      ],
    });

    const plain = await runtime.spawn({ agent: 'plain', cwd: root });
    const named = await runtime.spawn({ agent: 'keyed', cwd: root });
    const unseen = await runtime.spawn({ agent: 'unseen', cwd: root });
    if ('error' in plain || 'error' in named || 'error' in unseen) throw new Error('unexpected spawn failure');

    // no guessed key: the host decides what its stop sends for this one, and says so
    expect(plain.turnStop).toBeUndefined();
    await expect(plain.stopTurn()).resolves.toEqual({ accepted: false, reason: 'the adapter names no turn stop' });
    expect(named.turnStop).toEqual({ kind: 'key', key: 'escape' });
    // an idle agent has no turn to stop: refused, and nothing is pressed
    expect(named.status).toBe('idle');
    await expect(named.stopTurn()).resolves.toEqual({ accepted: false, reason: 'idle' });
    expect(stopped).toEqual([]);
    // mid-turn the adapter's own stop is sent
    handles.get(named.terminalSessionId)?.emit(testEnvelope({ type: 'turn:started', turnId: 'turn-1', prompt: 'go' }));
    await vi.waitFor(() => expect(named.status).toBe('working'));
    await expect(named.stopTurn()).resolves.toEqual({ accepted: true });
    expect(stopped).toEqual([named.terminalSessionId]);
    // an adapter that cannot see turns reads idle for want of evidence: its stop is sent
    expect(unseen.status).toBe('idle');
    await expect(unseen.stopTurn()).resolves.toEqual({ accepted: true });
    expect(stopped).toEqual([named.terminalSessionId, unseen.terminalSessionId]);

    await runtime.dispose();
  });

  it("exposes the adapter's own voice as it comes and goes, and none for an adapter that names none", async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-voice-'));
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const voice: AgentVoiceService = {
      start: async () => ({ status: 'answered', answer: 'the answer' }),
      rejoin: async () => ({ status: 'sent' }),
      tell: async () => ({ status: 'sent' }),
      speak: async () => ({ status: 'sent' }),
      stop: async () => undefined,
      subscribe: () => () => undefined,
    };
    let holdsCalls = false;
    const provider = fakeProvider('speaking', handles);
    const speaking: AgentProvider = {
      ...provider,
      async createSession(options) {
        const binding = await provider.createSession(options);
        return {
          ...binding,
          services: {
            ...binding.services,
            get voice() {
              return holdsCalls ? voice : undefined;
            },
          },
        };
      },
    };
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [fakeProvider('plain', handles), speaking],
    });

    const mute = await runtime.spawn({ agent: 'plain', cwd: root });
    const spoken = await runtime.spawn({ agent: 'speaking', cwd: root });
    if ('error' in mute || 'error' in spoken) throw new Error('unexpected spawn failure');

    expect(mute.voice).toBeUndefined();
    // read at each use: an agent that cannot hold a call yet may hold one later
    expect(spoken.voice).toBeUndefined();
    holdsCalls = true;
    expect(spoken.voice).toBe(voice);
    holdsCalls = false;
    expect(spoken.voice).toBeUndefined();

    await runtime.dispose();
  });

  it("offers the adapter's own model switch, and asks it only of an agent it has seen idle", async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-model-switch-'));
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const asked: unknown[] = [];
    const switching = (
      provider: AgentProvider,
      takesWhileBusy?: AgentModelSwitchService['takesWhileBusy'],
    ): AgentProvider => ({
      ...provider,
      async createSession(options) {
        const binding = await provider.createSession(options);
        return {
          ...binding,
          services: {
            ...binding.services,
            modelSwitch: {
              offer: { model: true, controls: ['effort'], persistence: 'default' },
              ...(takesWhileBusy === undefined ? {} : { takesWhileBusy }),
              async submit(request) {
                asked.push(request);
                return { status: 'sent' };
              },
            },
          },
        };
      },
    });
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [
        fakeProvider('plain', handles),
        switching(fakeProvider('switching', handles)),
        switching(fakeProvider('unseen', handles, 'terminal-only')),
        switching(fakeProvider('ready', handles, 'terminal-only'), ({ kind }) => kind === 'model'),
      ],
    });

    const plain = await runtime.spawn({ agent: 'plain', cwd: root });
    const named = await runtime.spawn({ agent: 'switching', cwd: root });
    const unseen = await runtime.spawn({ agent: 'unseen', cwd: root });
    const ready = await runtime.spawn({ agent: 'ready', cwd: root });
    if ('error' in plain || 'error' in named || 'error' in unseen || 'error' in ready) {
      throw new Error('unexpected spawn failure');
    }
    const toSonnet = { kind: 'model', modelId: 'sonnet' } as const;
    const toHigh = { kind: 'control', controlId: 'effort', value: 'high' } as const;

    // no guessed command: an adapter that names no switch offers none
    expect(plain.modelSwitch).toBeUndefined();
    await expect(plain.switchModel(toSonnet)).resolves.toEqual({
      status: 'rejected',
      reason: 'the adapter names no model switch',
      retryable: false,
    });
    expect(named.modelSwitch).toEqual({ model: true, controls: ['effort'], persistence: 'default' });
    // an agent seen idle is asked
    expect(named.status).toBe('idle');
    await expect(named.switchModel(toSonnet)).resolves.toEqual({ status: 'sent' });
    expect(asked).toEqual([toSonnet]);
    // mid-turn nothing is asked, and the refusal says the state it met
    handles.get(named.terminalSessionId)?.emit(testEnvelope({ type: 'turn:started', turnId: 'turn-1', prompt: 'go' }));
    await vi.waitFor(() => expect(named.status).toBe('working'));
    await expect(named.switchModel(toHigh)).resolves.toEqual({ status: 'rejected', reason: 'working' });
    // an adapter that cannot see turns reads idle for want of evidence: no witness that it is
    expect(unseen.status).toBe('idle');
    const unwitnessed = { status: 'rejected', reason: "the agent's turns are not observed" };
    await expect(unseen.switchModel(toSonnet)).resolves.toEqual(unwitnessed);
    expect(asked).toEqual([toSonnet]);
    // but a change its adapter says the agent takes at any time needs no witness, and only that change
    await expect(ready.switchModel(toSonnet)).resolves.toEqual({ status: 'sent' });
    await expect(ready.switchModel(toHigh)).resolves.toEqual(unwitnessed);
    expect(asked).toEqual([toSonnet, toSonnet]);

    await runtime.dispose();
  });

  it('reads the context from the adapter that can ask its agent, in the middle of a turn too', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-context-'));
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const reading: AgentContextReading = {
      usedTokens: 15_021,
      windowTokens: 400_000,
      compactsAtTokens: 367_000,
      parts: [
        { id: 'system', tokens: 14_916, entries: [{ kind: 'section', name: 'builtin-tools', tokens: 12_467 }] },
        { id: 'mcp', tokens: 105, entries: [{ kind: 'server', name: 'docs', tokens: 105, holds: [{ name: 'read' }] }] },
      ],
    };
    const saying = fakeProvider('saying', handles);
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [
        fakeProvider('silent', handles),
        {
          ...saying,
          async createSession(options) {
            const binding = await saying.createSession(options);
            const context = { read: async () => ({ status: 'read' as const, reading }) };
            return { ...binding, services: { ...binding.services, context } };
          },
        },
      ],
    });
    const silent = await runtime.spawn({ agent: 'silent', cwd: root });
    const agent = await runtime.spawn({ agent: 'saying', cwd: root });
    if ('error' in silent || 'error' in agent) throw new Error('unexpected spawn failure');

    // nothing is worked out for an agent that cannot be asked, and a host need not ask it again
    await expect(silent.readContext()).resolves.toEqual({
      status: 'unavailable',
      reason: 'the adapter names no way to read the context',
      retryable: false,
    });
    await expect(agent.readContext()).resolves.toEqual({ status: 'read', reading });
    // unlike a switch it types nothing, so a working agent is asked too
    handles.get(agent.terminalSessionId)?.emit(testEnvelope({ type: 'turn:started', turnId: 'turn-1', prompt: 'go' }));
    await vi.waitFor(() => expect(agent.status).toBe('working'));
    await expect(agent.readContext()).resolves.toEqual({ status: 'read', reading });

    await runtime.dispose();
  });

  it('publishes the monitor when an adapter says its model switch came or went, so a host reading it then holds it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-model-switch-offer-'));
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const service: AgentModelSwitchService = {
      offer: { model: true, controls: [], persistence: 'default' },
      submit: async () => ({ status: 'sent' }),
    };
    let current: AgentModelSwitchService | undefined;
    const provider = fakeProvider('coming', handles);
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [
        {
          ...provider,
          async createSession(options) {
            const binding = await provider.createSession(options);
            return {
              ...binding,
              services: {
                ...binding.services,
                get modelSwitch() {
                  return current;
                },
              },
            };
          },
        },
      ],
    });
    const agent = await runtime.spawn({ agent: 'coming', cwd: root });
    if ('error' in agent) throw new Error('unexpected spawn failure');
    const read: Array<AgentModelSwitchOffer | undefined> = [];
    runtime.onMonitorState(() => read.push(agent.modelSwitch));

    // What the Claude adapter sends: what it can observe, said again, with nothing in it changed.
    for (const [sequence, offered] of [service, undefined].entries()) {
      current = offered;
      const batch: AdapterMonitorObservationBatch = {
        schemaVersion: 1,
        batchId: `capabilities-${sequence}`,
        producer: { id: 'coming:capabilities', epoch: 'one', sequence },
        phase: 'bootstrap',
        observedAt: new Date(Date.now() + sequence).toISOString(),
        quality: 'exact',
        completeness: 'complete',
        provisional: false,
        readiness: 'ready',
        updates: [],
        sourceWatermarks: [],
        evidence: [],
        capabilities: [],
      };
      const before = read.length;
      handles.get(agent.terminalSessionId)!.emit(testEnvelope({ type: 'monitor:batch', batch }));
      await vi.waitFor(() => expect(read.length).toBeGreaterThan(before));
      expect(read.at(-1)).toEqual(offered?.offer);
    }
    await runtime.dispose();
  });

  it('validates adapter candidates before assigning runtime delivery order', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-candidates-'));
    const candidateListeners = new Set<(candidate: AdapterEventCandidate) => void>();
    const errors: Error[] = [];
    const provider: AgentProvider = {
      descriptor: { id: 'candidate-provider', label: 'Candidate Provider' },
      async createSession() {
        return {
          sessionId: 'candidate-native-1',
          runtimeSessionId: 'candidate-runtime-1',
          observationLevel: () => 'structured',
          events: {
            onCandidate(listener) {
              candidateListeners.add(listener);
              return () => candidateListeners.delete(listener);
            },
          },
          services: {
            prompt: {
              async submit() {
                return { status: 'confirmed' as const };
              },
            },
          },
          async dispose() {},
        };
      },
    };
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [provider],
      onError: (error) => errors.push(error),
    });
    const spawned = await runtime.spawn({ agent: provider.descriptor.id, cwd: root });
    if ('error' in spawned) throw new Error(spawned.error.message);
    const delivered: AgentEventEnvelope[] = [];
    spawned.on('*', (envelope) => delivered.push(envelope));

    const emit = (candidate: AdapterEventCandidate): void => {
      for (const listener of candidateListeners) listener(candidate);
    };
    const started = createAdapterEventCandidate({
      sessionId: 'candidate-native-1',
      timestamp: '2026-08-25T00:00:00.000Z',
      monotonicTime: 10,
      source: 'native-protocol',
      confidence: 'authoritative',
      event: { type: 'turn:started', turnId: 'turn-1' },
    });
    emit({ ...started, sequence: 999 } as AdapterEventCandidate);
    emit(started);
    emit({
      ...createAdapterEventCandidate({
        sessionId: 'candidate-native-1',
        timestamp: '2026-08-25T00:00:01.000Z',
        monotonicTime: 11,
        source: 'native-protocol',
        confidence: 'authoritative',
        event: { type: 'context-window:updated', usedTokens: 10, capacityTokens: 100 },
      }),
      event: { type: 'context-window:updated', usedTokens: 'invalid', capacityTokens: 100 },
    } as unknown as AdapterEventCandidate);
    emit(
      createAdapterEventCandidate({
        sessionId: 'candidate-native-1',
        timestamp: '2026-08-25T00:00:02.000Z',
        monotonicTime: 12,
        source: 'native-protocol',
        confidence: 'authoritative',
        event: { type: 'context-window:updated', usedTokens: 20, capacityTokens: 100 },
      }),
    );

    expect(delivered.map((envelope) => envelope.type)).toEqual(['turn:started', 'context-window:updated']);
    expect(delivered[1]!.sequence).toBe(delivered[0]!.sequence + 1);
    expect(delivered[0]!.sequence).not.toBe(999);
    expect(errors.some((error) => error.message.includes('invalid candidate metadata'))).toBe(true);
    expect(errors.some((error) => error.message.includes('Adapter emitted invalid context-window:updated'))).toBe(true);
    await runtime.dispose();
  });

  it('fetches provider-level account usage without a session and coalesces concurrent reads', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-usage-'));
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    let release: (() => void) | undefined;
    let calls = 0;
    const provider: AgentProvider = {
      ...fakeProvider('codex', handles),
      descriptor: { id: 'codex', label: 'Codex' },
      accountUsage: {
        provider: { id: 'codex', label: 'Codex', refresh: { pollIntervalMs: 60_000 } },
        async fetch() {
          calls += 1;
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          return {
            status: 'available',
            snapshot: {
              provider: 'codex',
              fetchedAt: '2026-07-23T00:00:00.000Z',
              scope: 'subscription',
              source: { kind: 'native-protocol', stability: 'documented' },
              metrics: [],
            },
          };
        },
      },
    };
    const runtime = createAgentRuntime({ host, defaultCwd: root, providers: [provider] });

    expect(runtime.accountUsageProviders()).toEqual([
      { id: 'codex', label: 'Codex', refresh: { pollIntervalMs: 60_000 } },
    ]);

    const first = runtime.accountUsage('codex');
    const second = runtime.accountUsage('codex');
    await vi.waitFor(() => expect(calls).toBe(1));
    release?.();

    await expect(first).resolves.toMatchObject({ status: 'available' });
    await expect(second).resolves.toMatchObject({ status: 'available' });
    expect(runtime.sessionInfo('codex')).toBeUndefined();
    await runtime.dispose();
  });

  it('returns typed unsupported and sanitized unavailable results', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-usage-errors-'));
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const unsupported = fakeProvider('acp', handles);
    const broken: AgentProvider = {
      ...fakeProvider('broken', handles),
      descriptor: { id: 'broken', label: 'Broken' },
      accountUsage: {
        provider: { id: 'broken', label: 'Broken', refresh: { pollIntervalMs: 60_000 } },
        fetch() {
          throw new Error('native secret detail');
        },
      },
    };
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [unsupported, broken],
    });

    await expect(runtime.accountUsage('missing')).resolves.toEqual({
      status: 'unsupported',
      provider: 'missing',
      message: 'unknown agent provider: missing',
      retryable: false,
    });
    await expect(runtime.accountUsage('acp')).resolves.toEqual({
      status: 'unsupported',
      provider: 'acp',
      message: 'agent provider does not expose account usage: acp',
      retryable: false,
    });
    const failed = await runtime.accountUsage('broken');
    expect(failed).toEqual({
      status: 'unavailable',
      provider: 'broken',
      message: 'account usage fetch failed for broken',
      retryable: true,
    });
    expect(JSON.stringify(failed)).not.toContain('native secret detail');
    await runtime.dispose();
  });

  it('rejects invalid or misidentified adapter account-usage output at runtime ingress', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-usage-validation-'));
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const onError = vi.fn();
    const provider: AgentProvider = {
      ...fakeProvider('example', handles),
      descriptor: { id: 'example', label: 'Example' },
      accountUsage: {
        provider: { id: 'example', label: 'Example', refresh: { pollIntervalMs: 60_000 } },
        async fetch() {
          return {
            status: 'available',
            snapshot: {
              provider: 'different-provider',
              fetchedAt: 'not-an-iso-timestamp',
              scope: 'subscription',
              source: { kind: 'native-protocol', stability: 'documented' },
              metrics: [{ id: 'bad', label: '', kind: 'window', usedPercent: -1 }],
            },
          } as unknown as AccountUsageFetchResult;
        },
      },
    };
    const runtime = createAgentRuntime({ host, defaultCwd: root, providers: [provider], onError });

    await expect(runtime.accountUsage('example')).resolves.toEqual({
      status: 'unavailable',
      provider: 'example',
      message: 'account usage fetch failed for example',
      retryable: true,
    });
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('validation') }));
    await runtime.dispose();

    const mismatched: AgentProvider = {
      ...fakeProvider('one', handles),
      accountUsage: {
        provider: { id: 'two', label: 'Two', refresh: { pollIntervalMs: 60_000 } },
        async fetch() {
          return {
            status: 'unsupported',
            provider: 'two',
            message: 'unsupported',
            retryable: false,
          };
        },
      },
    };
    expect(() => createAgentRuntime({ host, defaultCwd: root, providers: [mismatched] })).toThrow(
      'does not match agent provider',
    );
  });

  it('forwards provider push account-usage updates', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-usage-push-'));
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const pushListeners = new Set<(result: AccountUsageFetchResult) => void>();
    const provider: AgentProvider = {
      ...fakeProvider('claude', handles),
      descriptor: { id: 'claude', label: 'Claude' },
      accountUsage: {
        provider: {
          id: 'claude',
          label: 'Claude',
          refresh: { pollIntervalMs: 60_000, pushUpdatePollIntervalMs: 300_000 },
        },
        async fetch() {
          return {
            status: 'unavailable',
            provider: 'claude',
            message: 'not fetched in this test',
            retryable: true,
          };
        },
        subscribe(listener) {
          pushListeners.add(listener);
          return () => pushListeners.delete(listener);
        },
      },
    };
    const runtime = createAgentRuntime({ host, defaultCwd: root, providers: [provider] });
    const seen: Array<{ agent: string; status: string }> = [];
    const unsubscribe = runtime.onAccountUsage((usageProvider, result) => {
      seen.push({ agent: usageProvider.id, status: result.status });
    });

    for (const listener of pushListeners) {
      listener({
        status: 'available',
        snapshot: {
          provider: 'claude',
          fetchedAt: '2026-07-23T12:00:00.000Z',
          scope: 'subscription',
          source: { kind: 'native-statusline', stability: 'documented' },
          metrics: [],
        },
      });
    }
    expect(seen).toEqual([{ agent: 'claude', status: 'available' }]);

    unsubscribe();
    for (const listener of pushListeners) {
      listener({
        status: 'available',
        snapshot: {
          provider: 'claude',
          fetchedAt: '2026-07-23T12:01:00.000Z',
          scope: 'subscription',
          source: { kind: 'native-statusline', stability: 'documented' },
          metrics: [],
        },
      });
    }
    expect(seen).toHaveLength(1);
    await runtime.dispose();
  });

  it('projects provider replay history from the normalized stream exactly once', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-replay-'));
    const sessionId = 'replay-native';
    const runtimeSessionId = 'replay-runtime';
    const stamper = createEnvelopeStamper();
    const stamp = (
      event: AgentEventEnvelope['event'],
      source: AgentEventEnvelope['source'] = 'native-protocol',
      replayed = false,
    ): AgentEventEnvelope =>
      stamper.next({
        sessionId,
        timestamp: new Date().toISOString(),
        monotonicTime: performance.now(),
        source,
        confidence: 'authoritative',
        ...(replayed ? { replay: true } : {}),
        event,
      });
    const replay = [
      stamp({
        type: 'tool:started',
        toolCallId: 'tool-1',
        tool: 'command',
        presentation: { kind: 'command', title: 'Running command' },
      }),
      stamp({
        type: 'tool:completed',
        toolCallId: 'tool-1',
        tool: 'command',
        presentation: { kind: 'command', title: 'Ran command' },
      }),
      stamp({ type: 'adapter:native-event', adapter: 'replay', nativeType: 'future/event' }),
      stamp({ type: 'turn:started', turnId: 'history-turn', prompt: 'Historical question' }),
      stamp(
        {
          type: 'conversation:assistant-message',
          messageId: 'history-answer',
          turnId: 'history-turn',
          text: 'Historical answer',
          final: true,
          displayOnly: false,
        },
        'native-transcript',
        true,
      ),
      stamp({ type: 'turn:completed', turnId: 'history-turn' }),
    ];
    const provider: AgentProvider = {
      descriptor: { id: 'replay', label: 'Replay' },
      async createSession() {
        return {
          sessionId,
          runtimeSessionId,
          observationLevel: () => 'structured',
          events: {
            onCandidate(listener) {
              for (const envelope of replay) listener(candidateFromEnvelope(envelope));
              return () => undefined;
            },
          },
          services: {
            prompt: {
              async submit() {
                return { status: 'confirmed' };
              },
            },
          },
          async dispose() {},
        };
      },
    };
    const runtime = createAgentRuntime({ host, defaultCwd: root, providers: [provider] });
    const projected: string[] = [];
    runtime.onEvent((_id, envelope) => projected.push(envelope.event.type));

    const created = await runtime.createSession({ agent: 'replay', cwd: root });
    if ('error' in created) throw new Error('unexpected create failure');

    expect(runtime.sessionState(runtimeSessionId)?.counters).toMatchObject({
      toolsCompleted: 1,
      toolsFailed: 0,
      unknownEvents: 1,
    });
    expect(projected.slice(0, replay.length)).toEqual([
      'tool:started',
      'tool:completed',
      'adapter:native-event',
      'turn:started',
      'conversation:assistant-message',
      'turn:completed',
    ]);
    expect(runtime.sessionState(runtimeSessionId)?.lastAssistantMessage).toBe('Historical answer');
    await vi.waitFor(() => {
      expect(runtime.monitorState(created.runtimeRunId)?.lastAssistantMessage).toMatchObject({
        text: 'Historical answer',
        final: true,
      });
    });
    await runtime.dispose();
  });

  it('tracks provider cwd/model and resolves the matching live Git branch', async () => {
    const first = await makeRepo();
    const second = await makeRepo();
    await execFileAsync('git', ['-C', second, 'checkout', '-b', 'feature/environment']);
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const runtime = createAgentRuntime({
      host,
      defaultCwd: first,
      providers: [fakeProvider('environment-provider', handles)],
    });
    const created = await runtime.createSession({ agent: 'environment-provider', cwd: first });
    if ('error' in created) throw new Error('unexpected create failure');

    await vi.waitFor(() => {
      expect(runtime.sessionState(created.runtimeSessionId)?.environment.git?.value).toMatchObject({ branch: 'main' });
    });

    handles
      .get(created.runtimeSessionId)!
      .emit(
        testEnvelope(
          { type: 'environment:updated', currentCwd: second },
          { sequence: 1, sessionId: created.sessionId },
        ),
      );
    handles
      .get(created.runtimeSessionId)!
      .emit(
        testEnvelope(
          { type: 'model:updated', model: { id: 'model-2', displayName: 'Model Two' } },
          { sequence: 2, sessionId: created.sessionId },
        ),
      );
    expect(runtime.sessionState(created.runtimeSessionId)?.environment.git).toBeUndefined();
    await vi.waitFor(() => {
      expect(runtime.sessionState(created.runtimeSessionId)?.environment).toMatchObject({
        currentCwd: { value: second, source: 'native-protocol', confidence: 'authoritative' },
        model: { value: { id: 'model-2', displayName: 'Model Two' } },
        git: { value: { branch: 'feature/environment' }, source: 'runtime', confidence: 'derived' },
      });
    });
    await runtime.dispose();
  });

  it('dispatch never copies the session state for an event', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-dispatch-'));
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [fakeProvider('dispatch-provider', handles)],
    });
    const created = await runtime.createSession({ agent: 'dispatch-provider', cwd: root });
    if ('error' in created) throw new Error('unexpected create failure');
    const emit = handles.get(created.runtimeSessionId)!.emit;
    const envelope = (sequence: number, event: AgentEventEnvelope['event']): AgentEventEnvelope =>
      testEnvelope(event, { sequence, sessionId: created.sessionId });
    // The application getter `agent.state` deep-copies the whole session (tools, permissions, diagnostics) for
    // callers outside the runtime. Dispatch is synchronous inside emit and nothing here reads sessionState, so any
    // copy taken below is dispatch's own.
    const snapshot = vi.spyOn(AgentStateService.prototype, 'snapshot');
    try {
      snapshot.mockClear();
      for (let sequence = 1; sequence <= 50; sequence += 1) {
        emit(envelope(sequence, { type: 'model:updated', model: { id: `model-${sequence}` } }));
      }
      emit(
        envelope(51, {
          type: 'tool:started',
          toolCallId: 'tool-1',
          tool: 'command',
          presentation: { kind: 'command', title: 'Running command' },
        }),
      );
      emit(
        envelope(52, {
          type: 'tool:completed',
          toolCallId: 'tool-1',
          tool: 'command',
          presentation: { kind: 'command', title: 'Ran command' },
        }),
      );
      expect(snapshot).not.toHaveBeenCalled();
    } finally {
      snapshot.mockRestore();
    }
    expect(runtime.sessionState(created.runtimeSessionId)?.environment.model?.value.id).toBe('model-50');
    expect(runtime.sessionState(created.runtimeSessionId)?.counters).toMatchObject({ toolsCompleted: 1 });
    await runtime.dispose();
  });

  it('projects native-log assistant messages instead of filtering them as structured duplicates', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-native-log-'));
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [fakeProvider('grok-like', handles, 'native-log')],
    });
    const created = await runtime.createSession({ agent: 'grok-like' });
    if ('error' in created) throw new Error('unexpected create failure');
    const replies: string[] = [];
    runtime.agent(created.runtimeRunId)!.on('conversation:assistant-message', ({ event }) => replies.push(event.text));
    const emit = handles.get(created.runtimeSessionId)!.emit;
    const envelope = (sequence: number, event: AgentEventEnvelope['event']): AgentEventEnvelope =>
      testEnvelope(event, {
        sequence,
        sessionId: created.sessionId,
        nativeSessionId: 'selected-native-session',
        promptId: 'prompt-1',
        turnId: 'prompt-1',
        monotonicTime: sequence,
        source: 'native-transcript',
      });

    emit(envelope(1, { type: 'turn:started', turnId: 'prompt-1', prompt: 'hello' }));
    emit(
      envelope(2, {
        type: 'conversation:assistant-message',
        messageId: 'grok-assistant:prompt-1',
        text: 'hi',
        final: false,
      }),
    );
    emit(envelope(3, { type: 'turn:completed', turnId: 'prompt-1' }));

    expect(replies).toEqual(['hi']);
    await vi.waitFor(() => {
      expect(runtime.monitorState(created.runtimeRunId)?.lastAssistantMessage?.text).toBe('hi');
    });
    expect(runtime.sessionInfo(created.runtimeSessionId)?.sessionId).toBe('selected-native-session');
    expect(runtime.sessionInfo(created.runtimeSessionId)).toMatchObject({
      runtimeRunId: created.runtimeRunId,
      runtimeEpoch: 1,
      terminalSessionId: created.runtimeSessionId,
      nativeSession: { namespace: 'grok-like', id: 'selected-native-session' },
      nativeSessionRevision: 2,
    });
    await runtime.dispose();
  });

  it('records native-session corrections without changing run or terminal identity', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-native-correction-'));
    const recordRoot = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-native-correction-records-'));
    const recorder = createActionRecorder({ path: join(recordRoot, 'own-actions.jsonl') });
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      recorder,
      providers: [fakeProvider('one', handles)],
    });
    const created = await runtime.createSession({ agent: 'one' });
    if ('error' in created) throw new Error('unexpected create failure');
    const initialNativeSessionId = created.nativeSession.id;

    handles.get(created.terminalSessionId)!.emit(
      testEnvelope(
        { type: 'session:started', nativeSessionId: 'one-native-corrected' },
        {
          eventId: 'native-session-rotated',
          sequence: 1,
          sessionId: created.sessionId,
          nativeSessionId: 'one-native-corrected',
          timestamp: '2026-08-16T20:00:00.000Z',
          monotonicTime: 1,
        },
      ),
    );

    const correlations = (await recorder.read()).filter(
      (action) => isOwnActionV2(action) && action.type === 'native-session.correlated',
    );
    expect(correlations).toHaveLength(2);
    expect(correlations[0]).toMatchObject({
      runtimeRunId: created.runtimeRunId,
      terminalSessionId: created.terminalSessionId,
      nativeSessionRevision: 1,
      nativeSession: { id: initialNativeSessionId },
    });
    expect(correlations[1]).toMatchObject({
      runtimeRunId: created.runtimeRunId,
      terminalSessionId: created.terminalSessionId,
      nativeSessionRevision: 2,
      nativeSession: { id: 'one-native-corrected' },
      correctionOfRecordId: correlations[0]!.recordId,
      effectiveAt: '2026-08-16T20:00:00.000Z',
      evidence: [{ namespace: 'one', id: 'native-session-rotated' }],
    });
    expect(runtime.sessionInfo(created.terminalSessionId)).toMatchObject({
      runtimeRunId: created.runtimeRunId,
      terminalSessionId: created.terminalSessionId,
      nativeSession: { id: 'one-native-corrected' },
    });
    expect(runtime.monitorState(created.runtimeRunId)?.session.nativeSessionId).toBe('one-native-corrected');
    await runtime.dispose();
  });

  describe('a continuation is resumable only once the adapter has seen its durable record (RA-D7)', () => {
    /** A binding whose record the test writes: `seen` is what the adapter has read so far. */
    function lateRecordProvider(kind: string, sessionId: string, seen: { value: boolean }) {
      const listeners = new Set<(candidate: AdapterEventCandidate) => void>();
      const provider: AgentProvider = {
        descriptor: { id: kind, label: kind },
        async createSession(): Promise<AgentAdapterBinding> {
          return {
            sessionId,
            runtimeSessionId: `${kind}-runtime-1`,
            observationLevel: () => 'native-log',
            durableRecordSeen: () => seen.value,
            events: {
              onCandidate(listener) {
                listeners.add(listener);
                return () => listeners.delete(listener);
              },
            },
            services: {
              prompt: {
                async submit() {
                  return { status: 'confirmed', turnId: `${kind}-turn` };
                },
              },
            },
            async dispose() {},
          };
        },
      };
      const emit = (event: AgentEvent, fields: Partial<AgentEventEnvelope>) =>
        listeners.forEach((listener) => listener(candidateFromEnvelope(testEnvelope(event, fields))));
      return { provider, emit };
    }

    it('an exact id the agent has not written turns resumable with the first event read from its record', async () => {
      const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-resumable-exact-'));
      const seen = { value: false };
      const { provider, emit } = lateRecordProvider('late', 'late-exact-1', seen);
      const runtime = createAgentRuntime({ host, defaultCwd: root, providers: [provider] });
      const created = await runtime.createSession({ agent: 'late' });
      if ('error' in created) throw new Error('unexpected create failure');
      expect(created.continuation).toEqual({
        providerId: 'late',
        nativeSessionId: 'late-exact-1',
        implementation: 'native',
        resumable: false,
      });
      // what the runtime knows of the run is not the record: still not resumable
      emit({ type: 'environment:updated', currentCwd: root }, { sessionId: 'late-exact-1', source: 'runtime' });
      expect(runtime.sessionInfo(created.terminalSessionId)?.continuation.resumable).toBe(false);

      seen.value = true;
      emit(
        { type: 'turn:started', turnId: 'late-turn-1', prompt: 'hello' },
        { eventId: 'late-record-1', sessionId: 'late-exact-1', nativeSessionId: 'late-exact-1' },
      );
      // the same id, now resumable: the mark is gone, as on a continuation written before it existed
      expect(runtime.sessionInfo(created.terminalSessionId)?.continuation).toEqual({
        providerId: 'late',
        nativeSessionId: 'late-exact-1',
        implementation: 'native',
      });
      expect(runtime.sessionInfo(created.terminalSessionId)?.nativeSessionRevision).toBe(1);
      await runtime.dispose();
    });

    it('a provisional id is never resumable, and the bound id is', async () => {
      const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-resumable-provisional-'));
      const seen = { value: false };
      const { provider, emit } = lateRecordProvider('pending', 'pending-provisional-1', seen);
      const runtime = createAgentRuntime({ host, defaultCwd: root, providers: [provider] });
      const created = await runtime.createSession({ agent: 'pending' });
      if ('error' in created) throw new Error('unexpected create failure');
      expect(created.continuation).toMatchObject({ nativeSessionId: 'pending-provisional-1', resumable: false });

      seen.value = true;
      emit(
        { type: 'session:started', nativeSessionId: 'pending-native-1' },
        { eventId: 'pending-bound', sessionId: 'pending-native-1', nativeSessionId: 'pending-native-1' },
      );
      expect(runtime.sessionInfo(created.terminalSessionId)?.continuation).toEqual({
        providerId: 'pending',
        nativeSessionId: 'pending-native-1',
        implementation: 'native',
      });
      await runtime.dispose();
    });

    it('a binding that does not say carries no mark (every adapter before RA-D7)', async () => {
      const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-resumable-silent-'));
      const runtime = createAgentRuntime({ host, defaultCwd: root, providers: [fakeProvider('silent', new Map())] });
      const created = await runtime.createSession({ agent: 'silent' });
      if ('error' in created) throw new Error('unexpected create failure');
      expect(created.continuation).not.toHaveProperty('resumable');
      await runtime.dispose();
    });
  });

  it('drives different providers through one create/observe/control/exit surface', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-'));
    const one = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-one-'));
    const two = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-two-'));
    const recorder = createActionRecorder({ path: join(root, 'actions.jsonl') });
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      recorder,
      providers: [fakeProvider('one', handles), fakeProvider('two', handles)],
    });

    const first = await runtime.createSession({ agent: 'one', cwd: one });
    const second = await runtime.createSession({ agent: 'two', cwd: two });
    expect('error' in first).toBe(false);
    expect('error' in second).toBe(false);
    if ('error' in first || 'error' in second) throw new Error('unexpected create failure');
    expect(first).toMatchObject({ agent: 'one', sessionId: 'one-native-1', runtimeSessionId: 'one-runtime-1' });
    expect(second).toMatchObject({ agent: 'two', sessionId: 'two-native-1', runtimeSessionId: 'two-runtime-1' });

    const observed: string[] = [];
    runtime.onEvent((id, envelope) => observed.push(`${id}:${envelope.event.type}`));
    handles
      .get(first.runtimeSessionId)!
      .emit(testEnvelope({ type: 'session:ready' }, { sequence: 1, sessionId: first.sessionId, source: 'runtime' }));
    expect(observed).toEqual(['one-runtime-1:session:ready']);
    handles
      .get(first.runtimeSessionId)!
      .emit(
        testEnvelope(
          { type: 'conversation:assistant-message', text: 'duplicate transcript copy' },
          { sequence: 2, sessionId: first.sessionId, monotonicTime: 2, source: 'native-transcript' },
        ),
      );
    expect(observed).toEqual(['one-runtime-1:session:ready']);
    expect(runtime.monitorState(first.runtimeRunId)?.lastAssistantMessage).toBeUndefined();

    handles.get(first.runtimeSessionId)!.emit(
      testEnvelope(
        { type: 'turn:started', turnId: 'one-turn', prompt: 'hello' },
        {
          sequence: 3,
          sessionId: first.sessionId,
          turnId: 'one-turn',
          monotonicTime: 3,
          source: 'native-hook',
        },
      ),
    );
    handles.get(first.runtimeSessionId)!.emit(
      testEnvelope(
        { type: 'conversation:assistant-message', messageId: 'm1', text: '**hi**', final: false },
        {
          sequence: 4,
          sessionId: first.sessionId,
          turnId: 'one-turn',
          monotonicTime: 4,
          source: 'native-hook',
        },
      ),
    );
    await vi.waitFor(() => {
      expect(runtime.monitorState(first.runtimeRunId)).toMatchObject({
        status: 'working',
        lastAssistantMessage: { text: '**hi**', final: false },
      });
    });

    expect(await runtime.submitPrompt(second.runtimeSessionId, { text: 'hello' })).toEqual({
      status: 'confirmed',
      turnId: 'two-turn',
    });
    const final = await runtime.handleProcessExit(second.runtimeSessionId, {
      exitCode: 0,
      signal: null,
      reason: 'completed',
    });
    expect(final?.runtimeSessionId).toBe(second.runtimeSessionId);
    expect(runtime.sessionInfo(second.runtimeSessionId)).toBeUndefined();
    const secondRunActions = (await recorder.read()).filter(
      (action) => isOwnActionV2(action) && action.runtimeRunId === second.runtimeRunId,
    );
    expect(secondRunActions.map((action) => action.type)).toEqual([
      'run.allocated',
      'workspace.allocated',
      'workspace.baseline',
      'process.spawned',
      'native-session.correlated',
      'injection.receipt',
      'process.exited',
      'workspace.finalized',
    ]);

    await runtime.dispose();
  });

  it('keeps v2 records private while preserving lifecycle evidence', async () => {
    const root = await makeRepo();
    const recordRoot = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-private-records-'));
    const path = join(recordRoot, 'own-actions.jsonl');
    const recorder = createActionRecorder({ path });
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      recorder,
      providers: [fakeProvider('one', new Map())],
    });
    const remoteUrl = 'https://user:credential-password@example.invalid/private.git';
    const created = await runtime.spawn({
      agent: 'one',
      agentOptions: { token: 'provider-credential-token', environment: { SECRET: 'environment-secret' }, remoteUrl },
    });
    if ('error' in created) throw new Error('unexpected create failure');

    await writeFile(join(root, 'credential-source.ts'), 'raw-diff-secret\n');
    await expect(created.submitPrompt({ text: 'private prompt credential' })).resolves.toEqual({
      status: 'confirmed',
      turnId: 'one-turn',
    });
    await runtime.handleProcessExit(created.terminalSessionId, { exitCode: 0, signal: null, reason: 'completed' });

    const contents = await readFile(path, 'utf8');
    for (const excluded of [
      'provider-credential-token',
      'environment-secret',
      remoteUrl,
      'private prompt credential',
      'raw-diff-secret',
      'credential-source.ts',
      root,
    ]) {
      expect(contents).not.toContain(excluded);
    }
    expect(await recorder.read()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'injection.receipt', promptPersistence: 'metadata-only' }),
        expect.objectContaining({ type: 'workspace.finalized', filesTouchedCount: 1 }),
      ]),
    );
    expect((await recorder.read()).every(isOwnActionV2)).toBe(true);
    await runtime.dispose();
  });

  it('persists policy-safe workspace provenance with reachable commits and no local paths', async () => {
    const root = await makeRepo();
    const workspacesRoot = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-provenance-worktrees-'));
    const recordRoot = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-provenance-records-'));
    const path = join(recordRoot, 'own-actions.jsonl');
    const recorder = createActionRecorder({ path });
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      recorder,
      providers: [fakeProvider('one', new Map())],
    });
    const created = await runtime.createSession({
      agent: 'one',
      workspace: { mode: 'worktree', workspacesRoot },
    });
    if ('error' in created) throw new Error('unexpected create failure');
    expect(created.workspace).toMatchObject({
      workspaceInstanceId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      id: created.workspace.workspaceInstanceId,
      isolation: 'managed-isolated',
      baselineCompleteness: 'complete',
      repositoryDigest: { algorithm: 'hmac-sha256', value: expect.stringMatching(/^[0-9a-f]{64}$/) },
    });

    await writeFile(join(created.workspace.root, 'private-file-name.ts'), 'export const value = 1;\n');
    await execFileAsync('git', ['-C', created.workspace.root, 'add', '.']);
    await execFileAsync('git', [
      '-C',
      created.workspace.root,
      '-c',
      'user.email=t@t',
      '-c',
      'user.name=t',
      'commit',
      '-m',
      'session work',
    ]);
    const final = await runtime.handleProcessExit(created.terminalSessionId, {
      exitCode: 0,
      signal: null,
      reason: 'completed',
    });
    expect(final).toMatchObject({ retained: false, metadata: { provenance: { outcome: 'complete' } } });

    const records = (await recorder.read()).filter(isOwnActionV2);
    expect(records.find((record) => record.type === 'workspace.allocated')).toMatchObject({
      repositoryKind: 'git',
      repositoryDigest: { algorithm: 'hmac-sha256', value: expect.stringMatching(/^[0-9a-f]{64}$/) },
      isolation: 'managed-isolated',
      knownConcurrentClaims: 0,
    });
    expect(records.find((record) => record.type === 'workspace.baseline')).toMatchObject({
      capturedAt: expect.any(String),
      git: { state: 'attached', headRef: expect.stringContaining('refs/heads/puppeteer/') },
    });
    expect(records.find((record) => record.type === 'workspace.finalized')).toMatchObject({
      quality: 'strong',
      completeness: 'complete',
      outcome: 'complete',
      trigger: 'clean-exit',
      cleanupOutcome: 'removed',
      retained: false,
      filesTouchedCount: 1,
      insertions: 1,
      reachableCommits: {
        relation: 'fast-forward',
        commits: [expect.stringMatching(/^[0-9a-f]+$/)],
        totalCount: 1,
        truncated: false,
      },
      filesFingerprint: { algorithm: 'hmac-sha256', value: expect.stringMatching(/^[0-9a-f]{64}$/) },
    });
    const persisted = await readFile(path, 'utf8');
    expect(persisted).not.toContain(root);
    expect(persisted).not.toContain(created.workspace.root);
    expect(persisted).not.toContain('private-file-name.ts');
    await runtime.dispose();
  });

  // Two sessions each collect several Git snapshots; Windows process startup
  // can exceed Vitest's default five-second budget on hosted runners.
  it('carries cooperative concurrency into shared-workspace quality and interference', async () => {
    const root = await makeRepo();
    const recordRoot = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-concurrency-records-'));
    const recorder = createActionRecorder({ path: join(recordRoot, 'own-actions.jsonl') });
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      recorder,
      providers: [fakeProvider('one', new Map())],
    });
    const first = await runtime.createSession({ agent: 'one' });
    const second = await runtime.createSession({ agent: 'one' });
    if ('error' in first || 'error' in second) throw new Error('unexpected create failure');
    await runtime.handleProcessExit(second.terminalSessionId, { exitCode: 0, signal: null, reason: 'completed' });
    await runtime.handleProcessExit(first.terminalSessionId, { exitCode: 0, signal: null, reason: 'completed' });

    const secondRecords = (await recorder.read()).filter(
      (record) => isOwnActionV2(record) && record.runtimeRunId === second.runtimeRunId,
    );
    expect(secondRecords.find((record) => record.type === 'workspace.allocated')).toMatchObject({
      isolation: 'shared',
      knownConcurrentClaims: 1,
    });
    expect(secondRecords.find((record) => record.type === 'workspace.finalized')).toMatchObject({
      quality: 'estimated',
      knownConcurrentClaims: 1,
      interference: [expect.objectContaining({ kind: 'known-concurrent-claim', count: 1 })],
    });
    await runtime.dispose();
  }, 15_000);

  it('does not let recorder degradation reject prompts or process cleanup', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-recorder-failure-'));
    const fileAsParent = join(root, 'not-a-directory');
    await writeFile(fileAsParent, 'file');
    const recorder = createActionRecorder({ path: join(fileAsParent, 'own-actions.jsonl') });
    const readiness: string[] = [];
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      recorder,
      providers: [fakeProvider('one', new Map())],
    });
    runtime.onRecordingStatus((status) => readiness.push(status.readiness));

    const created = await runtime.createSession({ agent: 'one' });
    if ('error' in created) throw new Error('recorder failure leaked into session creation');
    await expect(runtime.submitPrompt(created.terminalSessionId, { text: 'still runs' })).resolves.toMatchObject({
      status: 'confirmed',
    });
    await expect(
      runtime.handleProcessExit(created.terminalSessionId, { exitCode: 0, signal: null, reason: 'completed' }),
    ).resolves.toMatchObject({ runtimeRunId: created.runtimeRunId });

    expect(runtime.recordingStatus()).toMatchObject({ readiness: 'degraded', failureCount: expect.any(Number) });
    expect(readiness).toContain('degraded');
    expect(runtime.sessionInfo(created.terminalSessionId)).toBeUndefined();
    await runtime.dispose();
  });

  it('allows direct concurrency and enforces exclusive claims independently of provider', async () => {
    const root = await makeRepo();
    const roots = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-worktrees-'));
    const nested = join(root, 'nested');
    await mkdir(nested);
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [fakeProvider('one', handles), fakeProvider('two', handles)],
    });

    const directOne = await runtime.createSession({ agent: 'one' });
    const directTwo = await runtime.createSession({ agent: 'two', workspace: { mode: 'direct', path: nested } });
    expect('error' in directOne).toBe(false);
    expect('error' in directTwo).toBe(false);
    expect(await runtime.createSession({ agent: 'one', workspace: { mode: 'exclusive' } })).toMatchObject({
      error: { code: 'WORKSPACE_CONFLICT' },
    });

    if ('error' in directOne || 'error' in directTwo) throw new Error('unexpected create failure');
    await runtime.handleProcessExit(directOne.runtimeSessionId, { exitCode: 0, signal: null, reason: 'completed' });
    expect(await runtime.createSession({ agent: 'one', workspace: { mode: 'exclusive' } })).toMatchObject({
      error: { code: 'WORKSPACE_CONFLICT' },
    });
    await runtime.handleProcessExit(directTwo.runtimeSessionId, { exitCode: 0, signal: null, reason: 'completed' });

    const exclusive = await runtime.createSession({ agent: 'one', workspace: { mode: 'exclusive' } });
    expect('error' in exclusive).toBe(false);
    expect(await runtime.createSession({ agent: 'two' })).toMatchObject({
      error: { code: 'WORKSPACE_CONFLICT' },
    });
    expect(await runtime.createSession({ agent: 'two', workspace: { mode: 'exclusive' } })).toMatchObject({
      error: { code: 'WORKSPACE_CONFLICT' },
    });
    expect(
      'error' in
        (await runtime.createSession({
          agent: 'two',
          workspace: { mode: 'worktree', workspacesRoot: roots },
        })),
    ).toBe(false);
    expect(await runtime.createSession({ agent: 'missing' })).toMatchObject({
      runtimeEpoch: 1,
      error: { code: 'AGENT_NOT_FOUND', message: 'unknown agent provider: missing' },
    });

    await runtime.dispose();
  }, 20_000);

  it('reserves an exclusive claim before asynchronous provider creation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-atomic-'));
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void; input: number[] }>();
    const inner = fakeProvider('one', handles);
    let signalStarted!: () => void;
    let releaseProvider!: () => void;
    const started = new Promise<void>((resolve) => (signalStarted = resolve));
    const providerGate = new Promise<void>((resolve) => (releaseProvider = resolve));
    const provider: AgentProvider = {
      ...inner,
      async createSession(options) {
        signalStarted();
        await providerGate;
        return inner.createSession(options);
      },
    };
    const runtime = createAgentRuntime({ host, defaultCwd: root, providers: [provider] });

    const firstPending = runtime.createSession({ agent: 'one', workspace: { mode: 'exclusive' } });
    await started;
    expect(await runtime.createSession({ agent: 'one' })).toMatchObject({
      error: { code: 'WORKSPACE_CONFLICT' },
    });
    releaseProvider();
    expect('error' in (await firstPending)).toBe(false);

    await runtime.dispose();
  });

  it('passes provider-owned launch options through without interpreting them', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-options-'));
    let received: unknown;
    const provider: AgentProvider = {
      descriptor: { id: 'one', label: 'One' },
      async createSession(options) {
        received = options.agentOptions;
        return fakeProvider('one', new Map()).createSession(options);
      },
    };
    const runtime = createAgentRuntime({ host, defaultCwd: root, providers: [provider] });

    const result = await runtime.createSession({
      agent: 'one',
      agentOptions: { futureProviderFlag: true },
    });

    expect('error' in result).toBe(false);
    expect(received).toEqual({ futureProviderFlag: true });
    await runtime.dispose();
  });

  it('coalesces concurrent idempotent creation into one workspace and provider invocation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-idempotent-source-'));
    await writeFile(join(root, 'file.txt'), 'source');
    const workspacesRoot = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-idempotent-copies-'));
    const registryDirectory = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-idempotent-registry-'));
    const inner = fakeProvider('one', new Map());
    let calls = 0;
    let signalStarted!: () => void;
    let releaseProvider!: () => void;
    const started = new Promise<void>((resolve) => (signalStarted = resolve));
    const providerGate = new Promise<void>((resolve) => (releaseProvider = resolve));
    const provider: AgentProvider = {
      ...inner,
      async createSession(options) {
        calls += 1;
        signalStarted();
        await providerGate;
        return inner.createSession(options);
      },
    };
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [provider],
      creationRegistry: createFileCreationRequestRegistry({ directory: registryDirectory }),
    });
    const request = {
      agent: 'one',
      creationRequestId: 'create-one',
      workspace: { mode: 'copy' as const, workspacesRoot },
      agentOptions: { model: 'one-model' },
    };

    const firstPending = runtime.createSession(request);
    await started;
    const secondPending = runtime.createSession(request);
    expect(calls).toBe(1);
    expect(await readdir(workspacesRoot)).toHaveLength(1);
    releaseProvider();
    const [first, second] = await Promise.all([firstPending, secondPending]);
    expect(second).toEqual(first);
    if ('error' in first) throw new Error('unexpected create failure');
    expect(first).toMatchObject({
      runtimeEpoch: 1,
      terminalSessionId: first.runtimeSessionId,
      externalRefs: [],
    });
    expect(runtime.runtimeRunInfo(first.runtimeRunId)).toMatchObject({ status: 'active' });
    await runtime.dispose();
  });

  it('links run allocation evidence to the winning durable creation claim', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-claim-evidence-'));
    const registryDirectory = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-claim-evidence-registry-'));
    const recordDirectory = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-claim-evidence-records-'));
    const recordPath = join(recordDirectory, 'own-actions.jsonl');
    const backingRegistry = createFileCreationRequestRegistry({ directory: registryDirectory });
    let winningRef: Awaited<ReturnType<CreationRequestRegistry['claim']>>['claim']['ref'] | undefined;
    const creationRegistry: CreationRequestRegistry = {
      async claim(input) {
        const result = await backingRegistry.claim(input);
        winningRef = result.claim.ref;
        return result;
      },
      markTerminal: (input) => backingRegistry.markTerminal(input),
      incrementRuntimeEpoch: (input) => backingRegistry.incrementRuntimeEpoch(input),
      lookup: (input) => backingRegistry.lookup(input),
    };
    const recorder = createActionRecorder({ path: recordPath });
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      recorder,
      providers: [fakeProvider('one', new Map())],
      creationRegistry,
    });

    const created = await runtime.createSession({
      agent: 'one',
      creationRequestId: 'claim-evidence-one',
      externalRefs: [{ namespace: 'test', kind: 'caller', id: 'caller-one' }],
    });
    if ('error' in created) throw new Error('unexpected create failure');
    const allocation = (await recorder.read()).find(
      (action) =>
        isOwnActionV2(action) && action.type === 'run.allocated' && action.runtimeRunId === created.runtimeRunId,
    );
    expect(winningRef).toBeDefined();
    expect(allocation).toMatchObject({
      schemaVersion: 2,
      runtimeEpoch: 1,
      creationClaim: winningRef,
      externalRefs: [{ namespace: 'test', kind: 'caller', id: 'caller-one' }],
    });
    expect(runtime.runtimeRunInfo(created.runtimeRunId)?.creationClaim).toEqual(winningRef);

    if (!allocation || !isOwnActionV2(allocation)) throw new Error('missing allocation record');
    const restartedRecorder = createActionRecorder({ path: recordPath });
    await expect(restartedRecorder.recordV2(allocation)).resolves.toMatchObject({ status: 'duplicate' });
    const physicalAllocations = (await readFile(recordPath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { recordId?: string })
      .filter((record) => record.recordId === allocation.recordId);
    expect(physicalAllocations).toHaveLength(1);
    await runtime.dispose();
  });

  it('rejects a conflicting in-flight request id without another workspace or provider side effect', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-conflict-source-'));
    await writeFile(join(root, 'file.txt'), 'source');
    const workspacesRoot = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-conflict-copies-'));
    const registryDirectory = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-conflict-registry-'));
    const inner = fakeProvider('one', new Map());
    let calls = 0;
    let signalStarted!: () => void;
    let releaseProvider!: () => void;
    const started = new Promise<void>((resolve) => (signalStarted = resolve));
    const providerGate = new Promise<void>((resolve) => (releaseProvider = resolve));
    const provider: AgentProvider = {
      ...inner,
      async createSession(options) {
        calls += 1;
        signalStarted();
        await providerGate;
        return inner.createSession(options);
      },
    };
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [provider],
      creationRegistry: createFileCreationRequestRegistry({ directory: registryDirectory }),
    });
    const base = {
      agent: 'one',
      creationRequestId: 'same-request',
      workspace: { mode: 'copy' as const, workspacesRoot },
    };

    const firstPending = runtime.createSession({ ...base, title: 'first' });
    await started;
    const conflict = await runtime.createSession({ ...base, title: 'different' });
    expect(conflict).toMatchObject({ error: { code: 'CREATION_REQUEST_CONFLICT' } });
    expect(calls).toBe(1);
    expect(await readdir(workspacesRoot)).toHaveLength(1);
    releaseProvider();
    const first = await firstPending;
    if ('error' in first || !('error' in conflict)) throw new Error('unexpected idempotency result');
    expect(conflict.runtimeRunId).toBe(first.runtimeRunId);
    await runtime.dispose();
  });

  it('returns the persisted run allocation on a new host without spawning it again', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-recovery-'));
    const registryDirectory = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-recovery-registry-'));
    let firstCalls = 0;
    let secondCalls = 0;
    const firstInner = fakeProvider('one', new Map());
    const secondInner = fakeProvider('one', new Map());
    const firstProvider: AgentProvider = {
      ...firstInner,
      async createSession(options) {
        firstCalls += 1;
        return firstInner.createSession(options);
      },
    };
    const secondProvider: AgentProvider = {
      ...secondInner,
      async createSession(options) {
        secondCalls += 1;
        return secondInner.createSession(options);
      },
    };
    const request = { agent: 'one', creationRequestId: 'recover-one' };
    const firstRuntime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [firstProvider],
      creationRegistry: createFileCreationRequestRegistry({ directory: registryDirectory }),
    });
    const first = await firstRuntime.createSession(request);
    if ('error' in first) throw new Error('unexpected create failure');

    const recoveredRuntime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [secondProvider],
      creationRegistry: createFileCreationRequestRegistry({ directory: registryDirectory }),
    });
    const retry = await recoveredRuntime.createSession(request);
    expect(retry).toMatchObject({
      runtimeRunId: first.runtimeRunId,
      runtimeEpoch: 1,
      error: { code: 'CREATION_REQUEST_RECOVERY_REQUIRED' },
    });
    expect(firstCalls).toBe(1);
    expect(secondCalls).toBe(0);
    await recoveredRuntime.dispose();
    await firstRuntime.dispose();
  });

  it('returns the persisted terminal outcome instead of recreating completed work', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-terminal-retry-'));
    const registryDirectory = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-terminal-registry-'));
    const request = { agent: 'one', creationRequestId: 'terminal-one' };
    const firstRuntime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [fakeProvider('one', new Map())],
      creationRegistry: createFileCreationRequestRegistry({ directory: registryDirectory }),
    });
    const created = await firstRuntime.createSession(request);
    if ('error' in created) throw new Error('unexpected create failure');
    await firstRuntime.handleProcessExit(created.terminalSessionId, {
      exitCode: 0,
      signal: null,
      reason: 'completed',
    });

    let calls = 0;
    const provider = fakeProvider('one', new Map());
    const retryRuntime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [
        {
          ...provider,
          async createSession(options) {
            calls += 1;
            return provider.createSession(options);
          },
        },
      ],
      creationRegistry: createFileCreationRequestRegistry({ directory: registryDirectory }),
    });
    expect(await retryRuntime.createSession(request)).toMatchObject({
      runtimeRunId: created.runtimeRunId,
      error: { code: 'CREATION_REQUEST_TERMINAL' },
      terminalOutcome: { kind: 'closed', reason: 'process-exit' },
    });
    expect(calls).toBe(0);
    await retryRuntime.dispose();
    await firstRuntime.dispose();
  });

  it('fails idempotent creation before workspace/provider work when no durable registry is available', async () => {
    let calls = 0;
    const provider = fakeProvider('one', new Map());
    const runtime = createAgentRuntime({
      host,
      defaultCwd: '/path-that-must-not-be-opened',
      providers: [
        {
          ...provider,
          async createSession(options) {
            calls += 1;
            return provider.createSession(options);
          },
        },
      ],
    });

    const result = await runtime.createSession({ agent: 'one', creationRequestId: 'needs-durability' });
    expect(result).toMatchObject({
      runtimeEpoch: 1,
      error: { code: 'CREATION_CLAIM_STORE_UNAVAILABLE' },
    });
    expect(calls).toBe(0);
    expect(runtime.runtimeRunInfo(result.runtimeRunId)).toMatchObject({ status: 'terminal' });
    await runtime.dispose();
  });

  it('rejects non-JSON provider options only when idempotency requires a deterministic fingerprint', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-fingerprint-'));
    const registryDirectory = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-fingerprint-registry-'));
    let calls = 0;
    const inner = fakeProvider('one', new Map());
    const provider: AgentProvider = {
      ...inner,
      async createSession(options) {
        calls += 1;
        return inner.createSession(options);
      },
    };
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [provider],
      creationRegistry: createFileCreationRequestRegistry({ directory: registryDirectory }),
    });
    const agentOptions = { callback: () => undefined };

    expect(
      await runtime.createSession({ agent: 'one', creationRequestId: 'fingerprinted', agentOptions }),
    ).toMatchObject({ error: { code: 'CREATION_REQUEST_NOT_FINGERPRINTABLE' } });
    expect(calls).toBe(0);
    expect('error' in (await runtime.createSession({ agent: 'one', agentOptions }))).toBe(false);
    expect(calls).toBe(1);
    await runtime.dispose();
  });

  it('returns stable run identity for workspace and provider creation failures', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-failures-'));
    const recordRoot = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-failure-records-'));
    const recorder = createActionRecorder({ path: join(recordRoot, 'own-actions.jsonl') });
    let calls = 0;
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      recorder,
      providers: [
        {
          descriptor: { id: 'broken', label: 'Broken' },
          async createSession() {
            calls += 1;
            throw new Error('provider secret detail');
          },
        },
      ],
    });

    const workspaceFailure = await runtime.createSession({
      agent: 'broken',
      workspace: { mode: 'direct', path: join(root, 'missing') },
    });
    expect(workspaceFailure).toMatchObject({ runtimeEpoch: 1, error: { code: 'WORKSPACE_CREATE_FAILED' } });
    expect(runtime.runtimeRunInfo(workspaceFailure.runtimeRunId)).toMatchObject({ status: 'terminal' });
    expect(calls).toBe(0);

    const providerFailure = await runtime.createSession({ agent: 'broken' });
    expect(providerFailure).toMatchObject({ runtimeEpoch: 1, error: { code: 'AGENT_SESSION_CREATE_FAILED' } });
    expect(JSON.stringify(providerFailure)).not.toContain('provider secret detail');
    expect(runtime.runtimeRunInfo(providerFailure.runtimeRunId)).toMatchObject({ status: 'terminal' });
    expect(calls).toBe(1);
    const records = (await recorder.read()).filter(isOwnActionV2);
    expect(
      records.filter((record) => record.runtimeRunId === workspaceFailure.runtimeRunId).map((record) => record.type),
    ).toEqual(['run.allocated', 'run.start-failed']);
    expect(
      records.filter((record) => record.runtimeRunId === providerFailure.runtimeRunId).map((record) => record.type),
    ).toEqual([
      'run.allocated',
      'workspace.allocated',
      'workspace.baseline',
      'run.start-failed',
      'workspace.finalized',
    ]);
    expect(records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'run.start-failed', stage: 'workspace', code: 'WORKSPACE_CREATE_FAILED' }),
        expect.objectContaining({
          type: 'run.start-failed',
          stage: 'process-spawn',
          code: 'AGENT_SESSION_CREATE_FAILED',
        }),
        expect.objectContaining({
          type: 'workspace.finalized',
          runtimeRunId: providerFailure.runtimeRunId,
          trigger: 'preparation-failure',
          cleanupOutcome: 'not-applicable',
        }),
      ]),
    );
    expect(JSON.stringify(records)).not.toContain('provider secret detail');
    await runtime.dispose();
  });

  /** One provider whose creation and preparation both throw whatever `throws.next` holds when they are called. */
  async function throwingProviderRuntime() {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-refusal-'));
    const recordRoot = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-refusal-records-'));
    const recorder = createActionRecorder({ path: join(recordRoot, 'own-actions.jsonl') });
    const errors: Error[] = [];
    const throws: { next: unknown } = { next: undefined };
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      recorder,
      onError: (error) => errors.push(error),
      providers: [
        {
          descriptor: { id: 'example', label: 'Example' },
          async createSession() {
            throw throws.next;
          },
          async prepareSession() {
            throw throws.next;
          },
        },
      ],
    });
    return { runtime, recorder, errors, throws };
  }

  it("carries a provider's own refusal to the failure, its words and its code, the run failed as any failed start", async () => {
    const { runtime, recorder, errors, throws } = await throwingProviderRuntime();
    const sentence = 'your user settings turn hooks off, and a managed session is observed through hooks';
    throws.next = new AgentLaunchRefusedError('EXAMPLE_HOOKS_OFF', sentence);
    const refused = { code: 'AGENT_LAUNCH_REFUSED', message: sentence, refusal: { code: 'EXAMPLE_HOOKS_OFF' } };

    const created = await runtime.createSession({ agent: 'example' });
    expect(created).toMatchObject({ terminalOutcome: { kind: 'failed', code: 'AGENT_LAUNCH_REFUSED' } });
    expect('error' in created && created.error).toEqual(refused);
    const prepared = await runtime.prepareSession({ agent: 'example' });
    expect('error' in prepared && prepared.error).toEqual(refused);
    for (const failure of [created, prepared]) {
      expect(runtime.runtimeRunInfo(failure.runtimeRunId!)).toMatchObject({
        status: 'terminal',
        terminalOutcome: { kind: 'failed', code: 'AGENT_LAUNCH_REFUSED' },
      });
    }
    // Still the reporter's, and recorded as a start that failed where it failed.
    expect(errors).toEqual([throws.next, throws.next]);
    expect((await recorder.read()).filter(isOwnActionV2)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'run.start-failed', stage: 'process-spawn', code: 'AGENT_LAUNCH_REFUSED' }),
        expect.objectContaining({ type: 'run.start-failed', stage: 'preparation', code: 'AGENT_LAUNCH_REFUSED' }),
      ]),
    );
    await runtime.dispose();
  });

  it("holds a refusal's words to one printable line within the bound, and says its own when none are left", async () => {
    const { runtime, throws } = await throwingProviderRuntime();
    throws.next = new AgentLaunchRefusedError(
      'EXAMPLE_HOOKS_OFF',
      `turn \u001b[31mhooks\u0007 on\r\nin ${'x'.repeat(900)}`,
    );
    const bounded = await runtime.prepareSession({ agent: 'example' });
    const words = 'error' in bounded ? bounded.error.message : '';
    expect(words.startsWith('turn [31mhooks on in xxx')).toBe(true);
    expect(Array.from(words)).toHaveLength(MAX_REFUSAL_MESSAGE_LENGTH);
    expect(words.endsWith('…')).toBe(true);
    throws.next = new AgentLaunchRefusedError('EXAMPLE_HOOKS_OFF', '\u0000\u001b\n\t');
    expect(await runtime.createSession({ agent: 'example' })).toMatchObject({
      error: { code: 'AGENT_LAUNCH_REFUSED', message: 'agent launch refused: example' },
    });
    await runtime.dispose();
  });

  it('keeps the generic words for anything else a provider throws, whatever its text or its code', async () => {
    const { runtime, errors, throws } = await throwingProviderRuntime();
    for (const internal of [
      new Error('secret path /Users/someone/.example/settings.json token=abc123'),
      Object.assign(new Error('secret path /Users/someone/.example'), { code: 'EXAMPLE_HOOKS_OFF' }),
    ]) {
      throws.next = internal;
      const notCreated = await runtime.createSession({ agent: 'example' });
      const notPrepared = await runtime.prepareSession({ agent: 'example' });
      expect('error' in notCreated && notCreated.error).toEqual({
        code: 'AGENT_SESSION_CREATE_FAILED',
        message: 'agent session creation failed: example',
      });
      expect('error' in notPrepared && notPrepared.error).toEqual({
        code: 'AGENT_SESSION_CREATE_FAILED',
        message: 'agent session preparation failed: example',
      });
      expect(JSON.stringify([notCreated, notPrepared])).not.toContain('secret');
      expect(errors.at(-1)).toBe(internal);
    }
    await runtime.dispose();
  });

  it('keeps run and terminal registries distinct and preserves provider event identity while restamping', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-event-identity-'));
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const runtime = createAgentRuntime({ host, defaultCwd: root, providers: [fakeProvider('one', handles)] });
    const observed: Array<{
      terminalSessionId: string;
      eventId: string;
      runtimeRunId: string;
      runtimeEpoch: number;
      sequence: number;
      sourceEventRef: unknown;
    }> = [];
    runtime.onEvent((terminalSessionId, envelope) => {
      observed.push({
        terminalSessionId,
        eventId: envelope.eventId,
        runtimeRunId: envelope.runtimeRunId,
        runtimeEpoch: envelope.runtimeEpoch,
        sequence: envelope.sequence,
        sourceEventRef: envelope.sourceEventRef,
      });
    });
    const created = await runtime.createSession({ agent: 'one' });
    if ('error' in created) throw new Error('unexpected create failure');

    expect(runtime.sessionInfo(created.terminalSessionId)?.runtimeRunId).toBe(created.runtimeRunId);
    expect(runtime.sessionInfo(created.runtimeRunId)).toBeUndefined();
    expect(runtime.runtimeRunInfo(created.runtimeRunId)?.terminalSessionId).toBe(created.terminalSessionId);
    expect(runtime.runtimeRunInfo(created.terminalSessionId)).toBeUndefined();

    handles.get(created.terminalSessionId)!.emit(
      testEnvelope(
        { type: 'session:ready' },
        {
          eventId: 'provider-event-1',
          sourceEventRef: {
            namespace: 'provider-semantic',
            eventId: 'provider-event-1',
            revisionKey: 'response-1:4',
            sourceGeneration: 3,
            cursorStart: 100,
            cursorEnd: 144,
          },
          sequence: 99,
          sessionId: created.sessionId,
          timestamp: '2026-08-16T18:00:00.000Z',
          monotonicTime: 99,
        },
      ),
    );
    expect(observed.at(-1)).toEqual({
      terminalSessionId: created.terminalSessionId,
      eventId: expect.stringMatching(/^source:[0-9a-f]{64}$/),
      runtimeRunId: created.runtimeRunId,
      runtimeEpoch: 1,
      sequence: expect.any(Number),
      sourceEventRef: {
        namespace: 'provider-semantic',
        eventId: 'provider-event-1',
        revisionKey: 'response-1:4',
        sourceGeneration: 3,
        cursorStart: 100,
        cursorEnd: 144,
      },
    });
    expect(observed.at(-1)!.sequence).not.toBe(99);
    const firstRevisionId = observed.at(-1)!.eventId;
    handles.get(created.terminalSessionId)!.emit(
      testEnvelope(
        { type: 'session:ready' },
        {
          sourceEventRef: {
            namespace: 'provider-semantic',
            eventId: 'provider-event-1',
            revisionKey: 'response-1:5',
            sourceGeneration: 3,
            cursorStart: 100,
            cursorEnd: 160,
          },
          sessionId: created.sessionId,
          timestamp: '2026-08-16T18:00:01.000Z',
          monotonicTime: 100,
        },
      ),
    );
    expect(observed.at(-1)!.eventId).not.toBe(firstRevisionId);
    const revisedEventId = observed.at(-1)!.eventId;
    const observedRevisions = observed.length;
    handles.get(created.terminalSessionId)!.emit(
      testEnvelope(
        { type: 'session:ready' },
        {
          sourceEventRef: {
            namespace: 'provider-semantic',
            eventId: 'provider-event-1',
            revisionKey: 'response-1:5',
            sourceGeneration: 3,
            cursorStart: 100,
            cursorEnd: 160,
          },
          sessionId: created.sessionId,
          timestamp: '2026-08-16T18:00:02.000Z',
          monotonicTime: 101,
        },
      ),
    );
    expect(observed).toHaveLength(observedRevisions);
    expect(observed.at(-1)!.eventId).toBe(revisedEventId);
    await runtime.dispose();
  });

  it('does not alias run and terminal registries even when their opaque ids are equal', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-equal-identities-'));
    const registryDirectory = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-equal-registry-'));
    const creationRegistry = createFileCreationRequestRegistry({ directory: registryDirectory });
    await creationRegistry.claim({
      creationRequestId: 'equal-identities',
      canonicalFingerprint: '{}',
      proposedRuntimeRunId: 'same-opaque-id',
      operation: 'create',
    });
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [fakeProvider('one', new Map())],
      creationRegistry,
    });
    const session = standaloneSession('native-one', 'same-opaque-id');
    const workspace = await createWorkspace({ mode: 'direct', path: root });
    const restored = await runtime.restoreSession({
      creationRequestId: 'equal-identities',
      runtimeRunId: 'same-opaque-id',
      expectedRuntimeEpoch: 1,
      agent: 'one',
      session,
      workspace,
    });
    if ('error' in restored) throw new Error('unexpected restore failure');

    expect(runtime.sessionInfo('same-opaque-id')).toMatchObject({ terminalSessionId: 'same-opaque-id' });
    expect(runtime.runtimeRunInfo('same-opaque-id')).toMatchObject({
      runtimeRunId: 'same-opaque-id',
      status: 'active',
    });
    expect(runtime.sessionInfo('same-opaque-id')).not.toBe(runtime.runtimeRunInfo('same-opaque-id'));
    await runtime.dispose();
  });

  it('keeps two resumed runs distinct while joining them through one native session claim', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-resume-identity-'));
    let counter = 0;
    const provider: AgentProvider = {
      descriptor: { id: 'one', label: 'One' },
      async createSession(options) {
        return standaloneSession(options.resume ?? 'new-native', `terminal-${++counter}`);
      },
    };
    const runtime = createAgentRuntime({ host, defaultCwd: root, providers: [provider] });
    const first = await runtime.createSession({ agent: 'one', resume: 'shared-native' });
    const second = await runtime.createSession({ agent: 'one', resume: 'shared-native' });
    if ('error' in first || 'error' in second) throw new Error('unexpected create failure');

    expect(first.nativeSession.id).toBe('shared-native');
    expect(second.nativeSession.id).toBe('shared-native');
    expect(first.runtimeRunId).not.toBe(second.runtimeRunId);
    expect(first.terminalSessionId).not.toBe(second.terminalSessionId);
    await runtime.dispose();
  });

  it('restores an allocated run with one epoch increment and restarts local delivery order', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-restore-'));
    const registryDirectory = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-restore-registry-'));
    const request = {
      agent: 'one',
      creationRequestId: 'restore-run-one',
      externalRefs: [{ namespace: 'test', kind: 'caller' as const, id: 'caller-1' }],
    };
    const originalRuntime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [fakeProvider('one', new Map())],
      creationRegistry: createFileCreationRequestRegistry({ directory: registryDirectory }),
    });
    const original = await originalRuntime.createSession(request);
    if ('error' in original) throw new Error('unexpected create failure');

    const restoredRuntime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [fakeProvider('one', new Map())],
      creationRegistry: createFileCreationRequestRegistry({ directory: registryDirectory }),
    });
    const observed: Array<{ epoch: number; sequence: number }> = [];
    restoredRuntime.onEvent((_terminalSessionId, envelope) => {
      observed.push({ epoch: envelope.runtimeEpoch, sequence: envelope.sequence });
    });
    const restoredHarness = sessionHarness(original.nativeSession.id, 'restored-terminal');
    const restoredSession = restoredHarness.session;
    const restoredWorkspace = await createWorkspace({ mode: 'direct', path: root });
    const restored = await restoredRuntime.restoreSession({
      creationRequestId: request.creationRequestId,
      runtimeRunId: original.runtimeRunId,
      expectedRuntimeEpoch: 1,
      agent: 'one',
      session: restoredSession,
      workspace: restoredWorkspace,
      externalRefs: request.externalRefs,
    });
    if ('error' in restored) throw new Error(`unexpected restore failure: ${restored.error.code}`);

    expect(restored).toMatchObject({
      runtimeRunId: original.runtimeRunId,
      runtimeEpoch: 2,
      terminalSessionId: 'restored-terminal',
    });
    expect(observed[0]).toEqual({ epoch: 2, sequence: 1 });
    restoredHarness.emit({
      ...testEnvelope(
        { type: 'session:ready' },
        {
          eventId: 'old-runtime-event',
          sequence: 99,
          sessionId: original.nativeSession.id,
          timestamp: '2026-08-16T18:00:00.000Z',
          monotonicTime: 99,
          source: 'runtime',
          confidence: 'derived',
        },
      ),
      runtimeRunId: original.runtimeRunId,
      runtimeEpoch: 1,
    } as AgentEventEnvelope);
    expect(observed).toEqual([{ epoch: 2, sequence: 1 }]);
    restoredHarness.emit(
      testEnvelope(
        { type: 'session:ready' },
        {
          eventId: 'current-provider-event',
          sequence: 1,
          sessionId: original.nativeSession.id,
          timestamp: '2026-08-16T18:00:01.000Z',
          monotonicTime: 100,
        },
      ),
    );
    expect(observed.at(-1)).toEqual({ epoch: 2, sequence: 2 });
    expect(
      await restoredRuntime.restoreSession({
        creationRequestId: request.creationRequestId,
        runtimeRunId: original.runtimeRunId,
        expectedRuntimeEpoch: 1,
        agent: 'one',
        session: restoredSession,
        workspace: restoredWorkspace,
        externalRefs: request.externalRefs,
      }),
    ).toEqual(restored);
    expect(restoredRuntime.runtimeRunInfo(original.runtimeRunId)?.runtimeEpoch).toBe(2);
    await restoredRuntime.dispose();
    await originalRuntime.dispose();
  });

  it('prepares without spawning, binds before exec, and adopts the same pane idempotently', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-prepare-'));
    const registryDirectory = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-prepare-registry-'));
    const hooks: {
      prepareCount: number;
      adoptCount: number;
      disposeCount: number;
      preparedRuntimeRunId?: string;
    } = { prepareCount: 0, adoptCount: 0, disposeCount: 0 };
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [preparableProvider('one', hooks)],
      creationRegistry: createFileCreationRequestRegistry({ directory: registryDirectory }),
    });

    const prepareRequest = { agent: 'one', creationRequestId: 'prepare-one' };
    const prepared = await runtime.prepareSession(prepareRequest);
    expect('error' in prepared).toBe(false);
    if ('error' in prepared) throw new Error('unexpected prepare failure');
    expect(await runtime.prepareSession(prepareRequest)).toEqual(prepared);
    expect(hooks.prepareCount).toBe(1);
    expect(hooks.preparedRuntimeRunId).toBe(prepared.runtimeRunId);
    expect(prepared).toMatchObject({
      agent: 'one',
      runtimeEpoch: 1,
      sessionId: 'one-prepared-1',
      launch: {
        command: '/opt/one',
        args: ['--session-id', 'one-prepared-1'],
        cwd: prepared.workspace.root,
        env: { PREPARED_TOKEN: 'secret' },
      },
    });
    expect(runtime.sessionInfo('existing-pane')).toBeUndefined();

    const first = await runtime.adoptPrepared(prepared.preparationId, {
      runtimeRunId: prepared.runtimeRunId,
      terminalSessionId: 'existing-pane',
      processId: 4242,
    });
    expect(first).toMatchObject({
      agent: 'one',
      runtimeRunId: prepared.runtimeRunId,
      runtimeEpoch: 1,
      sessionId: prepared.sessionId,
      terminalSessionId: 'existing-pane',
      runtimeSessionId: 'existing-pane',
      preparationId: prepared.preparationId,
      processId: 4242,
    });
    expect(runtime.runtimeRunInfo(prepared.runtimeRunId)).toMatchObject({
      runtimeRunId: prepared.runtimeRunId,
      terminalSessionId: 'existing-pane',
      status: 'active',
    });
    expect(await runtime.adoptPrepared(prepared.preparationId, { runtimeSessionId: 'existing-pane' })).toEqual(first);
    expect(await runtime.adoptPrepared(prepared.preparationId, { runtimeSessionId: 'other-pane' })).toMatchObject({
      error: { code: 'PREPARATION_ALREADY_ADOPTED' },
    });
    expect(hooks.adoptCount).toBe(1);
    expect(await runtime.submitPrompt('existing-pane', { text: 'hello' })).toMatchObject({ status: 'confirmed' });

    await runtime.handleProcessExit('existing-pane', { exitCode: 0, signal: null, reason: 'completed' });
    expect(runtime.sessionInfo('existing-pane')).toBeUndefined();
    expect(hooks.disposeCount).toBe(1);
    await runtime.dispose();
  });

  it('reports unsupported providers and terminal conflicts without consuming the preparation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-unsupported-'));
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const hooks = { prepareCount: 0, adoptCount: 0, disposeCount: 0 };
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [fakeProvider('plain', handles), preparableProvider('prepared', hooks)],
    });

    expect(await runtime.prepareSession({ agent: 'plain' })).toMatchObject({
      error: { code: 'PREPARATION_UNSUPPORTED' },
    });
    const existing = await runtime.createSession({ agent: 'plain' });
    if ('error' in existing) throw new Error('unexpected create failure');
    const prepared = await runtime.prepareSession({ agent: 'prepared' });
    if ('error' in prepared) throw new Error('unexpected prepare failure');
    expect(
      await runtime.adoptPrepared(prepared.preparationId, { runtimeSessionId: existing.runtimeSessionId }),
    ).toMatchObject({ error: { code: 'RUNTIME_SESSION_CONFLICT' } });
    expect(hooks.adoptCount).toBe(0);
    expect(await runtime.cancelPrepared(prepared.preparationId)).toEqual({ cancelled: true });
    await runtime.dispose();
  });

  it('expires unused preparations, cleans their copy workspace, and returns a typed error', async () => {
    vi.useFakeTimers();
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-expiry-'));
    await writeFile(join(root, 'file.txt'), 'source');
    const workspacesRoot = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-expiry-copies-'));
    const hooks = { prepareCount: 0, adoptCount: 0, disposeCount: 0 };
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      preparationTtlMs: 25,
      providers: [preparableProvider('one', hooks)],
    });

    const prepared = await runtime.prepareSession({
      agent: 'one',
      workspace: { mode: 'copy', workspacesRoot },
    });
    if ('error' in prepared) throw new Error('unexpected prepare failure');
    const preparedRoot = prepared.workspace.root;
    expect(existsSync(preparedRoot)).toBe(true);

    await vi.advanceTimersByTimeAsync(25);
    expect(await runtime.adoptPrepared(prepared.preparationId, { runtimeSessionId: 'late-pane' })).toMatchObject({
      error: { code: 'PREPARATION_EXPIRED' },
    });
    expect(existsSync(preparedRoot)).toBe(false);
    expect(hooks.disposeCount).toBe(1);
    await runtime.dispose();
  });

  it('finalizes a cancelled preparation once before removing its workspace', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-cancel-provenance-'));
    await writeFile(join(root, 'file.txt'), 'source');
    const workspacesRoot = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-cancel-copies-'));
    const recordRoot = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-cancel-records-'));
    const recorder = createActionRecorder({ path: join(recordRoot, 'own-actions.jsonl') });
    const hooks = { prepareCount: 0, adoptCount: 0, disposeCount: 0 };
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      recorder,
      providers: [preparableProvider('one', hooks)],
    });
    const prepared = await runtime.prepareSession({
      agent: 'one',
      workspace: { mode: 'copy', workspacesRoot },
    });
    if ('error' in prepared) throw new Error('unexpected prepare failure');
    expect(existsSync(prepared.workspace.root)).toBe(true);

    expect(await runtime.cancelPrepared(prepared.preparationId)).toEqual({ cancelled: true });
    expect(await runtime.cancelPrepared(prepared.preparationId)).toEqual({ cancelled: true });
    expect(existsSync(prepared.workspace.root)).toBe(false);
    const finals = (await recorder.read()).filter(
      (record) =>
        isOwnActionV2(record) &&
        record.runtimeRunId === prepared.runtimeRunId &&
        (record.type === 'workspace.finalized' || record.type === 'workspace.finalization-failed'),
    );
    expect(finals).toEqual([
      expect.objectContaining({
        type: 'workspace.finalized',
        trigger: 'cancellation',
        cleanupOutcome: 'removed',
        retained: false,
      }),
    ]);
    await runtime.dispose();
  });

  it('linearizes concurrent adoption and lets the shim cancel after an exec failure', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-adopt-race-'));
    let releaseAdoption!: () => void;
    const adoptionGate = new Promise<void>((resolve) => (releaseAdoption = resolve));
    const hooks = { prepareCount: 0, adoptCount: 0, disposeCount: 0, adoptionGate };
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [preparableProvider('one', hooks)],
    });
    const prepared = await runtime.prepareSession({ agent: 'one' });
    if ('error' in prepared) throw new Error('unexpected prepare failure');

    const first = runtime.adoptPrepared(prepared.preparationId, { runtimeSessionId: 'pane' });
    const second = runtime.adoptPrepared(prepared.preparationId, { runtimeSessionId: 'pane' });
    expect(await runtime.adoptPrepared(prepared.preparationId, { runtimeSessionId: 'other-pane' })).toMatchObject({
      error: { code: 'PREPARATION_ALREADY_ADOPTED' },
    });
    releaseAdoption();
    expect(await second).toEqual(await first);
    expect(hooks.adoptCount).toBe(1);

    expect(await runtime.cancelPrepared(prepared.preparationId)).toEqual({ cancelled: true });
    expect(runtime.sessionInfo('pane')).toBeUndefined();
    expect(await runtime.cancelPrepared(prepared.preparationId)).toEqual({ cancelled: true });
    expect(hooks.disposeCount).toBe(1);
    await runtime.dispose();
  });

  it('retains a dirty worktree with one complete finalization record', async () => {
    const root = await makeRepo();
    const workspacesRoot = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-retained-worktrees-'));
    const recordRoot = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-retained-records-'));
    const path = join(recordRoot, 'own-actions.jsonl');
    const recorder = createActionRecorder({ path });
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      recorder,
      providers: [fakeProvider('one', new Map())],
    });
    const created = await runtime.createSession({
      agent: 'one',
      workspace: { mode: 'worktree', workspacesRoot },
    });
    if ('error' in created) throw new Error('unexpected create failure');
    await writeFile(join(created.workspace.root, 'uncommitted-private-name.ts'), 'work\n');

    const final = await runtime.handleProcessExit(created.terminalSessionId, {
      exitCode: 0,
      signal: null,
      reason: 'completed',
    });
    expect(final).toMatchObject({ retained: true, metadata: { filesTouched: ['uncommitted-private-name.ts'] } });
    expect(existsSync(created.workspace.root)).toBe(true);
    const terminalRecords = (await recorder.read()).filter(
      (record) =>
        isOwnActionV2(record) &&
        record.runtimeRunId === created.runtimeRunId &&
        (record.type === 'workspace.finalized' || record.type === 'workspace.finalization-failed'),
    );
    expect(terminalRecords).toEqual([
      expect.objectContaining({
        type: 'workspace.finalized',
        outcome: 'complete',
        cleanupOutcome: 'retained-dirty',
        retained: true,
        filesTouchedCount: 1,
      }),
    ]);
    expect(await readFile(path, 'utf8')).not.toContain('uncommitted-private-name.ts');
    await execFileAsync('git', ['-C', root, 'worktree', 'remove', created.workspace.root, '--force']);
    await runtime.dispose();
  });

  it('records one failed finalization when crash-time workspace evidence is unavailable', async () => {
    const root = await makeRepo();
    const workspacesRoot = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-failed-final-worktrees-'));
    const recordRoot = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-failed-final-records-'));
    const recorder = createActionRecorder({ path: join(recordRoot, 'own-actions.jsonl') });
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      recorder,
      providers: [fakeProvider('one', new Map())],
    });
    const created = await runtime.createSession({
      agent: 'one',
      workspace: { mode: 'worktree', workspacesRoot },
    });
    if ('error' in created) throw new Error('unexpected create failure');
    await rm(created.workspace.root, { recursive: true, force: true });

    await expect(
      runtime.handleProcessExit(created.terminalSessionId, { exitCode: 1, signal: null, reason: 'crash' }),
    ).resolves.toBeUndefined();
    await runtime.dispose();
    const terminalRecords = (await recorder.read()).filter(
      (record) =>
        isOwnActionV2(record) &&
        record.runtimeRunId === created.runtimeRunId &&
        (record.type === 'workspace.finalized' || record.type === 'workspace.finalization-failed'),
    );
    expect(terminalRecords).toEqual([
      expect.objectContaining({
        type: 'workspace.finalization-failed',
        outcome: 'failed',
        trigger: 'crash',
        cleanupOutcome: 'failed',
        retained: true,
      }),
    ]);
    await execFileAsync('git', ['-C', root, 'worktree', 'prune']);
  });

  it.each([undefined, 'pending-preparation'])(
    'waits for pending preparation cleanup during shutdown (%s)',
    async (creationRequestId) => {
      const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-pending-prepare-'));
      const source = join(root, 'source');
      await mkdir(source);
      const workspacesRoot = join(root, 'copies');
      const recorder = createActionRecorder({ path: join(root, 'own-actions.jsonl') });
      let release!: () => void;
      let entered!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const started = new Promise<void>((resolve) => (entered = resolve));
      const hooks = { prepareCount: 0, adoptCount: 0, disposeCount: 0 };
      const provider = preparableProvider('one', hooks);
      const prepare = provider.prepareSession!;
      provider.prepareSession = async (options) => {
        const prepared = await prepare(options);
        entered();
        await gate;
        return prepared;
      };
      provider.dispose = vi.fn();
      const runtime = createAgentRuntime({
        host,
        defaultCwd: source,
        recorder,
        creationRegistry: createFileCreationRequestRegistry({ directory: join(root, 'registry') }),
        providers: [provider],
      });
      const pending = runtime.prepareSession({
        agent: 'one',
        creationRequestId,
        workspace: { mode: 'copy', workspacesRoot },
      });
      let shutdown: ReturnType<typeof runtime.dispose> | undefined;
      try {
        await started;
        let finished = false;
        shutdown = runtime.dispose().then((result) => {
          finished = true;
          return result;
        });
        await new Promise((resolve) => setImmediate(resolve));
        expect(finished).toBe(false);
        expect(provider.dispose).not.toHaveBeenCalled();

        release();
        const result = await pending;
        expect(result).toMatchObject({ error: { code: 'PREPARATION_CANCELLED' } });
        await shutdown;
        await runtime.dispose();
        expect(hooks.disposeCount).toBe(1);
        expect(provider.dispose).toHaveBeenCalledTimes(1);
        expect(await readdir(workspacesRoot)).toEqual([]);
        const finals = (await recorder.read()).filter(
          (record) => isOwnActionV2(record) && record.type === 'workspace.finalized',
        );
        expect(finals).toEqual([
          expect.objectContaining({ trigger: 'runtime-disposal', cleanupOutcome: 'removed', retained: false }),
        ]);
      } finally {
        release();
        await pending;
        await shutdown;
        await runtime.dispose();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it('waits for an anonymous session creation before disposing its provider', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-pending-create-'));
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const started = new Promise<void>((resolve) => (entered = resolve));
    const provider = fakeProvider('one', new Map());
    const create = provider.createSession;
    const sessionDispose = vi.fn(async () => undefined);
    provider.createSession = async (options) => {
      entered();
      await gate;
      return { ...(await create(options)), dispose: sessionDispose };
    };
    provider.dispose = vi.fn(() => {
      expect(sessionDispose).toHaveBeenCalledTimes(1);
    });
    const runtime = createAgentRuntime({ host, defaultCwd: root, providers: [provider] });
    const pending = runtime.createSession({ agent: 'one' });
    let shutdown: ReturnType<typeof runtime.dispose> | undefined;
    try {
      await started;
      shutdown = runtime.dispose();
      await new Promise((resolve) => setImmediate(resolve));
      expect(provider.dispose).not.toHaveBeenCalled();
      release();
      const result = await pending;
      expect(result).not.toHaveProperty('error');
      await shutdown;
      expect(sessionDispose).toHaveBeenCalledTimes(1);
      expect(provider.dispose).toHaveBeenCalledTimes(1);
      expect(runtime.sessionInfo('one-runtime-1')).toBeUndefined();
    } finally {
      release();
      await pending;
      await shutdown;
      await runtime.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('finalizes an active workspace once when the runtime is disposed repeatedly', async () => {
    const root = await makeRepo();
    const recordRoot = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-disposal-records-'));
    const recorder = createActionRecorder({ path: join(recordRoot, 'own-actions.jsonl') });
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      recorder,
      providers: [fakeProvider('one', new Map())],
    });
    const created = await runtime.createSession({ agent: 'one' });
    if ('error' in created) throw new Error('unexpected create failure');

    await runtime.dispose();
    await runtime.dispose();
    const terminalRecords = (await recorder.read()).filter(
      (record) =>
        isOwnActionV2(record) &&
        record.runtimeRunId === created.runtimeRunId &&
        (record.type === 'workspace.finalized' || record.type === 'workspace.finalization-failed'),
    );
    expect(terminalRecords).toEqual([
      expect.objectContaining({ type: 'workspace.finalized', trigger: 'runtime-disposal' }),
    ]);
  });

  it('publishes the host exit before cleanup and removes a clean monitor last', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-monitor-clean-'));
    const timeline: string[] = [];
    const provider: AgentProvider = {
      descriptor: { id: 'monitor-clean', label: 'Monitor Clean' },
      executionMode: 'native-tui',
      async createSession() {
        return {
          sessionId: 'monitor-clean-native',
          runtimeSessionId: 'monitor-clean-terminal',
          observationLevel: () => 'native-hooks',
          events: { onCandidate: () => () => undefined },
          services: {
            prompt: {
              async submit() {
                return { status: 'confirmed' };
              },
            },
          },
          async dispose() {
            timeline.push('resource:disposed');
          },
        };
      },
    };
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [provider],
    });
    runtime.onMonitorState((state) => {
      if (!state.alive) timeline.push(`state:${state.status}`);
    });
    runtime.onMonitorNotification((notice) => timeline.push(`notice:${notice.type}`));
    runtime.onMonitorRemoved(() => timeline.push('monitor:removed'));

    const created = await runtime.createSession({ agent: 'monitor-clean' });
    if ('error' in created) throw new Error('unexpected create failure');
    const handle = runtime.observeMonitor(created.runtimeRunId);
    await expect(handle.ready).resolves.toMatchObject({
      runtimeRunId: created.runtimeRunId,
      alive: true,
      modes: { execution: 'native-tui' },
      freshness: { level: 'native-hooks' },
    });

    await runtime.handleProcessExit(created.terminalSessionId, {
      exitCode: 0,
      signal: null,
      reason: 'completed',
    });

    expect(timeline).toEqual(['state:idle', 'notice:session.ended', 'resource:disposed', 'monitor:removed']);
    expect(runtime.monitorState(created.runtimeRunId)).toBeUndefined();
    await runtime.dispose();
  });

  it('normalizes host terminal outcomes before deciding whether to retain a failure', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-monitor-host-exit-'));
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [fakeProvider('monitor-host-exit', new Map())],
    });
    const notices: string[] = [];
    runtime.onMonitorNotification((notice) => notices.push(notice.type));

    const created = await runtime.createSession({ agent: 'monitor-host-exit' });
    if ('error' in created) throw new Error('unexpected create failure');
    await runtime.handleProcessExit(created.terminalSessionId, {
      exitCode: 0,
      signal: null,
      reason: 'unknown',
      requestedTermination: 'application',
    });

    expect(runtime.runtimeRunInfo(created.runtimeRunId)).toMatchObject({
      status: 'terminal',
      terminalOutcome: { kind: 'cancelled' },
    });
    expect(runtime.monitorState(created.runtimeRunId)).toBeUndefined();
    expect(notices).toContain('session.ended');
    expect(notices).not.toContain('blocked.entered');
    await runtime.dispose();
  });

  it('closes an adopted process disappearance without inventing a failure', async () => {
    const root = await makeRepo();
    const recordRoot = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-unclassified-exit-records-'));
    const recorder = createActionRecorder({ path: join(recordRoot, 'own-actions.jsonl') });
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      recorder,
      providers: [fakeProvider('monitor-unclassified-exit', new Map())],
    });
    const notices: string[] = [];
    runtime.onMonitorNotification((notice) => notices.push(notice.type));

    const created = await runtime.createSession({ agent: 'monitor-unclassified-exit' });
    if ('error' in created) throw new Error('unexpected create failure');
    await runtime.handleProcessExit(created.terminalSessionId, {
      exitCode: null,
      signal: null,
      reason: 'process-exited',
    });

    expect(runtime.runtimeRunInfo(created.runtimeRunId)).toMatchObject({
      status: 'terminal',
      terminalOutcome: { kind: 'closed', reason: 'unclassified-process-exit' },
    });
    expect(runtime.monitorState(created.runtimeRunId)).toBeUndefined();
    expect(notices).toContain('session.ended');
    expect(notices).not.toContain('blocked.entered');
    expect(await recorder.read()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'process.exited', reason: 'unknown' }),
        expect.objectContaining({ type: 'workspace.finalized', trigger: 'unclassified-exit' }),
      ]),
    );
    await runtime.dispose();
  });

  it('uses concrete exit data when a terminal host supplies no semantic reason', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-monitor-derived-crash-'));
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [fakeProvider('monitor-derived-crash', new Map())],
    });

    const created = await runtime.createSession({ agent: 'monitor-derived-crash' });
    if ('error' in created) throw new Error('unexpected create failure');
    await runtime.handleProcessExit(created.terminalSessionId, {
      exitCode: 1,
      signal: null,
      reason: 'process-exited',
    });

    expect(runtime.runtimeRunInfo(created.runtimeRunId)).toMatchObject({
      status: 'terminal',
      terminalOutcome: { kind: 'failed', code: 'crash' },
    });
    expect(runtime.monitorState(created.runtimeRunId)).toMatchObject({
      alive: false,
      status: 'blocked',
      blockers: [{ kind: 'failure', failure: { code: 'crash' } }],
    });
    await runtime.dispose();
  });

  it('reads a started provider idle before its readiness evidence arrives, with no turn to be working on', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-monitor-starting-'));
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [fakeProvider('monitor-starting', handles)],
    });

    const created = await runtime.createSession({ agent: 'monitor-starting' });
    if ('error' in created) throw new Error('unexpected create failure');
    // The detailed lifecycle still waits on the provider; the headline does not.
    expect(runtime.sessionState(created.terminalSessionId)?.lifecycle).toBe('preparing');
    expect(runtime.monitorState(created.runtimeRunId)).toMatchObject({ status: 'idle', alive: true });
    expect(runtime.monitorState(created.runtimeRunId)?.activity).toBeUndefined();

    handles
      .get(created.terminalSessionId)!
      .emit(
        testEnvelope(
          { type: 'session:ready' },
          { eventId: 'provider-ready', sequence: 1, sessionId: created.sessionId },
        ),
      );
    await vi.waitFor(() => expect(runtime.sessionState(created.terminalSessionId)?.lifecycle).toBe('ready'));
    expect(runtime.monitorState(created.runtimeRunId)?.status).toBe('idle');
    await runtime.dispose();
  });

  it('reads a prepared run as starting until the host adopts its process, then idle', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-monitor-prepared-'));
    const hooks = { prepareCount: 0, adoptCount: 0, disposeCount: 0 };
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [preparableProvider('monitor-prepared', hooks)],
    });

    const prepared = await runtime.prepareSession({ agent: 'monitor-prepared' });
    if ('error' in prepared) throw new Error('unexpected prepare failure');
    expect(runtime.monitorState(prepared.runtimeRunId)).toMatchObject({
      status: 'working',
      activity: { kind: 'starting' },
      alive: true,
    });
    expect(runtime.monitorState(prepared.runtimeRunId)?.session.startedAt).toBeUndefined();

    const adopted = await runtime.adoptPrepared(prepared.preparationId, {
      runtimeRunId: prepared.runtimeRunId,
      terminalSessionId: 'prepared-pane',
      processId: 4242,
    });
    if ('error' in adopted) throw new Error('unexpected adopt failure');
    expect(runtime.monitorState(prepared.runtimeRunId)).toMatchObject({ status: 'idle', alive: true });
    expect(runtime.monitorState(prepared.runtimeRunId)?.activity).toBeUndefined();
    expect(runtime.monitorState(prepared.runtimeRunId)?.session.startedAt).toBeDefined();
    await runtime.dispose();
  });

  it('retains an unexpected-death failure monitor until idempotent acknowledgment', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-monitor-crash-'));
    const timeline: string[] = [];
    const provider: AgentProvider = {
      descriptor: { id: 'monitor-crash', label: 'Monitor Crash' },
      async createSession() {
        return {
          sessionId: 'monitor-crash-native',
          runtimeSessionId: 'monitor-crash-terminal',
          observationLevel: () => 'terminal-only',
          events: { onCandidate: () => () => undefined },
          services: {
            prompt: {
              async submit() {
                return { status: 'confirmed' };
              },
            },
          },
          async dispose() {
            timeline.push('resource:disposed');
          },
        };
      },
    };
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [provider],
    });
    runtime.onMonitorState((state) => {
      if (!state.alive) timeline.push(`state:${state.status}`);
    });
    runtime.onMonitorNotification((notice) => timeline.push(`notice:${notice.type}`));
    runtime.onMonitorRemoved(() => timeline.push('monitor:removed'));

    const created = await runtime.createSession({ agent: 'monitor-crash' });
    if ('error' in created) throw new Error('unexpected create failure');
    await runtime.handleProcessExit(created.terminalSessionId, { exitCode: 1, signal: null, reason: 'crash' });

    expect(timeline).toEqual(['state:blocked', 'notice:blocked.entered', 'notice:session.ended', 'resource:disposed']);
    expect(runtime.sessionInfo(created.terminalSessionId)).toBeUndefined();
    expect(runtime.monitorState(created.runtimeRunId)).toMatchObject({
      alive: false,
      status: 'blocked',
      blockers: [{ id: 'run:runtime', kind: 'failure', failure: { code: 'crash' } }],
    });
    await expect(runtime.acknowledgeFailureBlocker(created.runtimeRunId, 'not-a-failure')).resolves.toBe(false);
    await expect(runtime.acknowledgeFailureBlocker(created.runtimeRunId, 'run:runtime')).resolves.toBe(true);
    expect(timeline.slice(-2)).toEqual(['state:idle', 'monitor:removed']);
    await expect(runtime.acknowledgeFailureBlocker(created.runtimeRunId, 'run:runtime')).resolves.toBe(true);
    expect(timeline.filter((item) => item === 'monitor:removed')).toHaveLength(1);
    await runtime.dispose();
  });

  it('bounds retained failure monitors and preserves terminal run summaries after eviction', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-monitor-retention-'));
    let sequence = 0;
    const provider: AgentProvider = {
      descriptor: { id: 'monitor-retention', label: 'Monitor Retention' },
      async createSession() {
        const id = ++sequence;
        return {
          sessionId: `monitor-retention-native-${id}`,
          runtimeSessionId: `monitor-retention-terminal-${id}`,
          observationLevel: () => 'terminal-only',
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
      },
    };
    const removed: string[] = [];
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [provider],
      terminalFailureCapacity: 1,
    });
    runtime.onMonitorRemoved((runtimeRunId) => removed.push(runtimeRunId));

    const first = await runtime.createSession({ agent: 'monitor-retention' });
    const second = await runtime.createSession({ agent: 'monitor-retention' });
    if ('error' in first || 'error' in second) throw new Error('unexpected create failure');
    await runtime.handleProcessExit(first.terminalSessionId, { exitCode: 1, signal: null, reason: 'crash' });
    await runtime.handleProcessExit(second.terminalSessionId, { exitCode: 1, signal: null, reason: 'crash' });

    expect(runtime.monitorState(first.runtimeRunId)).toBeUndefined();
    expect(runtime.runtimeRunInfo(first.runtimeRunId)).toMatchObject({
      status: 'terminal',
      terminalOutcome: { kind: 'failed', code: 'crash' },
    });
    expect(runtime.monitorState(second.runtimeRunId)).toMatchObject({ status: 'blocked', alive: false });
    expect(removed).toEqual([first.runtimeRunId]);
    await runtime.dispose();
  });

  it("lists every run's current monitor state and seals a removal with the run's epoch", async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-monitor-list-'));
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [fakeProvider('monitor-list', new Map())],
    });
    const removed: Array<[string, number]> = [];
    runtime.onMonitorRemoved((runtimeRunId, removal) => removed.push([runtimeRunId, removal.runtimeEpoch]));

    expect(runtime.monitorStates()).toEqual([]);
    const first = await runtime.createSession({ agent: 'monitor-list' });
    const second = await runtime.createSession({ agent: 'monitor-list' });
    if ('error' in first || 'error' in second) throw new Error('unexpected create failure');

    // The listing is the same reading monitorState(id) gives, for every run at once.
    const listed = runtime.monitorStates();
    expect(listed.map((state) => state.runtimeRunId).sort()).toEqual([first.runtimeRunId, second.runtimeRunId].sort());
    for (const state of listed) expect(runtime.monitorState(state.runtimeRunId)).toBe(state);

    // A completed run leaves the listing, and its removal names the epoch it seals.
    await runtime.handleProcessExit(first.terminalSessionId, { exitCode: 0, signal: null, reason: 'completed' });
    expect(removed).toEqual([[first.runtimeRunId, first.runtimeEpoch]]);
    expect(runtime.monitorStates().map((state) => state.runtimeRunId)).toEqual([second.runtimeRunId]);

    // A retained failure is still a run the listing knows: dead, blocked, not removed.
    await runtime.handleProcessExit(second.terminalSessionId, { exitCode: 1, signal: null, reason: 'crash' });
    expect(runtime.monitorStates()).toMatchObject([
      { runtimeRunId: second.runtimeRunId, alive: false, status: 'blocked' },
    ]);
    expect(removed).toHaveLength(1);
    await runtime.dispose();
  });

  it('makes the three-state monitor an invariant of every live Agent', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-monitor-invariant-'));
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [fakeProvider('monitor-invariant', new Map())],
    });
    const created = await runtime.createSession({ agent: 'monitor-invariant' });
    if ('error' in created) throw new Error('unexpected create failure');
    const agent = runtime.agent(created.runtimeRunId);
    expect(agent).toBeDefined();
    expect(agent?.monitor).toBe(runtime.monitorState(created.runtimeRunId));
    expect(agent?.status).toBe(agent?.monitor.status);
    expect(agent?.alive).toBe(true);
    expect(agent?.lifecycle).toBe(agent?.state.lifecycle);
    const handle = agent!.observeMonitor();
    await expect(handle.ready).resolves.toBe(agent?.monitor);
    await handle.close();
    await runtime.dispose();
  });

  it('creates and retains the monitor before provider lookup can fail', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-monitor-start-failure-'));
    const states: Array<{ status: string; alive: boolean }> = [];
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [],
    });
    runtime.onMonitorState((state) => states.push({ status: state.status, alive: state.alive }));

    const result = await runtime.createSession({ agent: 'missing-provider' });
    if (!('error' in result)) throw new Error('expected create failure');
    expect(states[0]).toEqual({ status: 'working', alive: true });
    expect(states.at(-1)).toEqual({ status: 'blocked', alive: false });
    expect(runtime.monitorState(result.runtimeRunId)).toMatchObject({
      status: 'blocked',
      alive: false,
      blockers: [{ id: 'run:runtime', failure: { code: 'AGENT_NOT_FOUND' } }],
    });
    await expect(runtime.acknowledgeFailureBlocker(result.runtimeRunId, 'run:runtime')).resolves.toBe(true);
    expect(runtime.monitorState(result.runtimeRunId)).toBeUndefined();
    await runtime.dispose();
  });

  it('binds a spawn to a registered profile and hands the adapter the resolved account', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-profile-spawn-'));
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const base = fakeProvider('example', handles);
    const seenProfiles: Array<AgentProfile | undefined> = [];
    const provider: AgentProvider = {
      ...base,
      descriptor: { id: 'example', label: 'Example' },
      createSession(providerOptions) {
        seenProfiles.push(providerOptions.profile);
        return base.createSession(providerOptions);
      },
      profiles: exampleProfileService(),
    };
    const store = memoryProfileStore();
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [provider],
      profiles: { store, rootsDirectory: join(root, 'profiles') },
    });

    expect(runtime.profileProviders()).toEqual([
      {
        id: 'example',
        label: 'Example',
        support: {
          supported: true,
          identity: 'native-status',
          sharedSurfaces: [],
          nativeDefaultRoot: '/home/user/.example',
          // the runtime's own fact: this service composes no native sign-out
          signOut: false,
        },
      },
    ]);

    const changed: string[][] = [];
    runtime.onProfilesChanged((profiles) => changed.push(profiles.map((profile) => profile.id)));
    const created = await runtime.createProfile({ providerId: 'example', label: 'Work' });
    if ('status' in created) throw new Error(created.message);
    expect(changed.at(-1)).toEqual(['example:native-default', created.id]);
    await expect(runtime.profiles('example')).resolves.toHaveLength(2);
    await expect(runtime.profile(created.id)).resolves.toMatchObject({ label: 'Work' });

    const spawned = await runtime.spawn({ agent: 'example', profile: created.id });
    if ('error' in spawned) throw new Error(spawned.error.message);
    expect(seenProfiles).toEqual([created]);
    expect(spawned.info.profileId).toBe(created.id);
    expect(runtime.sessionInfo(spawned.info.terminalSessionId)?.profileId).toBe(created.id);

    await expect(runtime.profileBindingEnvironment([created.id])).resolves.toEqual({
      EXAMPLE_HOME: created.dataRoot,
    });
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  });

  it('hands out copies of profile providers, so a host cannot widen the sign-in routes a login may take', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-profile-routes-'));
    const base = exampleProfileService();
    const logins: Array<{ cwd: string; route?: string }> = [];
    const provider: AgentProvider = {
      ...preparableProvider('example', { prepareCount: 0, adoptCount: 0, disposeCount: 0 }),
      descriptor: { id: 'example', label: 'Example' },
      profiles: {
        ...base,
        provider: {
          ...base.provider,
          support: {
            ...base.provider.support,
            service: { id: 'example', label: 'Example' },
            signInRoutes: [{ id: 'portal', label: 'Example Portal', service: { id: 'example', label: 'Example' } }],
          },
        },
        loginInvocation(profile, options) {
          logins.push(options);
          return base.loginInvocation(profile, options);
        },
      },
    };
    const spawned: string[] = [];
    const runtime = createAgentRuntime({
      host: {
        async spawnTerminal(spec) {
          spawned.push(spec.command);
          return { runtimeSessionId: `login-${spawned.length}` };
        },
        async automateTerminal() {
          return { accepted: true };
        },
      },
      defaultCwd: root,
      providers: [provider],
      profiles: { store: memoryProfileStore(), rootsDirectory: join(root, 'profiles') },
    });

    const listed = runtime.profileProviders()[0]!;
    listed.support.signInRoutes!.push({ id: 'injected', label: 'Injected' });
    listed.support.signInRoutes![0]!.service!.label = 'Changed';
    listed.support.service!.label = 'Changed';
    expect(runtime.profileProviders()[0]?.support).toMatchObject({
      service: { id: 'example', label: 'Example' },
      signInRoutes: [{ id: 'portal', label: 'Example Portal', service: { id: 'example', label: 'Example' } }],
    });

    await expect(
      runtime.startProfileLogin({ profileId: 'example:native-default', route: 'injected' }),
    ).resolves.toMatchObject({ status: 'invalid', provider: 'example' });
    await expect(
      runtime.startProfileLogin({ profileId: 'example:native-default', route: 'portal', cwd: root }),
    ).resolves.toMatchObject({ runtimeSessionId: 'login-1', profile: { id: 'example:native-default' } });
    expect(logins).toEqual([{ cwd: root, route: 'portal' }]);
    expect(spawned).toEqual(['example']);
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  });

  it('answers the observation root from the adapter and says nothing about profiles it cannot resolve', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-profile-observation-'));
    const provider: AgentProvider = {
      ...preparableProvider('example', { prepareCount: 0, adoptCount: 0, disposeCount: 0 }),
      descriptor: { id: 'example', label: 'Example' },
      profiles: exampleProfileService(),
    };
    // A managed row whose provider composes no profile service at all: the
    // runtime has no rule to apply, so it answers undefined rather than guess.
    const foreign: AgentProfile = {
      id: 'foreign',
      provider: 'other',
      label: 'Foreign',
      kind: 'managed',
      dataRoot: '/roots/other/foreign',
      createdAt: '2026-09-11T00:00:00.000Z',
    };
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [provider],
      profiles: {
        store: {
          load: async () => parseProfileRegistrySnapshot({ version: 1, profiles: [foreign] }),
          save: async () => undefined,
        },
        rootsDirectory: join(root, 'profiles'),
      },
    });

    const created = await runtime.createProfile({ providerId: 'example', label: 'Work' });
    if ('status' in created) throw new Error(created.message);
    await expect(runtime.profileObservationRoot(created.id)).resolves.toBe(created.dataRoot);
    await expect(runtime.profileObservationRoot('example:native-default')).resolves.toBe('/home/user/.example');
    await expect(runtime.profileObservationRoot('foreign')).resolves.toBeUndefined();
    await expect(runtime.profileObservationRoot('ghost')).resolves.toBeUndefined();
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  });

  it('fails a spawn with a clear error when the profile is unknown or belongs to another provider', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-profile-unknown-'));
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const provider: AgentProvider = {
      ...preparableProvider('example', { prepareCount: 0, adoptCount: 0, disposeCount: 0 }),
      descriptor: { id: 'example', label: 'Example' },
      profiles: exampleProfileService(),
    };
    const third: AgentProvider = {
      ...fakeProvider('third', handles),
      descriptor: { id: 'third', label: 'Third' },
      profiles: exampleProfileService('third', 'Third'),
    };
    const withoutProfiles: AgentProvider = {
      ...fakeProvider('other', handles),
      descriptor: { id: 'other', label: 'Other' },
    };
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [provider, third, withoutProfiles],
      profiles: { store: memoryProfileStore(), rootsDirectory: join(root, 'profiles') },
    });

    await expect(runtime.createSession({ agent: 'example', profile: 'nope' })).resolves.toMatchObject({
      error: { code: 'AGENT_PROFILE_NOT_FOUND', message: 'unknown account profile: nope' },
    });
    await expect(runtime.createSession({ agent: 'other', profile: 'example:native-default' })).resolves.toMatchObject({
      error: {
        code: 'AGENT_PROFILE_NOT_FOUND',
        message: 'agent provider does not expose account profiles: other',
      },
    });
    await expect(runtime.prepareSession({ agent: 'example', profile: 'third:native-default' })).resolves.toMatchObject({
      error: {
        code: 'AGENT_PROFILE_NOT_FOUND',
        message: 'account profile third:native-default belongs to third, not example',
      },
    });
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  });

  it('attributes a native invocation to a profile from its launch environment alone', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-profile-attribution-'));
    const hooks = { prepareCount: 0, adoptCount: 0, disposeCount: 0 };
    const normalizeInvocation = vi.fn(() => ({ status: 'accepted' as const }));
    const provider: AgentProvider = {
      ...preparableProvider('example', hooks),
      descriptor: { id: 'example', label: 'Example' },
      profiles: exampleProfileService(),
      launch: {
        provider: {
          id: 'example',
          label: 'Example',
          resume: true,
          nativeInvocation: {
            commands: [{ name: 'example', executable: '/opt/example' }],
            environmentVariables: ['EXAMPLE_HOME'],
          },
        },
        normalizeInvocation,
      },
    };
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [provider],
      profiles: { store: memoryProfileStore(), rootsDirectory: join(root, 'profiles') },
    });
    const created = await runtime.createProfile({ providerId: 'example', label: 'Work' });
    if ('status' in created) throw new Error(created.message);

    const attribute = async (environment: Record<string, string>): Promise<string | undefined> => {
      const prepared = await runtime.prepareInvocation({
        providerId: 'example',
        cwd: root,
        argv: [],
        environment,
        implementation: { kind: 'native' },
      });
      if ('error' in prepared) throw new Error(prepared.error.message);
      const adopted = await runtime.adoptPrepared(prepared.preparationId, {
        terminalSessionId: `terminal-${prepared.preparationId}`,
      });
      if ('error' in adopted) throw new Error(adopted.error.message);
      await runtime.handleProcessExit(adopted.terminalSessionId, {
        exitCode: 0,
        signal: null,
        reason: 'process-exit',
      });
      return adopted.profileId;
    };

    await expect(attribute({ EXAMPLE_HOME: created.dataRoot })).resolves.toBe(created.id);
    // No binding variable at all is the vendor's own root.
    await expect(attribute({})).resolves.toBe('example:native-default');
    // A root Puppeteer did not allocate is left unattributed rather than mislabelled.
    await expect(attribute({ EXAMPLE_HOME: '/somewhere/else' })).resolves.toBeUndefined();
    // Attribution never normalizes the invocation again. (Corrected 2026-11-10: this said attribution "never rewrites
    // what the adapter was handed"; an active account is now handed to the adapter as the run's profile, the next row.)
    expect(normalizeInvocation).toHaveBeenCalledTimes(3);
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  });

  it('prepares a typed invocation under the active account its launch environment names', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-typed-account-'));
    const hooks: {
      prepareCount: number;
      adoptCount: number;
      disposeCount: number;
      preparedProfile?: string | undefined;
    } = { prepareCount: 0, adoptCount: 0, disposeCount: 0 };
    const provider: AgentProvider = {
      ...preparableProvider('example', hooks),
      descriptor: { id: 'example', label: 'Example' },
      profiles: exampleProfileService(),
      launch: {
        provider: {
          id: 'example',
          label: 'Example',
          resume: true,
          nativeInvocation: {
            commands: [{ name: 'example', executable: '/opt/example' }],
            environmentVariables: ['EXAMPLE_HOME'],
          },
        },
        normalizeInvocation: () => ({ status: 'accepted' as const }),
      },
    };
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [provider],
      profiles: { store: memoryProfileStore(), rootsDirectory: join(root, 'profiles') },
    });
    const created = await runtime.createProfile({ providerId: 'example', label: 'Work' });
    if ('status' in created) throw new Error(created.message);
    // A label puts the account in a managed set of that name, so the set id the run carries is a real one.
    expect(created.set).toEqual(expect.any(String));

    const launch = async (
      environment: Record<string, string>,
    ): Promise<{ handed: string | undefined; labelled: string | undefined; set: string | undefined }> => {
      const prepared = await runtime.prepareInvocation({
        providerId: 'example',
        cwd: root,
        argv: [],
        environment,
        implementation: { kind: 'native' },
      });
      if ('error' in prepared) throw new Error(prepared.error.message);
      const handed = hooks.preparedProfile;
      const adopted = await runtime.adoptPrepared(prepared.preparationId, {
        terminalSessionId: `terminal-${prepared.preparationId}`,
      });
      if ('error' in adopted) throw new Error(adopted.error.message);
      await runtime.handleProcessExit(adopted.terminalSessionId, {
        exitCode: 0,
        signal: null,
        reason: 'process-exit',
      });
      return { handed, labelled: adopted.profileId, set: adopted.profileSetId };
    };

    // An active account's own root: the run is prepared under that account, as a spawn that named it would be,
    // and carries the account's set.
    await expect(launch({ EXAMPLE_HOME: created.dataRoot })).resolves.toEqual({
      handed: created.id,
      labelled: created.id,
      set: created.set,
    });
    // The vendor's own root, and a root Puppeteer did not allocate, are handed no account.
    await expect(launch({})).resolves.toEqual({
      handed: undefined,
      labelled: 'example:native-default',
      set: 'native',
    });
    await expect(launch({ EXAMPLE_HOME: '/somewhere/else' })).resolves.toEqual({
      handed: undefined,
      labelled: undefined,
      set: undefined,
    });
    // A signed-out account is never prepared under; its root is still labelled as the account it was, in its set.
    await runtime.retireProfile(created.id);
    await expect(launch({ EXAMPLE_HOME: created.dataRoot })).resolves.toEqual({
      handed: undefined,
      labelled: created.id,
      set: created.set,
    });
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  });

  it("keeps one creation request one run when a typed invocation's account signs out between tries", async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-typed-fingerprint-'));
    const registryDirectory = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-typed-fingerprint-registry-'));
    const hooks = { prepareCount: 0, adoptCount: 0, disposeCount: 0 };
    const provider: AgentProvider = {
      ...preparableProvider('example', hooks),
      descriptor: { id: 'example', label: 'Example' },
      profiles: exampleProfileService(),
      launch: {
        provider: {
          id: 'example',
          label: 'Example',
          resume: true,
          nativeInvocation: {
            commands: [{ name: 'example', executable: '/opt/example' }],
            environmentVariables: ['EXAMPLE_HOME'],
          },
        },
        normalizeInvocation: () => ({ status: 'accepted' as const }),
      },
    };
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [provider],
      profiles: { store: memoryProfileStore(), rootsDirectory: join(root, 'profiles') },
      creationRegistry: createFileCreationRequestRegistry({ directory: registryDirectory }),
    });
    const created = await runtime.createProfile({ providerId: 'example', label: 'Work' });
    if ('status' in created) throw new Error(created.message);
    const invocation = {
      providerId: 'example',
      cwd: root,
      argv: [],
      environment: { EXAMPLE_HOME: created.dataRoot },
      implementation: { kind: 'native' as const },
      creationRequestId: 'typed-under-account',
    };

    const first = await runtime.prepareInvocation(invocation);
    if ('error' in first) throw new Error(first.error.message);
    // The account the run is prepared under is not part of what the caller asked for, so a retry after it signed
    // out is the same request: the same run, never CREATION_REQUEST_CONFLICT.
    await runtime.retireProfile(created.id);
    const second = await runtime.prepareInvocation(invocation);
    if ('error' in second) throw new Error(`${second.error.code}: ${second.error.message}`);
    expect(second.runtimeRunId).toBe(first.runtimeRunId);
    expect(hooks.prepareCount).toBe(1);
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
    await rm(registryDirectory, { recursive: true, force: true });
  });

  it('reads account usage per profile, stamps the snapshot, and coalesces per account', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-profile-usage-'));
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const fetched: Array<string | undefined> = [];
    const gates: Array<() => void> = [];
    const provider: AgentProvider = {
      ...fakeProvider('example', handles),
      descriptor: { id: 'example', label: 'Example' },
      profiles: exampleProfileService(),
      accountUsage: {
        provider: { id: 'example', label: 'Example', refresh: { pollIntervalMs: 60_000 } },
        async fetch(usageOptions) {
          fetched.push(usageOptions?.profile?.id);
          await new Promise<void>((resolve) => gates.push(resolve));
          return {
            status: 'available',
            snapshot: {
              provider: 'example',
              fetchedAt: '2026-09-06T12:00:00.000Z',
              scope: 'subscription',
              source: { kind: 'native-protocol', stability: 'documented' },
              metrics: [],
            },
          };
        },
      },
    };
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [provider],
      profiles: { store: memoryProfileStore(), rootsDirectory: join(root, 'profiles') },
    });
    const created = await runtime.createProfile({ providerId: 'example', label: 'Work' });
    if ('status' in created) throw new Error(created.message);

    const managed = runtime.accountUsage('example', created.id);
    const managedAgain = runtime.accountUsage('example', created.id);
    const nativeDefault = runtime.accountUsage('example', 'example:native-default');
    await vi.waitFor(() => expect(gates).toHaveLength(2));
    for (const release of gates) release();

    // One account has one quota, so the two managed reads share one fetch.
    expect(fetched).toEqual([created.id, undefined]);
    await expect(managed).resolves.toMatchObject({ snapshot: { profileId: created.id } });
    await expect(managedAgain).resolves.toMatchObject({ snapshot: { profileId: created.id } });
    await expect(nativeDefault).resolves.toMatchObject({ snapshot: { profileId: 'example:native-default' } });

    await expect(runtime.accountUsage('example', 'ghost')).resolves.toEqual({
      status: 'unsupported',
      provider: 'example',
      message: 'unknown account profile: ghost',
      retryable: false,
    });
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  });

  it('exposes distribution providers, inventory, releases, and update receipts', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-distribution-'));
    const binDirectory = join(root, 'bin');
    await mkdir(binDirectory, { recursive: true });
    await writeFile(join(binDirectory, 'example'), '#!/bin/sh\n');
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const distributionProvider = {
      id: 'example',
      label: 'Example',
      commands: ['example'],
      npmPackages: [],
      brewNames: [],
      detectors: [
        {
          kind: 'text' as const,
          id: 'vendor-stable',
          channel: 'stable' as const,
          url: 'https://downloads.example.com/stable',
          versionPattern: '^(\\d+\\.\\d+\\.\\d+)',
        },
      ],
      nativeUpdateCheck: false,
    };
    let version = '1.2.3';
    const provider: AgentProvider = {
      ...fakeProvider('example', handles),
      descriptor: { id: 'example', label: 'Example' },
      distribution: {
        provider: distributionProvider,
        async inspect(candidate) {
          return {
            provider: 'example',
            executable: candidate.executable,
            realPath: candidate.realPath,
            version,
            method: 'standalone-binary',
            autoUpdate: 'unknown',
            detectedAt: '2026-09-06T12:00:00.000Z',
            warnings: [],
          };
        },
        recipeFor: () => ({ kind: 'manual', instructions: 'reinstall from the vendor site' }),
      },
    };
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [provider],
      distribution: {
        searchPath: binDirectory,
        transcriptsDirectory: join(root, 'updates'),
        fetch: (async () => new Response('1.3.0\n', { status: 200 })) as unknown as typeof fetch,
      },
    });

    expect(runtime.distributionProviders()).toEqual([distributionProvider]);
    const installations = await runtime.inspectInstallations();
    expect(installations).toMatchObject([
      { provider: 'example', executable: join(binDirectory, 'example'), origin: 'path', active: true },
    ]);

    await expect(runtime.checkReleases({ providerId: 'example' })).resolves.toMatchObject({
      releases: [],
      behind: [],
    });
    await expect(runtime.checkReleases({ providerId: 'example', network: true })).resolves.toMatchObject({
      behind: [{ channel: 'stable', version: '1.3.0' }],
    });
    await expect(runtime.checkReleases({ providerId: 'missing' })).resolves.toMatchObject({
      failures: [{ status: 'unsupported', provider: 'missing' }],
    });

    // The plan names what the button would run, from the same recipe, without running it.
    await expect(runtime.planUpdate({ providerId: 'example' })).resolves.toEqual({
      provider: 'example',
      executable: join(binDirectory, 'example'),
      recipe: { kind: 'manual', instructions: 'reinstall from the vendor site' },
    });
    await expect(runtime.planUpdate({ providerId: 'example', executable: '/nowhere/example' })).resolves.toMatchObject({
      status: 'unavailable',
      provider: 'example',
    });
    await expect(runtime.planUpdate({ providerId: 'missing' })).resolves.toMatchObject({
      status: 'unsupported',
      provider: 'missing',
    });

    version = '1.3.0';
    // A manual recipe is reported rather than reinvented as a download.
    await expect(runtime.updateInstallation({ providerId: 'example' })).resolves.toMatchObject({
      status: 'unsupported',
      message: 'reinstall from the vendor site',
    });
    await expect(runtime.updateInstallation({ providerId: 'missing' })).resolves.toMatchObject({
      status: 'unsupported',
    });
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  });

  // The runtime reads the host's own platform, and a Windows host refuses an install script before anything runs
  // (install.test.ts holds that row), so the runtime's install rows run on macOS and Linux.
  itPosix('plans and runs a first install through the host runner, then finds the agent where it looks', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-install-'));
    const binDirectory = join(root, 'bin');
    await mkdir(binDirectory, { recursive: true });
    await writeFile(join(binDirectory, 'curl'), '#!/bin/sh\n', { mode: 0o755 });
    await writeFile(join(binDirectory, 'bash'), '#!/bin/sh\n', { mode: 0o755 });
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const distributionProvider = {
      id: 'example',
      label: 'Example',
      commands: ['example'],
      npmPackages: [],
      brewNames: [],
      detectors: [],
      nativeUpdateCheck: false,
    };
    const recipe = { kind: 'installer-script' as const, url: 'https://example.com/install.sh' };
    const provider: AgentProvider = {
      ...fakeProvider('example', handles),
      descriptor: { id: 'example', label: 'Example' },
      distribution: {
        provider: distributionProvider,
        async inspect(candidate) {
          return {
            provider: 'example',
            executable: candidate.executable,
            realPath: candidate.realPath,
            version: '1.2.3',
            method: 'native-installer',
            autoUpdate: 'unknown',
            detectedAt: '2026-10-29T12:00:00.000Z',
            warnings: [],
          };
        },
        recipeFor: () => ({ kind: 'manual', instructions: 'unused' }),
        installRecipe: () => recipe,
      },
    };
    const bare: AgentProvider = {
      ...fakeProvider('bare', handles),
      descriptor: { id: 'bare', label: 'Bare' },
      distribution: {
        provider: { ...distributionProvider, id: 'bare', label: 'Bare', commands: ['bare'] },
        async inspect() {
          return undefined;
        },
        recipeFor: () => ({ kind: 'manual', instructions: 'unused' }),
      },
    };
    // The vendor's installer, played by the host's runner: it leaves the agent on the search path.
    const run = vi.fn<UpdateCommandRunner>(async (request) => {
      await writeFile(join(binDirectory, 'example'), '#!/bin/sh\n', { mode: 0o755 });
      request.onOutput('installed\n');
      return { exitCode: 0 };
    });
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [provider, bare],
      distribution: { searchPath: binDirectory, transcriptsDirectory: join(root, 'updates'), run },
    });

    await expect(runtime.inspectInstallations({ providerId: 'example' })).resolves.toEqual([]);
    await expect(runtime.planInstall({ providerId: 'example' })).resolves.toEqual({
      provider: 'example',
      recipe,
      argv: installArgv(recipe),
      requires: ['curl', 'bash'],
      missing: [],
    });
    await expect(runtime.planInstall({ providerId: 'bare' })).resolves.toMatchObject({
      status: 'unsupported',
      message: 'Bare declares no install',
    });
    await expect(runtime.planInstall({ providerId: 'missing' })).resolves.toMatchObject({ status: 'unsupported' });

    const output: string[] = [];
    await expect(
      runtime.installAgent({ providerId: 'example', onOutput: (chunk) => output.push(chunk) }),
    ).resolves.toMatchObject({
      status: 'installed',
      after: { executable: join(binDirectory, 'example'), version: '1.2.3' },
      exitCode: 0,
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]![0].env.PATH).toBe(binDirectory);
    expect(output).toEqual(['installed\n']);
    // The inventory was refreshed by the install's own inspection.
    await expect(runtime.inspectInstallations({ providerId: 'example' })).resolves.toMatchObject([
      { executable: join(binDirectory, 'example'), active: true },
    ]);
    // Asked again, nothing runs.
    await expect(runtime.installAgent({ providerId: 'example' })).resolves.toMatchObject({ status: 'present' });
    expect(run).toHaveBeenCalledTimes(1);
    await expect(runtime.installAgent({ providerId: 'bare' })).resolves.toMatchObject({ status: 'unsupported' });
    await expect(runtime.installAgent({ providerId: 'missing' })).resolves.toMatchObject({ status: 'unsupported' });
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  });

  itPosix('finds an install left off a short search path, and refuses a recipe out of schema', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-install-home-'));
    const binDirectory = join(root, 'bin');
    const home = join(root, 'home');
    await mkdir(binDirectory, { recursive: true });
    await writeFile(join(binDirectory, 'curl'), '#!/bin/sh\n', { mode: 0o755 });
    await writeFile(join(binDirectory, 'bash'), '#!/bin/sh\n', { mode: 0o755 });
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const distributionProvider = {
      id: 'example',
      label: 'Example',
      commands: ['example'],
      npmPackages: [],
      brewNames: [],
      installDirectories: ['.example/bin'],
      detectors: [],
      nativeUpdateCheck: false,
    };
    const service = (installRecipe: () => InstallRecipe): DistributionService => ({
      provider: distributionProvider,
      async inspect(candidate) {
        return {
          provider: 'example',
          executable: candidate.executable,
          realPath: candidate.realPath,
          version: '1.2.3',
          method: 'native-installer',
          autoUpdate: 'unknown',
          detectedAt: '2026-10-29T12:00:00.000Z',
          warnings: [],
        };
      },
      recipeFor: () => ({ kind: 'manual', instructions: 'unused' }),
      installRecipe,
    });
    // The vendor's installer leaves the agent in its own directory, which the search path (launchd's, say) lacks.
    const run = vi.fn<UpdateCommandRunner>(async () => {
      await mkdir(join(home, '.example', 'bin'), { recursive: true });
      await writeFile(join(home, '.example', 'bin', 'example'), '#!/bin/sh\n', { mode: 0o755 });
      return { exitCode: 0 };
    });
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [
        {
          ...fakeProvider('example', handles),
          descriptor: { id: 'example', label: 'Example' },
          distribution: service(() => ({ kind: 'installer-script', url: 'https://example.com/install.sh' })),
        },
      ],
      distribution: { searchPath: binDirectory, home, transcriptsDirectory: join(root, 'updates'), run },
    });

    await expect(runtime.installAgent({ providerId: 'example' })).resolves.toMatchObject({
      status: 'installed',
      after: {
        executable: join(home, '.example', 'bin', 'example'),
        warnings: [`${join(home, '.example', 'bin')} is not on the search path`],
      },
    });
    // Found, but never the launch: the runtime launches by command name, which does not reach it.
    await expect(runtime.inspectInstallations({ providerId: 'example' })).resolves.toMatchObject([
      { origin: 'install-directory', active: false },
    ]);
    await runtime.dispose();

    // An adapter's recipe is held to the schema before anything is planned or run.
    const strayRun = vi.fn<UpdateCommandRunner>(async () => ({ exitCode: 0 }));
    const stray = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [
        {
          ...fakeProvider('example', handles),
          descriptor: { id: 'example', label: 'Example' },
          distribution: service(() => ({ kind: 'installer-script', url: 'http://example.com/install.sh' })),
        },
      ],
      distribution: { searchPath: binDirectory, home: join(root, 'empty-home'), run: strayRun },
    });
    await expect(stray.planInstall({ providerId: 'example' })).resolves.toMatchObject({
      status: 'unavailable',
      message: 'adapter produced an invalid install recipe',
    });
    await expect(stray.installAgent({ providerId: 'example' })).resolves.toMatchObject({
      status: 'failed',
      message: 'adapter produced an invalid install recipe',
    });
    expect(strayRun).not.toHaveBeenCalled();
    await stray.dispose();
    await rm(root, { recursive: true, force: true });
  });

  it('resumes into a registered profile and hands the adapter its root again', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-resume-profile-'));
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const base = fakeProvider('example', handles);
    const seenProfiles: Array<AgentProfile | undefined> = [];
    const provider: AgentProvider = {
      ...base,
      descriptor: { id: 'example', label: 'Example' },
      createSession(providerOptions) {
        seenProfiles.push(providerOptions.profile);
        return base.createSession(providerOptions);
      },
      profiles: exampleProfileService(),
    };
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [provider],
      profiles: { store: memoryProfileStore(), rootsDirectory: join(root, 'profiles') },
    });
    const created = await runtime.createProfile({ providerId: 'example', label: 'Work' });
    if ('status' in created) throw new Error(created.message);

    const spawned = await runtime.spawn({ agent: 'example', profile: created.id });
    if ('error' in spawned) throw new Error(spawned.error.message);
    const continuation = spawned.info.continuation;

    const resumed = await runtime.resume({ continuation, profile: created.id });
    if ('error' in resumed) throw new Error(resumed.error.message);
    // The adapter re-binds the root even if the continuation had lost it.
    expect(seenProfiles).toEqual([created, created]);
    expect(resumed.info.profileId).toBe(created.id);
    expect(runtime.sessionInfo(resumed.info.terminalSessionId)?.profileId).toBe(created.id);

    // Without a profile id a resume behaves exactly as it always has.
    const unattributed = await runtime.resume({ continuation });
    if ('error' in unattributed) throw new Error(unattributed.error.message);
    expect(seenProfiles.at(-1)).toBeUndefined();
    expect(unattributed.info.profileId).toBeUndefined();

    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  });

  it('fails a resume whose profile is unknown or belongs to another provider', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-resume-profile-unknown-'));
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const provider: AgentProvider = {
      ...fakeProvider('example', handles),
      descriptor: { id: 'example', label: 'Example' },
      profiles: exampleProfileService(),
    };
    const third: AgentProvider = {
      ...fakeProvider('third', handles),
      descriptor: { id: 'third', label: 'Third' },
      profiles: exampleProfileService('third', 'Third'),
    };
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [provider, third],
      profiles: { store: memoryProfileStore(), rootsDirectory: join(root, 'profiles') },
    });

    const spawned = await runtime.spawn({ agent: 'example' });
    if ('error' in spawned) throw new Error(spawned.error.message);
    const continuation = spawned.info.continuation;

    await expect(runtime.resume({ continuation, profile: 'nope' })).resolves.toMatchObject({
      error: { code: 'AGENT_PROFILE_NOT_FOUND', message: 'unknown account profile: nope' },
    });
    await expect(runtime.resume({ continuation, profile: 'third:native-default' })).resolves.toMatchObject({
      error: {
        code: 'AGENT_PROFILE_NOT_FOUND',
        message: 'account profile third:native-default belongs to third, not example',
      },
    });
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  });

  it('spawns under the default profile set or a named one, and never consults the default on resume', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-profile-sets-'));
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const base = fakeProvider('example', handles);
    const seenProfiles: Array<AgentProfile | undefined> = [];
    const provider: AgentProvider = {
      ...base,
      descriptor: { id: 'example', label: 'Example' },
      createSession(providerOptions) {
        seenProfiles.push(providerOptions.profile);
        return base.createSession(providerOptions);
      },
      profiles: exampleProfileService(),
    };
    const other: AgentProvider = {
      ...fakeProvider('other', handles),
      descriptor: { id: 'other', label: 'Other' },
      profiles: exampleProfileService('other', 'Other'),
    };
    const bare: AgentProvider = { ...fakeProvider('bare', handles), descriptor: { id: 'bare', label: 'Bare' } };
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [provider, other, bare],
      profiles: { store: memoryProfileStore(), rootsDirectory: join(root, 'profiles') },
    });
    const work = await runtime.createProfileSet({ label: 'Work', glyph: 'briefcase' });
    if ('status' in work) throw new Error(work.message);
    const account = await runtime.createProfile({ providerId: 'example', set: work.set.id });
    if ('status' in account) throw new Error(account.message);
    const spawn = async (options: Parameters<typeof runtime.spawn>[0]) => {
      const spawned = await runtime.spawn(options);
      if ('error' in spawned) throw new Error(spawned.error.message);
      return spawned;
    };

    // No default chosen: the provider's own root, as a spawn has always meant.
    const plain = await spawn({ agent: 'example' });
    expect(seenProfiles.at(-1)).toBeUndefined();
    expect(plain.info.profileId).toBeUndefined();
    expect(plain.info.profileSetId).toBeUndefined();

    await runtime.setDefaultProfileSet('work');
    const defaulted = await spawn({ agent: 'example' });
    expect(seenProfiles.at(-1)).toEqual(account);
    expect(defaulted.info).toMatchObject({ profileId: account.id, profileSetId: 'work' });

    // The default holds no account for `other`, which stays on its own root;
    // naming the set is a demand, not a preference.
    expect((await spawn({ agent: 'other' })).info.profileId).toBeUndefined();
    await expect(runtime.spawn({ agent: 'other', profileSet: 'work' })).resolves.toMatchObject({
      error: { code: 'AGENT_PROFILE_NOT_FOUND', message: 'Work has no other account' },
    });
    // A provider without profiles never meets the default, and cannot be named
    // into a set — but the native set is its own root, so that one it is in.
    expect((await spawn({ agent: 'bare' })).info.profileId).toBeUndefined();
    await expect(runtime.spawn({ agent: 'bare', profileSet: 'work' })).resolves.toMatchObject({
      error: { code: 'AGENT_PROFILE_NOT_FOUND' },
    });
    expect((await spawn({ agent: 'bare', profileSet: 'native' })).info.profileSetId).toBe('native');
    // The native set can be named outright, whatever the default, and the run says so.
    const native = await spawn({ agent: 'example', profileSet: 'native' });
    expect(seenProfiles.at(-1)).toBeUndefined();
    expect(native.info).toMatchObject({ profileSetId: 'native' });
    expect(native.info.profileId).toBeUndefined();
    // A resume that arrives through spawn (a host forwarding the wider options)
    // is still a resume: the default is not consulted for it.
    await spawn({ agent: 'example', resume: 'native-session-born-plain' } as Parameters<typeof runtime.spawn>[0]);
    expect(seenProfiles.at(-1)).toBeUndefined();
    await expect(
      runtime.spawn({ agent: 'example', profile: 'example:native-default', profileSet: 'work' }),
    ).resolves.toMatchObject({
      error: {
        code: 'AGENT_PROFILE_NOT_FOUND',
        message: 'account profile example:native-default is not in profile set work',
      },
    });

    // Resume never consults the default: a plain run continues plain.
    const resumed = await runtime.resume({ continuation: plain.info.continuation });
    if ('error' in resumed) throw new Error(resumed.error.message);
    expect(seenProfiles.at(-1)).toBeUndefined();
    expect(resumed.info.profileId).toBeUndefined();

    // A signed-out account starts nothing new, and the default falls back past it.
    await expect(runtime.retireProfile(account.id)).resolves.toMatchObject({ retiredAt: expect.any(String) });
    const signedOut = `account profile ${account.id} is signed out`;
    await expect(runtime.spawn({ agent: 'example', profile: account.id })).resolves.toMatchObject({
      error: { code: 'AGENT_PROFILE_NOT_FOUND', message: signedOut },
    });
    await expect(
      runtime.resume({ continuation: defaulted.info.continuation, profile: account.id }),
    ).resolves.toMatchObject({ error: { code: 'AGENT_PROFILE_NOT_FOUND', message: signedOut } });
    expect((await spawn({ agent: 'example' })).info.profileId).toBeUndefined();

    await expect(runtime.profileSets()).resolves.toMatchObject([
      { set: { id: 'native', kind: 'native' }, isDefault: false },
      { set: { id: 'work', glyph: 'briefcase' }, isDefault: true, profiles: [] },
    ]);
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  });

  it("gives a run the host's launch values for its set, checked, and never in what the host persists", async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-launch-values-'));
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const base = fakeProvider('example', handles);
    const given: Array<Readonly<Record<string, string>> | undefined> = [];
    const captured: unknown[] = [];
    const provider: AgentProvider = {
      ...base,
      descriptor: { id: 'example', label: 'Example' },
      createSession(providerOptions) {
        given.push(providerOptions.environment);
        return base.createSession(providerOptions);
      },
      profiles: exampleProfileService(),
      launch: {
        provider: { id: 'example', label: 'Example', resume: true },
        continuation: {
          capture: (options) => {
            captured.push(options);
            return undefined;
          },
          restore: () => undefined,
        },
      },
    };
    const asked: LaunchEnvironmentRequest[] = [];
    let answer: 'values' | 'throw' = 'values';
    const errors: Error[] = [];
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [provider],
      profiles: { store: memoryProfileStore(), rootsDirectory: join(root, 'profiles') },
      onError: (error) => errors.push(error),
      launchEnvironment: (run) => {
        asked.push(run);
        if (answer === 'throw') throw new Error('the keychain is locked');
        if (run.profileSetId === 'native') return undefined;
        // a key, beside names no launch value may take: the path, a loader, a root, a malformed one
        return {
          LINEAR_API_KEY: 'lin_api_secret',
          PATH: '/tmp/elsewhere',
          NODE_OPTIONS: '--require /tmp/x.js',
          EXAMPLE_HOME: '/tmp/elsewhere',
          'NOT A NAME': 'x',
        };
      },
    });
    const work = await runtime.createProfileSet({ label: 'Work', glyph: 'briefcase' });
    if ('status' in work) throw new Error(work.message);
    const account = await runtime.createProfile({ providerId: 'example', set: work.set.id });
    if ('status' in account) throw new Error(account.message);
    const spawn = async (options: Parameters<typeof runtime.spawn>[0]) => {
      const spawned = await runtime.spawn(options);
      if ('error' in spawned) throw new Error(spawned.error.message);
      return spawned;
    };

    const inWork = await spawn({ agent: 'example', profileSet: 'work' });
    expect(asked.at(-1)).toEqual({ providerId: 'example', profileSetId: 'work', profileId: account.id });
    expect(given.at(-1)).toEqual({ LINEAR_API_KEY: 'lin_api_secret' });
    // the adapter saw the account; the continuation the host persists never saw the values
    expect(captured).toHaveLength(1);
    expect(JSON.stringify(captured)).not.toContain('lin_api_secret');
    expect(captured[0]).not.toHaveProperty('environment');
    expect(JSON.stringify(inWork.info)).not.toContain('lin_api_secret');

    // the provider's own root is the native set's, whose values the host keeps none of here
    await spawn({ agent: 'example' });
    expect(asked.at(-1)).toEqual({ providerId: 'example', profileSetId: 'native' });
    expect(given.at(-1)).toBeUndefined();

    // a resume starts processes again: it is asked again
    const resumed = await runtime.resume({ continuation: inWork.info.continuation, profile: account.id });
    if ('error' in resumed) throw new Error(resumed.error.message);
    expect(given.at(-1)).toEqual({ LINEAR_API_KEY: 'lin_api_secret' });

    // a host that cannot answer lets the run start without them, and says so without the values
    answer = 'throw';
    await spawn({ agent: 'example', profileSet: 'work' });
    expect(given.at(-1)).toBeUndefined();
    expect(errors.map((error) => error.message)).toContain('the keychain is locked');

    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  });

  it('never lets a registry it cannot read stop a plain spawn, and fails a named one typed with its run ended', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-registry-unreadable-'));
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const errors: Error[] = [];
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [
        {
          ...fakeProvider('example', handles),
          descriptor: { id: 'example', label: 'Example' },
          profiles: exampleProfileService(),
        },
      ],
      // a file a newer build wrote, a torn write, a permission: every read fails
      profiles: {
        store: {
          async load() {
            throw new Error('unsupported profile registry version');
          },
          async save() {},
        },
        rootsDirectory: join(root, 'profiles'),
      },
      onError: (error) => errors.push(error),
    });
    const plain = await runtime.spawn({ agent: 'example' });
    if ('error' in plain) throw new Error(plain.error.message);
    expect(plain.info.profileId).toBeUndefined();
    expect(errors.map((error) => error.message)).toContain('unsupported profile registry version');

    const named = await runtime.spawn({ agent: 'example', profile: 'work-account' });
    expect(named).toMatchObject({
      error: { code: 'AGENT_PROFILE_NOT_FOUND', message: 'account profiles could not be read' },
    });
    if (!('error' in named)) throw new Error('expected a failure');
    // the run the failure names is over, not left preparing
    expect(runtime.runtimeRunInfo(named.runtimeRunId)?.status).toBe('terminal');
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  });

  it('refuses to sign an account out while a run of this runtime still uses it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-sign-out-live-'));
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [
        {
          ...fakeProvider('example', handles),
          descriptor: { id: 'example', label: 'Example' },
          profiles: exampleProfileService(),
        },
      ],
      profiles: { store: memoryProfileStore(), rootsDirectory: join(root, 'profiles') },
    });
    const account = await runtime.createProfile({ providerId: 'example', label: 'Work' });
    if ('status' in account) throw new Error(account.message);
    const running = await runtime.spawn({ agent: 'example', profile: account.id });
    if ('error' in running) throw new Error(running.error.message);
    await runtime.retireProfile(account.id);
    await expect(runtime.signOutProfile(account.id)).resolves.toMatchObject({
      status: 'invalid',
      message: `1 session still run under ${account.id}`,
    });
    await runtime.handleProcessExit(running.info.terminalSessionId, { exitCode: 0, signal: null, reason: 'exited' });
    // the fake service keeps its credential in the root and says nothing more
    await expect(runtime.signOutProfile(account.id)).resolves.toEqual({ ran: false, credential: 'unknown' });
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  });

  it('re-attaches a process still running under an account that was signed out since', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-attach-retired-'));
    const registryDirectory = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-attach-retired-registry-'));
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const store = memoryProfileStore();
    const providerFor = () =>
      ({
        ...fakeProvider('example', handles),
        descriptor: { id: 'example', label: 'Example' },
        profiles: exampleProfileService(),
        async createSession() {
          return standaloneSession('native-retired', 'terminal-retired');
        },
        async attachSession(options) {
          return standaloneSession(options.sessionId, options.runtimeSessionId);
        },
      }) satisfies AgentProvider;
    const runtimeFor = () =>
      createAgentRuntime({
        host,
        defaultCwd: root,
        providers: [providerFor()],
        creationRegistry: createFileCreationRequestRegistry({ directory: registryDirectory }),
        profiles: { store, rootsDirectory: join(root, 'profiles') },
      });

    const first = runtimeFor();
    const account = await first.createProfile({ providerId: 'example', label: 'Work' });
    if ('status' in account) throw new Error(account.message);
    const created = await first.createSession({
      agent: 'example',
      creationRequestId: 'retired-run',
      cwd: root,
      profile: account.id,
    });
    if ('error' in created) throw new Error(created.error.message);
    expect(created.profileSetId).toBe('work');
    await first.dispose({ detach: true });

    const second = runtimeFor();
    await second.retireProfile(account.id);
    const attached = await second.attach({
      agent: 'example',
      creationRequestId: 'retired-run',
      runtimeRunId: created.runtimeRunId,
      expectedRuntimeEpoch: created.runtimeEpoch,
      sessionId: created.nativeSession.id,
      terminalSessionId: created.terminalSessionId,
      cwd: root,
      profile: account.id,
    });
    if ('error' in attached) throw new Error(attached.error.message);
    expect(attached).toMatchObject({ profileId: account.id, profileSetId: 'work' });
    await second.dispose();
    await rm(root, { recursive: true, force: true });
    await rm(registryDirectory, { recursive: true, force: true });
  });
});

describe('stable ingress — re-attaching a run to a process that outlived the host (AR-4 / PU-1)', () => {
  it('threads the host ingress to the provider and lets it report what was bound', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-ingress-'));
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const seen: unknown[] = [];
    const provider: AgentProvider = {
      ...fakeProvider('one', handles),
      async createSession(options) {
        seen.push(options.ingress);
        options.ingress?.onBound?.({ port: 4242, token: 'minted' });
        return standaloneSession('native-ingress', 'terminal-ingress');
      },
    };
    const runtime = createAgentRuntime({ host, defaultCwd: root, providers: [provider] });
    const bound: unknown[] = [];
    const spawned = await runtime.spawn({
      agent: 'one',
      ingress: { token: 'pinned', onBound: (value) => bound.push(value) },
    });
    if ('error' in spawned) throw new Error(spawned.error.message);
    expect(seen[0]).toMatchObject({ token: 'pinned' });
    expect(bound).toEqual([{ port: 4242, token: 'minted' }]);
    await runtime.dispose();
  });

  it('threads the host ingress through a prepared native invocation (spawn-through, PU-17)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-invocation-ingress-'));
    const hooks = { prepareCount: 0, adoptCount: 0, disposeCount: 0 };
    const base = preparableProvider('one', hooks);
    const seen: unknown[] = [];
    const provider: AgentProvider = {
      ...base,
      launch: {
        provider: {
          id: 'one',
          label: 'one',
          resume: false,
          nativeInvocation: { commands: [{ name: 'one', executable: '/opt/one' }], environmentVariables: [] },
        },
        normalizeInvocation: () => ({ status: 'accepted' }),
      },
      async prepareSession(options) {
        seen.push(options.ingress);
        options.ingress?.onBound?.({ port: 4343, token: 'minted' });
        return base.prepareSession!(options);
      },
    };
    const runtime = createAgentRuntime({ host, defaultCwd: root, providers: [provider] });
    const bound: unknown[] = [];
    const prepared = await runtime.prepareInvocation({
      providerId: 'one',
      cwd: root,
      argv: [],
      environment: {},
      implementation: { kind: 'native' },
      ingress: { token: 'pinned', onBound: (value) => bound.push(value) },
    });
    if ('error' in prepared) throw new Error(prepared.error.message);
    expect(seen[0]).toMatchObject({ token: 'pinned' });
    expect(bound).toEqual([{ port: 4343, token: 'minted' }]);
    await runtime.cancelPrepared(prepared.preparationId);
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  });

  it('attaches to a running terminal through the provider and restores the run at the next epoch', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-attach-'));
    const registryDirectory = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-attach-registry-'));
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const attachCalls: unknown[] = [];
    const providerFor = () =>
      ({
        ...fakeProvider('one', handles),
        async createSession() {
          return standaloneSession('native-attach', 'terminal-attach');
        },
        async attachSession(options) {
          attachCalls.push(options);
          return standaloneSession(options.sessionId, options.runtimeSessionId);
        },
      }) satisfies AgentProvider;

    // The first host: a spawn with a durable creation request, as a host that
    // means to survive itself must make it.
    const first = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [providerFor()],
      creationRegistry: createFileCreationRequestRegistry({ directory: registryDirectory }),
    });
    const created = await first.createSession({ agent: 'one', creationRequestId: 'attach-run-one', cwd: root });
    if ('error' in created) throw new Error(created.error.message);
    expect(created.runtimeEpoch).toBe(1);
    // The host leaves; the terminal (and the process in it) do not. A detach
    // keeps the durable claim allocated — a plain dispose would close the run.
    await first.dispose({ detach: true });

    // The second host re-attaches from what it persisted.
    const second = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [providerFor()],
      creationRegistry: createFileCreationRequestRegistry({ directory: registryDirectory }),
    });
    const attached = await second.attach({
      agent: 'one',
      creationRequestId: 'attach-run-one',
      runtimeRunId: created.runtimeRunId,
      expectedRuntimeEpoch: created.runtimeEpoch,
      sessionId: created.nativeSession.id,
      terminalSessionId: created.terminalSessionId,
      cwd: root,
      ingress: { port: 4242, token: 'pinned' },
    });
    if ('error' in attached) throw new Error(attached.error.message);
    expect(attached.runtimeRunId).toBe(created.runtimeRunId);
    expect(attached.runtimeEpoch).toBe(2);
    expect(attached.terminalSessionId).toBe('terminal-attach');
    expect(attached.nativeSession.id).toBe('native-attach');
    expect(attached.continuation.nativeSessionId).toBe('native-attach');
    expect(attachCalls[0]).toMatchObject({
      sessionId: 'native-attach',
      runtimeSessionId: 'terminal-attach',
      cwd: root,
      ingress: { port: 4242, token: 'pinned' },
      host,
    });
    // The run is live again: the Agent is reachable by its terminal, and the
    // same epoch cannot be restored twice.
    expect(second.agent('terminal-attach')?.runtimeRunId).toBe(created.runtimeRunId);
    expect(second.runtimeRunInfo(created.runtimeRunId)).toMatchObject({ status: 'active' });
    for (const mismatch of [
      { sessionId: 'another-native-session' },
      { terminalSessionId: 'another-terminal' },
      { creationRequestId: 'another-request' },
      { expectedRuntimeEpoch: 0 },
    ]) {
      const conflict = await second.attach({
        agent: 'one',
        creationRequestId: 'attach-run-one',
        runtimeRunId: created.runtimeRunId,
        expectedRuntimeEpoch: created.runtimeEpoch,
        sessionId: created.nativeSession.id,
        terminalSessionId: created.terminalSessionId,
        cwd: root,
        ...mismatch,
      });
      expect('error' in conflict && conflict.error.code).toBe('RUNTIME_RUN_CONFLICT');
    }
    expect(attachCalls).toHaveLength(1);
    await second.dispose();
  });

  it('hears an attached run on its event rail while attach() is pending: a start the adapter replays, then what follows', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-attach-rail-'));
    const registryDirectory = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-attach-rail-registry-'));
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    let emitAttached: ((envelope: AgentEventEnvelope) => void) | undefined;
    const providerFor = () =>
      ({
        ...fakeProvider('one', handles),
        async createSession() {
          return standaloneSession('native-rail', 'terminal-rail');
        },
        async attachSession(options) {
          const listeners = new Set<(candidate: AdapterEventCandidate) => void>();
          const emit = (envelope: AgentEventEnvelope): void =>
            listeners.forEach((listener) => listener(candidateFromEnvelope(envelope)));
          emitAttached = emit;
          return {
            sessionId: options.sessionId,
            runtimeSessionId: options.runtimeSessionId,
            observationLevel: () => 'structured',
            events: {
              onCandidate(listener) {
                listeners.add(listener);
                // the adapter says what it missed while no host listened as soon as the runtime listens: a move the
                // session made, marked replay, while attach() has not yet returned
                queueMicrotask(() =>
                  emit(
                    testEnvelope(
                      {
                        type: 'session:started',
                        nativeSessionId: 'native-cleared',
                        startSource: 'clear',
                        rebind: true,
                      },
                      { sessionId: options.sessionId, source: 'native-hook', monotonicTime: 2, replay: true },
                    ),
                  ),
                );
                return () => listeners.delete(listener);
              },
            },
            services: {
              prompt: {
                async submit() {
                  return { status: 'confirmed' };
                },
              },
            },
            async dispose() {},
          };
        },
      }) satisfies AgentProvider;

    const first = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [providerFor()],
      creationRegistry: createFileCreationRequestRegistry({ directory: registryDirectory }),
    });
    const created = await first.createSession({ agent: 'one', creationRequestId: 'attach-rail', cwd: root });
    if ('error' in created) throw new Error(created.error.message);
    await first.dispose({ detach: true });

    const second = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [providerFor()],
      creationRegistry: createFileCreationRequestRegistry({ directory: registryDirectory }),
    });
    let attaching = true;
    const heard: Array<{
      terminal: string;
      type: string;
      nativeSessionId?: string;
      replay: boolean;
      attaching: boolean;
    }> = [];
    second.onEvent((terminalSessionId, envelope) => {
      const event = envelope.event as { type: string; nativeSessionId?: string };
      if (event.type !== 'session:started' && event.type !== 'session:forked') return;
      heard.push({
        terminal: terminalSessionId,
        type: event.type,
        ...(event.nativeSessionId === undefined ? {} : { nativeSessionId: event.nativeSessionId }),
        replay: envelope.replay === true,
        attaching,
      });
    });
    const attached = await second.attach({
      agent: 'one',
      creationRequestId: 'attach-rail',
      runtimeRunId: created.runtimeRunId,
      expectedRuntimeEpoch: created.runtimeEpoch,
      sessionId: created.nativeSession.id,
      terminalSessionId: created.terminalSessionId,
      cwd: root,
    });
    attaching = false;
    if ('error' in attached) throw new Error(attached.error.message);
    // after the attach, the live rail goes on: a fork told, and a later move
    emitAttached!(
      testEnvelope(
        { type: 'session:forked', nativeSessionId: 'native-fork', startSource: 'fork' },
        { sessionId: 'native-cleared', source: 'native-hook', monotonicTime: 3 },
      ),
    );
    emitAttached!(
      testEnvelope(
        { type: 'session:started', nativeSessionId: 'native-resumed', startSource: 'resume', rebind: true },
        { sessionId: 'native-cleared', source: 'native-hook', monotonicTime: 4 },
      ),
    );
    expect(heard).toEqual([
      {
        terminal: 'terminal-rail',
        type: 'session:started',
        nativeSessionId: 'native-cleared',
        replay: true,
        attaching: true,
      },
      {
        terminal: 'terminal-rail',
        type: 'session:forked',
        nativeSessionId: 'native-fork',
        replay: false,
        attaching: false,
      },
      {
        terminal: 'terminal-rail',
        type: 'session:started',
        nativeSessionId: 'native-resumed',
        replay: false,
        attaching: false,
      },
    ]);
    await second.dispose();
    await rm(root, { recursive: true, force: true });
    await rm(registryDirectory, { recursive: true, force: true });
  });

  it("says on an attach given the host's cursor whether it replayed after it, on its result alone", async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-attach-replay-'));
    const registryDirectory = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-attach-replay-registry-'));
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const attachCalls: Array<Parameters<NonNullable<AgentProvider['attachSession']>>[0]> = [];
    const names = ['found', 'cleared', 'plain', 'uncursored'];
    // each binding's word on its replay: found the cursor, did not, or gives none
    const answers: Record<string, () => Promise<boolean>> = {
      'native-found': async () => true,
      'native-cleared': async () => false,
    };
    let created = 0;
    const providerFor = () =>
      ({
        ...fakeProvider('one', handles),
        async createSession() {
          const name = names[created++]!;
          return standaloneSession(`native-${name}`, `terminal-${name}`);
        },
        async attachSession(options) {
          attachCalls.push(options);
          const session = standaloneSession(options.sessionId, options.runtimeSessionId);
          const answer = answers[options.sessionId];
          return answer === undefined ? session : Object.assign(session, { replayedAfter: answer });
        },
      }) satisfies AgentProvider;
    const registry = () => createFileCreationRequestRegistry({ directory: registryDirectory });
    const runtimeFor = () =>
      createAgentRuntime({ host, defaultCwd: root, providers: [providerFor()], creationRegistry: registry() });
    const first = runtimeFor();
    const runs: AgentSessionInfo[] = [];
    for (const name of names) {
      const run = await first.createSession({ agent: 'one', creationRequestId: `replay-${name}`, cwd: root });
      if ('error' in run) throw new Error(run.error.message);
      runs.push(run);
    }
    await first.dispose({ detach: true });

    const second = runtimeFor();
    const cursor = { turnId: 'turn-1', turnEnded: true };
    const attach = async (index: number, withCursor: boolean) => {
      const run = runs[index]!;
      const attached = await second.attach({
        agent: 'one',
        creationRequestId: `replay-${names[index]}`,
        runtimeRunId: run.runtimeRunId,
        expectedRuntimeEpoch: run.runtimeEpoch,
        sessionId: run.nativeSession.id,
        terminalSessionId: run.terminalSessionId,
        cwd: root,
        ...(withCursor ? { replayAfter: cursor } : {}),
      });
      if ('error' in attached) throw new Error(attached.error.message);
      return attached;
    };
    expect(await attach(0, true)).toMatchObject({ replayedAfter: true });
    expect(await attach(1, true)).toMatchObject({ replayedAfter: false, replayMissed: 'cursor-not-found' });
    expect(await attach(2, true)).toMatchObject({ replayedAfter: false, replayMissed: 'not-replayable' });
    const uncursored = await attach(3, false);
    expect(uncursored).not.toHaveProperty('replayedAfter');
    expect(uncursored).not.toHaveProperty('replayMissed');
    // the provider is handed the cursor as given, and none when the host gave none
    expect(attachCalls.map((call) => call.replayAfter)).toEqual([cursor, cursor, cursor, undefined]);
    expect(attachCalls[3]).not.toHaveProperty('replayAfter');
    // the run's kept info never carries the attach's word
    expect(second.sessionInfo('terminal-found')).not.toHaveProperty('replayedAfter');
    await second.dispose();
  });

  it('preserves a live worktree and releases its binding after a failed attach, allowing a retry', async () => {
    const repo = await makeRepo();
    const storage = await mkdtemp(join(tmpdir(), 'puppeteer-attach-failure-'));
    const registry = createFileCreationRequestRegistry({ directory: join(storage, 'claims') });
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const disposeBinding = vi.fn(async () => undefined);
    let failBinding = true;
    const provider: AgentProvider = {
      ...fakeProvider('one', handles),
      async attachSession(options) {
        const binding = standaloneSession(options.sessionId, options.runtimeSessionId);
        return failBinding
          ? {
              ...binding,
              events: {
                onCandidate: () => {
                  throw new Error('cannot subscribe');
                },
              },
              dispose: disposeBinding,
            }
          : binding;
      },
    };
    const first = createAgentRuntime({ host, defaultCwd: repo, providers: [provider], creationRegistry: registry });
    const second = createAgentRuntime({ host, defaultCwd: repo, providers: [provider], creationRegistry: registry });
    try {
      const created = await first.createSession({
        agent: 'one',
        creationRequestId: 'attach-failure',
        workspace: { mode: 'worktree', path: repo, workspacesRoot: join(storage, 'worktrees') },
      });
      if ('error' in created) throw new Error(created.error.message);
      await first.dispose({ detach: true });
      const request = {
        agent: 'one',
        creationRequestId: 'attach-failure',
        runtimeRunId: created.runtimeRunId,
        expectedRuntimeEpoch: created.runtimeEpoch,
        sessionId: created.nativeSession.id,
        terminalSessionId: created.terminalSessionId,
        cwd: created.workspace.root,
        workspace: {
          mode: 'worktree' as const,
          path: repo,
          resumeRoot: created.workspace.root,
          resumeBranch: created.workspace.branch,
        },
      };
      const failed = await second.attach(request);
      expect('error' in failed && failed.error.code).toBe('RUNTIME_RESTORE_FAILED');
      expect(existsSync(created.workspace.root)).toBe(true);
      expect(disposeBinding).toHaveBeenCalledWith({ release: true });
      expect(disposeBinding).not.toHaveBeenCalledWith(undefined);
      expect(await registry.lookup(request)).toMatchObject({ state: 'allocated', runtimeEpoch: 2 });
      expect(second.runtimeRunInfo(created.runtimeRunId)).toBeUndefined();
      failBinding = false;
      const retried = await second.attach({ ...request, expectedRuntimeEpoch: 2 });
      expect('error' in retried ? retried.error.code : retried.runtimeEpoch).toBe(3);
    } finally {
      await first.dispose();
      await second.dispose();
      await rm(storage, { recursive: true, force: true });
      await rm(repo, { recursive: true, force: true });
    }
  });

  it('keeps the live creation claim allocated when attach encounters a workspace conflict', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-attach-conflict-'));
    const registry = createFileCreationRequestRegistry({ directory: join(root, 'claims') });
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const provider: AgentProvider = {
      ...fakeProvider('one', handles),
      async attachSession(options) {
        return standaloneSession(options.sessionId, options.runtimeSessionId);
      },
    };
    const first = createAgentRuntime({ host, defaultCwd: root, providers: [provider], creationRegistry: registry });
    const second = createAgentRuntime({ host, defaultCwd: root, providers: [provider], creationRegistry: registry });
    try {
      const created = await first.createSession({ agent: 'one', creationRequestId: 'attach-conflict' });
      if ('error' in created) throw new Error(created.error.message);
      await first.dispose({ detach: true });
      const blocker = await second.createSession({ agent: 'one', workspace: { mode: 'exclusive', path: root } });
      if ('error' in blocker) throw new Error(blocker.error.message);
      const request = {
        agent: 'one',
        creationRequestId: 'attach-conflict',
        runtimeRunId: created.runtimeRunId,
        expectedRuntimeEpoch: created.runtimeEpoch,
        sessionId: created.nativeSession.id,
        terminalSessionId: created.terminalSessionId,
        cwd: root,
      };
      const failed = await second.attach(request);
      expect('error' in failed && failed.error.code).toBe('WORKSPACE_CONFLICT');
      expect(await registry.lookup(request)).toMatchObject({ state: 'allocated', runtimeEpoch: 2 });
      await second.handleProcessExit(blocker.terminalSessionId, { exitCode: 0, signal: null, reason: 'completed' });
      const retried = await second.attach({ ...request, expectedRuntimeEpoch: 2 });
      expect('error' in retried ? retried.error.code : retried.runtimeEpoch).toBe(3);
    } finally {
      await first.dispose();
      await second.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("says only an adapter's refusal, or a generic sentence, when an attach fails, as a failed create does", async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-attach-failure-words-'));
    const registry = createFileCreationRequestRegistry({ directory: join(root, 'claims') });
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const errors: unknown[] = [];
    let thrown: Error = new Error('sentinel detail of the adapter');
    const provider: AgentProvider = {
      ...fakeProvider('one', handles),
      async attachSession() {
        throw thrown;
      },
    };
    const first = createAgentRuntime({ host, defaultCwd: root, providers: [provider], creationRegistry: registry });
    const second = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [provider],
      creationRegistry: registry,
      onError: (error) => errors.push(error),
    });
    try {
      const created = await first.createSession({ agent: 'one', creationRequestId: 'attach-failure-words' });
      if ('error' in created) throw new Error(created.error.message);
      await first.dispose({ detach: true });
      const request = {
        agent: 'one',
        creationRequestId: 'attach-failure-words',
        runtimeRunId: created.runtimeRunId,
        expectedRuntimeEpoch: created.runtimeEpoch,
        sessionId: created.nativeSession.id,
        terminalSessionId: created.terminalSessionId,
        cwd: root,
      };
      const failed = await second.attach(request);
      expect('error' in failed && failed.error.code).toBe('ATTACH_FAILED');
      expect('error' in failed && failed.error.message).toBe('agent provider could not attach to the running session');
      // the thrown error is the reporter's, whole
      expect(errors).toContainEqual(expect.objectContaining({ message: 'sentinel detail of the adapter' }));
      // an attach refusal keeps its own sentence, held to one line, and its next step
      thrown = new AgentAttachRefusedError('retry', 'the helper is\nnot ready yet');
      const claim = (await registry.lookup(request)) as { runtimeEpoch?: number } | undefined;
      const refused = await second.attach({
        ...request,
        expectedRuntimeEpoch: claim?.runtimeEpoch ?? request.expectedRuntimeEpoch,
      });
      expect('error' in refused && refused.error.message).toBe(
        'agent provider could not attach to the running session: the helper is not ready yet',
      );
      expect('error' in refused && refused.error.next).toBe('retry');
    } finally {
      await first.dispose();
      await second.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('waits for an in-flight attach to release its binding when the runtime shuts down', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-attach-shutdown-'));
    const registry = createFileCreationRequestRegistry({ directory: join(root, 'claims') });
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    let releaseAttach!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseAttach = resolve;
    });
    const disposeBinding = vi.fn(async () => undefined);
    const attachSession = vi.fn(async (options: Parameters<NonNullable<AgentProvider['attachSession']>>[0]) => {
      await gate;
      return { ...standaloneSession(options.sessionId, options.runtimeSessionId), dispose: disposeBinding };
    });
    const provider = { ...fakeProvider('one', handles), attachSession };
    const first = createAgentRuntime({ host, defaultCwd: root, providers: [provider], creationRegistry: registry });
    const second = createAgentRuntime({ host, defaultCwd: root, providers: [provider], creationRegistry: registry });
    try {
      const created = await first.createSession({ agent: 'one', creationRequestId: 'attach-shutdown' });
      if ('error' in created) throw new Error(created.error.message);
      await first.dispose({ detach: true });
      const request = {
        agent: 'one',
        creationRequestId: 'attach-shutdown',
        runtimeRunId: created.runtimeRunId,
        expectedRuntimeEpoch: created.runtimeEpoch,
        sessionId: created.nativeSession.id,
        terminalSessionId: created.terminalSessionId,
        cwd: root,
      };
      const attaching = second.attach(request);
      await vi.waitFor(() => expect(attachSession).toHaveBeenCalledOnce());
      let disposed = false;
      const shutdown = second.dispose({ detach: true }).then(() => {
        disposed = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(disposed).toBe(false);
      releaseAttach();
      const result = await attaching;
      expect('error' in result && result.error.code).toBe('ATTACH_FAILED');
      await shutdown;
      expect(disposeBinding).toHaveBeenCalledWith({ release: true });
      expect(await registry.lookup(request)).toMatchObject({ state: 'allocated', runtimeEpoch: 1 });
    } finally {
      releaseAttach();
      await first.dispose();
      await second.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('answers ATTACH_UNSUPPORTED for a provider without attachSession, ATTACH_FAILED for a binding that names another terminal, and disposes it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-attach-refuse-'));
    const registryDirectory = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-attach-refuse-registry-'));
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const plain = fakeProvider('plain', handles);
    let disposed = 0;
    const mismatched: AgentProvider = {
      ...fakeProvider('mismatched', handles),
      async attachSession(options) {
        const binding = standaloneSession(options.sessionId, 'some-other-terminal');
        return { ...binding, dispose: async () => void (disposed += 1) };
      },
    };
    const registry = () => createFileCreationRequestRegistry({ directory: registryDirectory });
    // a run that really exists — identity is validated before any binding,
    // so the mismatch can only be reached through a claimed run
    const first = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [plain, mismatched],
      creationRegistry: registry(),
    });
    const created = await first.createSession({ agent: 'mismatched', creationRequestId: 'attach-refuse', cwd: root });
    if ('error' in created) throw new Error('unexpected create failure');
    await first.dispose({ detach: true });
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [plain, mismatched],
      creationRegistry: registry(),
    });
    const base = {
      creationRequestId: 'attach-refuse',
      runtimeRunId: created.runtimeRunId,
      expectedRuntimeEpoch: created.runtimeEpoch,
      sessionId: created.nativeSession.id,
      terminalSessionId: created.terminalSessionId,
      cwd: root,
    };
    const unsupported = await runtime.attach({ ...base, agent: 'plain' });
    expect('error' in unsupported && unsupported.error.code).toBe('ATTACH_UNSUPPORTED');
    const failed = await runtime.attach({ ...base, agent: 'mismatched' });
    expect('error' in failed && failed.error.code).toBe('ATTACH_FAILED');
    expect(disposed).toBe(1);
    const unknown = await runtime.attach({ ...base, agent: 'nope' });
    expect('error' in unknown && unknown.error.code).toBe('AGENT_NOT_FOUND');
    // a run nobody ever claimed is refused before the provider is asked
    const unclaimed = await runtime.attach({
      ...base,
      agent: 'mismatched',
      creationRequestId: 'never-claimed',
      runtimeRunId: 'run-never',
    });
    expect('error' in unclaimed && unclaimed.error.code).toBe('RUNTIME_RESTORE_FAILED');
    expect(disposed).toBe(1);
    await runtime.dispose();
  });

  it('hands an attach the continuation the host kept: the codec restores its launch options, and the attached run keeps its state and implementation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-attach-continuation-'));
    const registryDirectory = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-attach-continuation-registry-'));
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const attachCalls: Array<Parameters<NonNullable<AgentProvider['attachSession']>>[0]> = [];
    const restore = vi.fn((state: string | undefined) =>
      state === undefined ? undefined : { profileRoot: (JSON.parse(state) as { profileRoot: string }).profileRoot },
    );
    const providerFor = (): AgentProvider => ({
      ...fakeProvider('one', handles),
      launch: {
        provider: {
          id: 'one',
          label: 'one',
          resume: true,
          nativeInvocation: {
            commands: [{ name: 'one', executable: '/opt/one' }],
            environmentVariables: [],
            imposter: { state: 'isolated-root' },
          },
        },
        normalizeInvocation: () => ({ status: 'accepted' }),
        continuation: {
          capture: ({ agentOptions }) => {
            const profileRoot = (agentOptions as { profileRoot?: string } | undefined)?.profileRoot;
            return profileRoot === undefined ? undefined : JSON.stringify({ profileRoot });
          },
          restore,
        },
      },
      async attachSession(options) {
        attachCalls.push(options);
        return standaloneSession(options.sessionId, options.runtimeSessionId);
      },
    });
    const registry = () => createFileCreationRequestRegistry({ directory: registryDirectory });
    const first = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [providerFor()],
      creationRegistry: registry(),
    });
    const typed = await first.createSession({
      agent: 'one',
      creationRequestId: 'typed-root',
      cwd: root,
      agentOptions: { profileRoot: '/profiles/typed' },
    });
    const hosted = await first.createSession({
      agent: 'one',
      creationRequestId: 'host-options',
      cwd: root,
      agentOptions: { profileRoot: '/profiles/launched' },
    });
    if ('error' in typed || 'error' in hosted) throw new Error('unexpected create failure');
    expect(typed.continuation.state).toBe(JSON.stringify({ profileRoot: '/profiles/typed' }));
    await first.dispose({ detach: true });

    const second = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [providerFor()],
      creationRegistry: registry(),
    });
    const request = (info: typeof typed, creationRequestId: string) => ({
      agent: 'one',
      creationRequestId,
      runtimeRunId: info.runtimeRunId,
      expectedRuntimeEpoch: info.runtimeEpoch,
      sessionId: info.nativeSession.id,
      terminalSessionId: info.terminalSessionId,
      cwd: root,
    });
    // a continuation of another provider is refused before the provider is asked, and nothing advances
    const foreign = await second.attach({
      ...request(typed, 'typed-root'),
      continuation: { ...typed.continuation, providerId: 'two' },
    });
    expect('error' in foreign && foreign.error.code).toBe('RUNTIME_RESTORE_FAILED');
    expect(attachCalls).toHaveLength(0);

    // the host kept the continuation (an imposter's, with a typed root): the provider is handed the launch options
    // the codec restores, and the attached run reports the continuation it was launched with
    const kept = { ...typed.continuation, implementation: 'imposter' as const };
    const attached = await second.attach({ ...request(typed, 'typed-root'), continuation: kept });
    if ('error' in attached) throw new Error(attached.error.message);
    expect(restore).toHaveBeenCalledWith(kept.state, { cwd: root });
    expect(attachCalls[0]?.agentOptions).toEqual({ profileRoot: '/profiles/typed' });
    expect(attached.runtimeEpoch).toBe(2);
    expect(attached.continuation).toEqual({
      providerId: 'one',
      nativeSessionId: typed.nativeSession.id,
      implementation: 'imposter',
      state: kept.state,
    });

    // launch options the host kept itself win over the codec's
    restore.mockClear();
    const withOptions = await second.attach({
      ...request(hosted, 'host-options'),
      agentOptions: { profileRoot: '/profiles/host' },
      continuation: hosted.continuation,
    });
    if ('error' in withOptions) throw new Error(withOptions.error.message);
    expect(restore).not.toHaveBeenCalled();
    expect(attachCalls[1]?.agentOptions).toEqual({ profileRoot: '/profiles/host' });
    expect(withOptions.continuation).toMatchObject({ implementation: 'native', state: hosted.continuation.state });
    await second.dispose();
    await rm(root, { recursive: true, force: true });
    await rm(registryDirectory, { recursive: true, force: true });
  });

  it("hands the adapter its attach record and a channel to report a new one, and carries an attach refusal's next step", async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-attach-record-'));
    const registryDirectory = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-attach-record-registry-'));
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const handed: Array<AgentAttachRecord | undefined> = [];
    let answer: 'throw' | 'refuse' | 'held' | 'attach' = 'throw';
    const provider: AgentProvider = {
      ...fakeProvider('one', handles),
      async createSession(options) {
        // reported BEFORE the process launches, through the host's ingress
        options.ingress?.onAttachRecord?.({ version: 1, state: 'endpoint-a', secret: 'nonce-a' });
        return standaloneSession('native-record', 'terminal-record');
      },
      async attachSession(options) {
        handed.push(options.attachRecord);
        if (answer === 'throw') throw new Error('the adapter does not say');
        if (answer === 'refuse') throw new AgentAttachRefusedError('retry', 'the helper is still starting');
        if (answer === 'held') throw new AgentAttachRefusedError('retry', 'the endpoint is held', 'endpoint-held');
        // the attached run's facts moved: the next restart must read these
        options.onAttachRecord?.({ version: 1, state: 'endpoint-b', secret: 'nonce-b' });
        return standaloneSession(options.sessionId, options.runtimeSessionId);
      },
    };
    const registry = () => createFileCreationRequestRegistry({ directory: registryDirectory });
    const first = createAgentRuntime({ host, defaultCwd: root, providers: [provider], creationRegistry: registry() });
    const launched: AgentAttachRecord[] = [];
    const created = await first.createSession({
      agent: 'one',
      creationRequestId: 'attach-record',
      cwd: root,
      ingress: { onAttachRecord: (record) => launched.push(record) },
    });
    if ('error' in created) throw new Error(created.error.message);
    expect(launched).toEqual([{ version: 1, state: 'endpoint-a', secret: 'nonce-a' }]);
    await first.dispose({ detach: true });

    const second = createAgentRuntime({ host, defaultCwd: root, providers: [provider], creationRegistry: registry() });
    const reported: AgentAttachRecord[] = [];
    const attach = () =>
      second.attach({
        agent: 'one',
        creationRequestId: 'attach-record',
        runtimeRunId: created.runtimeRunId,
        expectedRuntimeEpoch: created.runtimeEpoch,
        sessionId: created.nativeSession.id,
        terminalSessionId: created.terminalSessionId,
        cwd: root,
        attachRecord: launched[0],
        onAttachRecord: (record) => reported.push(record),
      });
    // an attach that fails without a word has no next step; one the adapter refuses carries the adapter's
    const silent = await attach();
    expect('error' in silent && silent.error).toMatchObject({ code: 'ATTACH_FAILED' });
    expect('error' in silent && silent.error.next).toBeUndefined();
    answer = 'refuse';
    const refused = await attach();
    expect('error' in refused && refused.error).toMatchObject({ code: 'ATTACH_FAILED', next: 'retry' });
    expect('error' in refused && refused.error.message).toContain('the helper is still starting');
    expect('error' in refused && refused.error.refusal).toBeUndefined();
    // a refusal that says why in a neutral word carries it beside the next step, for the host to word the state
    answer = 'held';
    const held = await attach();
    expect('error' in held && held.error).toMatchObject({
      code: 'ATTACH_FAILED',
      next: 'retry',
      refusal: { code: 'endpoint-held' },
    });
    // no failure advanced the claim: the retry attaches at the next epoch
    answer = 'attach';
    const attached = await attach();
    if ('error' in attached) throw new Error(attached.error.message);
    expect(attached.runtimeEpoch).toBe(2);
    expect(handed).toEqual([launched[0], launched[0], launched[0], launched[0]]);
    expect(reported).toEqual([{ version: 1, state: 'endpoint-b', secret: 'nonce-b' }]);
    await second.dispose();
    await rm(root, { recursive: true, force: true });
    await rm(registryDirectory, { recursive: true, force: true });
  });
});

describe('dispose({ detach }) — the host leaves, the sessions stay', () => {
  it('tells each provider whether the host leaves with its runs alive, so a provider keeps what released runs use', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-provider-detach-'));
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const told: Array<AgentProviderDisposeOptions | undefined> = [];
    const provider = (): AgentProvider => ({
      ...fakeProvider('one', handles),
      dispose: (options) => void told.push(options),
    });
    await createAgentRuntime({ host, defaultCwd: root, providers: [provider()] }).dispose({ detach: true });
    await createAgentRuntime({ host, defaultCwd: root, providers: [provider()] }).dispose();
    expect(told).toEqual([{ detach: true }, { detach: false }]);
    await rm(root, { recursive: true, force: true });
  });

  it('a plain dispose closes the run for good; a detach leaves its claim restorable', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-detach-'));
    const registryDirectory = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-detach-registry-'));
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const disposals: Array<{ release?: boolean | undefined } | undefined> = [];
    const attaches: string[] = [];
    const provider = (): AgentProvider => ({
      ...fakeProvider('one', handles),
      async createSession(options) {
        const binding = standaloneSession(options.resume ?? 'native-detach', `terminal-${options.title ?? 'x'}`);
        return {
          ...binding,
          async dispose(disposeOptions) {
            disposals.push(disposeOptions);
            await binding.dispose(disposeOptions);
          },
        };
      },
      async attachSession(options) {
        attaches.push(options.runtimeRunId ?? 'unknown');
        return standaloneSession(options.sessionId, options.runtimeSessionId);
      },
    });
    const registry = () => createFileCreationRequestRegistry({ directory: registryDirectory });
    const first = createAgentRuntime({ host, defaultCwd: root, providers: [provider()], creationRegistry: registry() });
    const closed = await first.createSession({ agent: 'one', creationRequestId: 'closed-run', cwd: root, title: 'a' });
    const kept = await first.createSession({ agent: 'one', creationRequestId: 'kept-run', cwd: root, title: 'b' });
    if ('error' in closed || 'error' in kept) throw new Error('unexpected create failure');
    // one run closed by the host (its process ended), one merely left behind
    await first.handleProcessExit(closed.terminalSessionId, { exitCode: 0, signal: null, reason: 'completed' });
    const finals = await first.dispose({ detach: true });
    expect(finals).toEqual([]);
    // the closed run's binding was disposed plainly by its exit; the kept
    // run's was RELEASED — the host leaving, the process not
    expect(disposals).toEqual([undefined, { release: true }]);

    const second = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [provider()],
      creationRegistry: registry(),
    });
    const attach = (info: typeof kept, creationRequestId: string) =>
      second.attach({
        agent: 'one',
        creationRequestId,
        runtimeRunId: info.runtimeRunId,
        expectedRuntimeEpoch: info.runtimeEpoch,
        sessionId: info.nativeSession.id,
        terminalSessionId: info.terminalSessionId,
        cwd: root,
      });
    const restored = await attach(kept, 'kept-run');
    expect('error' in restored ? restored.error.code : restored.runtimeEpoch).toBe(2);
    expect(attaches).toEqual([kept.runtimeRunId]);
    // identity is validated BEFORE the provider binds: a terminal claim, a
    // stale epoch and a run already managed here never reach attachSession —
    // the live process's port is never taken only to be refused
    const refused = await attach(closed, 'closed-run');
    expect('error' in refused && refused.error.code).toBe('RUNTIME_RESTORE_FAILED');
    // a run this runtime already manages is answered as it stands, unbound again
    const again = await attach(kept, 'kept-run');
    expect('error' in again ? again.error.code : again.runtimeEpoch).toBe(2);
    expect(attaches).toEqual([kept.runtimeRunId]);
    await second.dispose({ detach: true });
    // the next host: a stale epoch is refused naming the claim's — before the
    // provider is asked — and the claim's own epoch attaches
    const third = createAgentRuntime({ host, defaultCwd: root, providers: [provider()], creationRegistry: registry() });
    const stale = await third.attach({
      agent: 'one',
      creationRequestId: 'kept-run',
      runtimeRunId: kept.runtimeRunId,
      expectedRuntimeEpoch: 1,
      sessionId: kept.nativeSession.id,
      terminalSessionId: kept.terminalSessionId,
      cwd: root,
    });
    expect('error' in stale ? stale.error.message : 'attached').toMatch(/already advanced to 2/);
    expect(attaches).toEqual([kept.runtimeRunId]);
    const current = await third.attach({
      agent: 'one',
      creationRequestId: 'kept-run',
      runtimeRunId: kept.runtimeRunId,
      expectedRuntimeEpoch: 2,
      sessionId: kept.nativeSession.id,
      terminalSessionId: kept.terminalSessionId,
      cwd: root,
    });
    expect('error' in current ? current.error.code : current.runtimeEpoch).toBe(3);
    expect(attaches).toEqual([kept.runtimeRunId, kept.runtimeRunId]);
    await third.dispose();
  });
});

describe("a run's staging directory — made for its launch under the host's root, gone with the run (PU-C)", () => {
  it('hands a launch its own directory, made 0700 and empty before the provider is asked, and removes it when the run ends', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-staging-cwd-'));
    const base = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-staging-'));
    // a root the host names and has not made: the runtime makes it, owner-only
    const stagingRoot = join(base, 'agents', 'staging');
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const handed: Array<{ stagingDir: string | undefined; entries?: string[] }> = [];
    const provider: AgentProvider = {
      ...fakeProvider('one', handles),
      async createSession(options) {
        const { stagingDir } = options;
        handed.push(stagingDir === undefined ? { stagingDir } : { stagingDir, entries: await readdir(stagingDir) });
        // the adapter's launch files, written inside it and never removed by the adapter
        if (stagingDir !== undefined) await writeFile(join(stagingDir, 'settings.json'), '{}');
        return standaloneSession('native-staged', `terminal-staged-${handed.length}`);
      },
    };
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [provider],
      staging: { root: stagingRoot },
    });
    const created = await runtime.createSession({ agent: 'one', cwd: root });
    if ('error' in created) throw new Error(created.error.message);
    const stagingDir = join(stagingRoot, created.runtimeRunId);
    expect(handed).toEqual([{ stagingDir, entries: [] }]);
    if (process.platform !== 'win32') {
      for (const dir of [stagingRoot, stagingDir]) expect((await stat(dir)).mode & 0o777).toBe(0o700);
    }
    expect(existsSync(join(stagingDir, 'settings.json'))).toBe(true);
    await runtime.handleProcessExit(created.terminalSessionId, { exitCode: 0, signal: null, reason: 'completed' });
    expect(existsSync(stagingDir)).toBe(false);
    // the root is the host's: it stays
    expect(existsSync(stagingRoot)).toBe(true);
    await runtime.dispose();

    // a runtime with no root hands its launches none: the adapter stages where it always has
    const plain = createAgentRuntime({ host, defaultCwd: root, providers: [provider] });
    const unstaged = await plain.createSession({ agent: 'one', cwd: root });
    if ('error' in unstaged) throw new Error(unstaged.error.message);
    expect(handed.at(-1)).toEqual({ stagingDir: undefined });
    await plain.dispose();
    for (const dir of [root, base]) await rm(dir, { recursive: true, force: true });
  });

  it('keeps the directory when the host leaves with the run alive, and removes it when the run attached again ends', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-staging-detach-'));
    const registryDirectory = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-staging-registry-'));
    const stagingRoot = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-staging-root-'));
    const handles = new Map<string, { emit: (event: AgentEventEnvelope) => void }>();
    const attachOptions: string[][] = [];
    const provider = (): AgentProvider => ({
      ...fakeProvider('one', handles),
      async createSession(options) {
        if (options.stagingDir !== undefined) await writeFile(join(options.stagingDir, 'forwarder.mjs'), '');
        return standaloneSession('native-staged', 'terminal-staged');
      },
      async attachSession(options) {
        attachOptions.push(Object.keys(options));
        return standaloneSession(options.sessionId, options.runtimeSessionId);
      },
    });
    const runtimeFor = () =>
      createAgentRuntime({
        host,
        defaultCwd: root,
        providers: [provider()],
        creationRegistry: createFileCreationRequestRegistry({ directory: registryDirectory }),
        staging: { root: stagingRoot },
      });
    const first = runtimeFor();
    const created = await first.createSession({ agent: 'one', creationRequestId: 'staged-run', cwd: root });
    if ('error' in created) throw new Error(created.error.message);
    const forwarder = join(stagingRoot, created.runtimeRunId, 'forwarder.mjs');
    expect(existsSync(forwarder)).toBe(true);
    // the host leaves and the process stays: it runs what it was launched with on every hook
    await first.dispose({ detach: true });
    expect(existsSync(forwarder)).toBe(true);

    const second = runtimeFor();
    const attached = await second.attach({
      agent: 'one',
      creationRequestId: 'staged-run',
      runtimeRunId: created.runtimeRunId,
      expectedRuntimeEpoch: created.runtimeEpoch,
      sessionId: created.nativeSession.id,
      terminalSessionId: created.terminalSessionId,
      cwd: root,
    });
    if ('error' in attached) throw new Error(attached.error.message);
    // the attach writes nothing, so it is handed no directory: the run's own is found by its id
    expect(attachOptions).toHaveLength(1);
    expect(attachOptions[0]).not.toContain('stagingDir');
    expect(existsSync(forwarder)).toBe(true);
    await second.handleProcessExit(attached.terminalSessionId, { exitCode: 0, signal: null, reason: 'completed' });
    expect(existsSync(join(stagingRoot, created.runtimeRunId))).toBe(false);
    await second.dispose();
    for (const dir of [root, registryDirectory, stagingRoot]) await rm(dir, { recursive: true, force: true });
  });

  it('removes the directory of a launch that fails after writing its files, created or prepared', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-staging-failed-'));
    const stagingRoot = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-staging-failed-root-'));
    const handed: string[] = [];
    const writeThenFail = async (stagingDir: string | undefined): Promise<never> => {
      if (stagingDir !== undefined) {
        handed.push(stagingDir);
        await writeFile(join(stagingDir, 'settings.json'), '{}');
      }
      throw new Error('the launch failed after its files were written');
    };
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [
        {
          descriptor: { id: 'one', label: 'one' },
          createSession: (options) => writeThenFail(options.stagingDir),
          prepareSession: (options) => writeThenFail(options.stagingDir),
        },
      ],
      staging: { root: stagingRoot },
    });
    const created = await runtime.createSession({ agent: 'one', cwd: root });
    const prepared = await runtime.prepareSession({ agent: 'one', cwd: root });
    if (!('error' in created) || !('error' in prepared) || prepared.runtimeRunId === undefined) {
      throw new Error('both launches were meant to fail');
    }
    expect(created.error.code).toBe('AGENT_SESSION_CREATE_FAILED');
    expect(prepared.error.code).toBe('AGENT_SESSION_CREATE_FAILED');
    // each was handed its own directory, and each went with its failed run
    expect(handed).toEqual([join(stagingRoot, created.runtimeRunId), join(stagingRoot, prepared.runtimeRunId)]);
    expect(await readdir(stagingRoot)).toEqual([]);
    await runtime.dispose();
    for (const dir of [root, stagingRoot]) await rm(dir, { recursive: true, force: true });
  });

  it('removes the directory of a preparation that is cancelled or expires', async () => {
    vi.useFakeTimers();
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-staging-prepared-'));
    const stagingRoot = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-staging-prepared-root-'));
    const hooks = { prepareCount: 0, adoptCount: 0, disposeCount: 0 };
    const base = preparableProvider('one', hooks);
    const handed: string[] = [];
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      preparationTtlMs: 25,
      providers: [
        {
          ...base,
          async prepareSession(options) {
            if (options.stagingDir !== undefined) {
              handed.push(options.stagingDir);
              await writeFile(join(options.stagingDir, 'settings.json'), '{}');
            }
            return base.prepareSession!(options);
          },
        },
      ],
      staging: { root: stagingRoot },
    });
    const cancelled = await runtime.prepareSession({ agent: 'one', cwd: root });
    const expiring = await runtime.prepareSession({ agent: 'one', cwd: root });
    if ('error' in cancelled || 'error' in expiring) throw new Error('unexpected prepare failure');
    expect(handed).toEqual([join(stagingRoot, cancelled.runtimeRunId), join(stagingRoot, expiring.runtimeRunId)]);
    expect(await runtime.cancelPrepared(cancelled.preparationId)).toEqual({ cancelled: true });
    expect(existsSync(join(stagingRoot, cancelled.runtimeRunId))).toBe(false);
    expect(existsSync(join(stagingRoot, expiring.runtimeRunId))).toBe(true);
    await vi.advanceTimersByTimeAsync(25);
    expect(await runtime.adoptPrepared(expiring.preparationId, { runtimeSessionId: 'late-pane' })).toMatchObject({
      error: { code: 'PREPARATION_EXPIRED' },
    });
    expect(await readdir(stagingRoot)).toEqual([]);
    await runtime.dispose();
    for (const dir of [root, stagingRoot]) await rm(dir, { recursive: true, force: true });
  });

  it('sweeps every entry under the root the host does not keep, and never a run or preparation this runtime holds', async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-staging-sweep-'));
    const stagingRoot = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-staging-sweep-root-'));
    // what earlier hosts left: a run the host's records still hold live, one that ended while no host listened, a stray
    for (const name of ['kept-run', 'ended-run']) {
      await mkdir(join(stagingRoot, name));
      await writeFile(join(stagingRoot, name, 'settings.json'), '{}');
    }
    await writeFile(join(stagingRoot, 'stray'), '');
    const hooks = { prepareCount: 0, adoptCount: 0, disposeCount: 0 };
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [preparableProvider('one', hooks)],
      staging: { root: stagingRoot },
    });
    const live = await runtime.createSession({ agent: 'one', cwd: root });
    const open = await runtime.prepareSession({ agent: 'one', cwd: root });
    if ('error' in live || 'error' in open) throw new Error('unexpected launch failure');
    // the host keeps what its records hold; the runtime keeps its own live run and open preparation besides
    await runtime.sweepStaging({ keep: ['kept-run'] });
    expect((await readdir(stagingRoot)).sort()).toEqual(['kept-run', live.runtimeRunId, open.runtimeRunId].sort());
    expect(existsSync(join(stagingRoot, 'kept-run', 'settings.json'))).toBe(true);
    await runtime.cancelPrepared(open.preparationId);
    await runtime.dispose();
    // with no root there is nothing to sweep
    const plain = createAgentRuntime({ host, defaultCwd: root, providers: [preparableProvider('one', hooks)] });
    await expect(plain.sweepStaging({ keep: [] })).resolves.toBeUndefined();
    await plain.dispose();
    for (const dir of [root, stagingRoot]) await rm(dir, { recursive: true, force: true });
  });

  it("never lets a restored run's id name a directory outside the root, and removes nothing for it", async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-runtime-staging-segment-'));
    const stagingRoot = join(root, 'staging');
    await mkdir(stagingRoot);
    await writeFile(join(root, 'beside-the-root'), '');
    const claimOf = (runtimeRunId: string, runtimeEpoch: number, state: CreationRequestClaim['state']) => ({
      ref: { claimId: 'claim', requestFingerprint: 'fingerprint' },
      runtimeRunId,
      runtimeEpoch,
      operation: 'create' as const,
      state,
    });
    // a host's own registry, holding whatever run id it was handed: `..` among them
    const registry: CreationRequestRegistry = {
      async claim() {
        throw new Error('a restore claims nothing');
      },
      async markTerminal({ runtimeRunId, runtimeEpoch }) {
        return { applied: true, claim: claimOf(runtimeRunId, runtimeEpoch, 'terminal') };
      },
      async incrementRuntimeEpoch({ runtimeRunId, expectedRuntimeEpoch }) {
        return { advanced: true, claim: claimOf(runtimeRunId, expectedRuntimeEpoch + 1, 'allocated') };
      },
      async lookup() {
        return undefined;
      },
    };
    const runtime = createAgentRuntime({
      host,
      defaultCwd: root,
      providers: [fakeProvider('one', new Map())],
      creationRegistry: registry,
      staging: { root: stagingRoot },
    });
    const restored = await runtime.restoreSession({
      creationRequestId: 'restore-segment',
      runtimeRunId: '..',
      expectedRuntimeEpoch: 1,
      agent: 'one',
      session: standaloneSession('native-segment', 'terminal-segment'),
      workspace: await createWorkspace({ mode: 'direct', path: root }),
    });
    if ('error' in restored) throw new Error(restored.error.message);
    await runtime.handleProcessExit('terminal-segment', { exitCode: 0, signal: null, reason: 'completed' });
    expect(existsSync(join(root, 'beside-the-root'))).toBe(true);
    expect(existsSync(stagingRoot)).toBe(true);
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  });
});
