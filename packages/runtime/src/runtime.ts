import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { isAbsolute, join, resolve as resolvePath } from 'node:path';
import {
  AccountUsageFetchResultSchema,
  AccountUsageProviderSchema,
  AgentContinuationSchema,
  AgentLaunchProviderSchema,
  AgentLaunchRefusedError,
  AgentModelProviderSchema,
  AgentModelDiscoveryResultSchema,
  AgentModelSelectionSchema,
  validateModelSelection,
  type AgentModelDiscoveryContext,
  type AgentModelDiscoveryResult,
  AgentNativeInvocationPassthroughKindSchema,
  AgentNativeInvocationSchema,
  AgentProviderDescriptorSchema,
  AGENT_BRIEFING_FIELDS,
  agentBriefingReceipt,
  pickAgentBriefing,
  settleAgentBriefing,
  withAgentBriefing,
  DistributionProviderSchema,
  NATIVE_PROFILE_SET_ID,
  ProfileProviderSchema,
  agentEventCategory,
  agentEventType,
  AGENT_ATTACH_REFUSAL_CODES,
  isAgentAttachRefusedError,
  isAgentEventType,
  isAgentLaunchRefusedError,
  safeParseAgentEvent,
  AdapterEventCandidateSchema,
  type AccountUsageFetchResult,
  type AccountUsageProvider,
  type AdapterEventCandidate,
  type AgentEvent,
  type AgentEventConfidence,
  type AgentEventEnvelope,
  type AgentEventSource,
  type AgentContinuation,
  type AgentInstallation,
  type AgentLaunchProvider,
  type AgentMonitorState,
  type AgentBriefingField,
  type AgentBriefingWithheld,
  type AgentNativeInvocation,
  type AgentNativeInvocationResolution,
  type AgentProfile,
  type AgentAdapterBinding,
  type AgentProviderDescriptor,
  type DistributionFailure,
  type DistributionProvider,
  type ExternalRef,
  type InstallReceipt,
  type ProfileFailure,
  type ProfileIdentity,
  type ProfileProvider,
  type UpdateReceipt,
  type MonitorNotification,
  type PromptReceipt,
  type PromptSubmission,
  type ProcessExitReason,
  type SessionRuntimeState,
  type TerminalSpec,
} from '@vibefield/puppeteer-core';
import {
  createOwnActionRecordId,
  type ActionRecorderStatus,
  type OwnActionV2Input,
  type OwnActionV2InputFor,
  type WorkspaceCleanupOutcomeV2,
  type WorkspaceFinalizationTriggerV2,
} from '@vibefield/puppeteer-record';
import {
  createWorkspace,
  workspaceIdentity,
  WorkspaceError,
  type Workspace,
  type WorkspaceErrorCode,
  type WorkspaceMode,
  type WorkspaceRequest,
  type WorkspaceFinalizationRecord,
  type WorkspaceSessionMetadata,
} from '@vibefield/puppeteer-workspaces';
import { liveUsageOrigin, type MonitorWorkspaceProvenanceState } from '@vibefield/puppeteer-core/monitor-spi';
import type {
  MonitorRemoval,
  AdoptPreparedSessionOptions,
  AdoptPreparedSessionResult,
  AgentProcessExit,
  AgentProvider,
  AgentProviderSessionOptions,
  AgentRuntime,
  AgentRuntimeOptions,
  AgentSessionFailure,
  AgentSessionInfo,
  AgentWorkspaceFinal,
  AgentWorkspaceInfo,
  CancelPreparedSessionResult,
  CheckReleasesOptions,
  ClassifyAgentInvocationResult,
  CreateAgentSessionOptions,
  CreateAgentSessionResult,
  CreateProfileOptions,
  CreateProfileSetOptions,
  InspectInstallationsOptions,
  InstallAgentOptions,
  InstallPlan,
  InstallPlanOptions,
  PreparationFailure,
  PrepareAgentSessionOptions,
  PreparedAgentSessionInfo,
  PreparedProviderSession,
  PrepareAgentSessionResult,
  ProfileLoginResult,
  ProfileSetInfo,
  ProfileSignOutResult,
  ReleaseCheckResult,
  RemovedProfileSet,
  AttachAgentOptions,
  RestoreAgentSessionOptions,
  RuntimeAgentEventEnvelope,
  RuntimeRunInfo,
  SpawnAgentOptions,
  StartProfileLoginOptions,
  UpdateInstallationOptions,
  UpdatePlan,
  UpdatePlanOptions,
  UpdateProfileSetOptions,
} from './types.js';
import {
  createInstallationInventory,
  type InstallInventory,
  type InventoryProvider,
} from './distribution/inventory.js';
import {
  installUnsupportedHere,
  planAgentInstall,
  readInstallRecipe,
  runAgentInstall,
} from './distribution/install.js';
import { checkProviderReleases, createReleaseEtagCache } from './distribution/releases.js';
import {
  defaultUpdateTranscriptsDirectory,
  planInstallationUpdate,
  runInstallationUpdate,
} from './distribution/update.js';
import {
  createFileProfileStore,
  createProfileRegistry,
  nativeDefaultProfileId,
  type ProfileRegistry,
  type ProfileRegistryProvider,
} from './profiles/registry.js';
import { createProfileOnboarding, type ProfileOnboarding } from './profiles/onboarding.js';
import {
  cloneExtensionProvider,
  composeExtensionProviders,
  createExtensionInventoryReader,
} from './extensions/inventory.js';
import { attachReplayOutcome } from './attach-replay.js';
import { createExtensionActRunner } from './extensions/act.js';
import { createExtensionCatalogReader } from './extensions/catalog.js';
import { launchValues } from './host/environment.js';
import { boundSpawnThroughText } from './host/spawn-through/protocol.js';
import { createProfileRootAllocator } from './profiles/roots.js';
import { cloneAgentSessionInfo, createAgentController, type Agent, type AgentController } from './agent.js';
import { createGitObserverPool, type GitStateObserver } from './observation/git.js';
import {
  allocateRuntimeRunIdentity,
  canonicalizeCreationFingerprint,
  createNativeSessionClaim,
  reviseNativeSessionClaim,
  RuntimeIdentityError,
  type RevisionedNativeSessionClaim,
  type RuntimeCreationOperation,
  type RuntimeRunIdentity,
} from './identity/runtime-identity.js';
import type {
  CreationRequestClaim,
  CreationRequestClaimRef,
  CreationRequestTerminalOutcome,
} from './identity/creation-registry.js';
import { createSystemMonitorClock } from './monitor/clock.js';
import { AgentMonitorService } from './services/monitor-service.js';

export { ATTACH_REPLAY_BOUND_MS } from './attach-replay.js';

interface ManagedSession {
  session: AgentAdapterBinding;
  agent: Agent;
  agentController: AgentController;
  run: ManagedRun;
  info: AgentSessionInfo;
  workspace: Workspace;
  unsubscribe: () => void;
  releaseClaim: () => void;
  currentConcurrentClaims: () => number;
  gitObserver?: GitStateObserver | undefined;
  preparationId?: string | undefined;
  dispatch(event: AgentEvent, source: AgentEventSource, confidence: AgentEventConfidence, nativeEvent?: unknown): void;
}

interface WorkspaceLease {
  workspace: Workspace;
  releaseClaim: () => void;
  currentConcurrentClaims: () => number;
}

interface WorkspaceLeaseFailure {
  error: { code: WorkspaceErrorCode; message: string };
}

interface RuntimeWorkspaceFinalization {
  metadata?: WorkspaceSessionMetadata | undefined;
  retained: boolean;
  cleanupOutcome: WorkspaceCleanupOutcomeV2;
  reason?: string | undefined;
}

function activeMonitorLifecycle(lifecycle: SessionRuntimeState['lifecycle']): 'starting' | 'running' | 'stopping' {
  // Read only for a managed run, whose process the host has spawned or adopted:
  // an Agent still `preparing` is a live process its adapter has not yet seen start.
  if (lifecycle === 'preparing' || lifecycle === 'starting') return 'starting';
  if (lifecycle === 'terminating') return 'stopping';
  // Provider/control state cannot prove host process death. Until the host
  // reports the exit, ready/running/interrupting and even a terminal-looking
  // observer snapshot remain an alive runtime run.
  return 'running';
}

type PreparationStatus = 'prepared' | 'adopting' | 'adopted';

interface ManagedPreparation extends WorkspaceLease {
  id: string;
  provider: AgentProvider;
  run: ManagedRun;
  prepared: PreparedProviderSession;
  status: PreparationStatus;
  timer: ReturnType<typeof setTimeout>;
  adoptedRuntimeSessionId?: string | undefined;
  adoptedProcessId?: number | undefined;
  adoption?: Promise<AdoptPreparedSessionResult> | undefined;
  adoptedInfo?: AgentSessionInfo | undefined;
}

interface ManagedRun {
  identity: RuntimeRunIdentity;
  operation: RuntimeCreationOperation;
  status: RuntimeRunInfo['status'];
  terminalSessionId?: string | undefined;
  nativeSessionClaim?: RevisionedNativeSessionClaim | undefined;
  nativeSessionRecordId?: string | undefined;
  recordedNativeSessionRevision?: number | undefined;
  continuationState?: string | undefined;
  launchImplementation?: AgentContinuation['implementation'] | undefined;
  /** The bound adapter's word on whether it has seen the conversation's durable record; absent = seen. */
  durableRecordSeen?: (() => boolean) | undefined;
  /** The bound adapter's word on whether its session id is still a placeholder it minted; absent = never. */
  nativeSessionProvisional?: (() => boolean) | undefined;
  /** Account profile this run is bound to, either selected by the caller or attributed from the launch environment. */
  profileId?: string | undefined;
  /** The profile set that account belongs to. */
  profileSetId?: string | undefined;
  creationClaim?: CreationRequestClaimRef | undefined;
  preparationId?: string | undefined;
  terminalOutcome?: CreationRequestTerminalOutcome | undefined;
  result?: CreateAgentSessionResult | PrepareAgentSessionResult | undefined;
  monitor?: AgentMonitorService | undefined;
  /** The run's staging directory while the run stands: made for its launch, or an attached run's, found by its id. */
  stagingDir?: string | undefined;
  /** The briefing fields this launch was asked to carry, by name. */
  briefingAsked?: readonly AgentBriefingField[] | undefined;
  /** What the runtime and the adapter withheld of them. */
  briefingWithheld?: readonly AgentBriefingWithheld[] | undefined;
}

interface TerminalFailureEntry {
  info: RuntimeRunInfo;
  monitor: AgentMonitorService;
}

interface PreparationTombstone {
  kind: 'expired' | 'cancelled';
  run: ManagedRun;
}

interface InflightCreation {
  operation: RuntimeCreationOperation;
  canonicalFingerprint: string;
  run: ManagedRun;
  promise: Promise<CreateAgentSessionResult | PrepareAgentSessionResult>;
}

/**
 * Drivers may use a transcript to enrich reducer state while also receiving the
 * same assistant text from a live hook/protocol stream. Applications should not
 * have to know that. Prefer the live stream when the session reports one, while
 * retaining transcript messages for native-log-only providers.
 */
function isCanonicalApplicationEvent(session: AgentAdapterBinding, envelope: AgentEventEnvelope): boolean {
  if (envelope.event.type !== 'conversation:assistant-message' || envelope.source !== 'native-transcript') return true;
  if (envelope.replay) return true;
  const level = session.observationLevel();
  return level !== 'native-hooks' && level !== 'structured';
}

function workspaceInfo(workspace: Workspace): AgentWorkspaceInfo {
  return {
    workspaceInstanceId: workspace.workspaceInstanceId,
    id: workspace.id,
    mode: workspace.mode,
    root: workspace.root,
    sourcePath: workspace.sourcePath,
    branch: workspace.branch,
    initialCommit: workspace.initialCommit,
    isolation: workspace.baseline.isolation,
    baselineCompleteness: workspace.baseline.completeness,
    ...(workspace.baseline.repository.digest === undefined
      ? {}
      : { repositoryDigest: { ...workspace.baseline.repository.digest } }),
  };
}

function workspaceMonitorProvenance(
  workspace: Workspace,
  finalization?: WorkspaceFinalizationRecord,
  cleanup?: Pick<RuntimeWorkspaceFinalization, 'cleanupOutcome' | 'retained'>,
): MonitorWorkspaceProvenanceState {
  const baseline = workspace.baseline;
  return {
    workspaceInstanceId: workspace.workspaceInstanceId,
    allocation: {
      mode: workspace.mode,
      repositoryKind: baseline.repository.kind,
      ...(baseline.repository.digest ? { repositoryDigest: { ...baseline.repository.digest } } : {}),
    },
    baseline: {
      capturedAt: baseline.capturedAt,
      isolation: baseline.isolation,
      knownConcurrentClaims: baseline.knownConcurrentClaims,
      quality: baseline.quality,
      completeness: baseline.completeness,
      limitations: [...baseline.limitations],
      git: {
        ...baseline.git,
        index: { ...baseline.git.index },
        worktree: { ...baseline.git.worktree },
        ...(baseline.git.indexFingerprint ? { indexFingerprint: { ...baseline.git.indexFingerprint } } : {}),
        ...(baseline.git.worktreeFingerprint ? { worktreeFingerprint: { ...baseline.git.worktreeFingerprint } } : {}),
      },
      initialDirtyFileCount: baseline.initialDirtyFiles.length,
    },
    ...(finalization
      ? {
          finalization: {
            finalizedAt: finalization.finalizedAt,
            outcome: finalization.outcome,
            repositoryKind: finalization.repository.kind,
            ...(finalization.repository.digest ? { repositoryDigest: { ...finalization.repository.digest } } : {}),
            git: {
              ...finalization.git,
              index: { ...finalization.git.index },
              worktree: { ...finalization.git.worktree },
              ...(finalization.git.indexFingerprint
                ? { indexFingerprint: { ...finalization.git.indexFingerprint } }
                : {}),
              ...(finalization.git.worktreeFingerprint
                ? { worktreeFingerprint: { ...finalization.git.worktreeFingerprint } }
                : {}),
            },
            reachableCommits: {
              ...finalization.reachableCommits,
              commits: [...finalization.reachableCommits.commits],
            },
            changes: {
              filesTouchedCount: finalization.changes.filesTouchedCount,
              ...(finalization.changes.filesFingerprint
                ? { filesFingerprint: { ...finalization.changes.filesFingerprint } }
                : {}),
              insertions: finalization.changes.insertions,
              deletions: finalization.changes.deletions,
            },
            knownConcurrentClaims: finalization.knownConcurrentClaims,
            cleanupOutcome: cleanup?.cleanupOutcome ?? 'not-applicable',
            retained: cleanup?.retained ?? false,
            quality: finalization.quality,
            completeness: finalization.completeness,
            limitations: [...finalization.limitations],
          },
        }
      : {}),
    interference: finalization?.interference.map((entry) => ({ ...entry })) ?? [],
    completeness: finalization?.completeness ?? baseline.completeness,
  };
}

function failedWorkspaceMonitorProvenance(
  workspace: Workspace,
  finalizedAt: string,
  code: string,
  cleanup: Pick<RuntimeWorkspaceFinalization, 'cleanupOutcome' | 'retained'>,
): MonitorWorkspaceProvenanceState {
  return {
    ...workspaceMonitorProvenance(workspace),
    finalization: {
      finalizedAt,
      outcome: 'failed',
      repositoryKind: workspace.baseline.repository.kind,
      ...(workspace.baseline.repository.digest
        ? { repositoryDigest: { ...workspace.baseline.repository.digest } }
        : {}),
      cleanupOutcome: cleanup.cleanupOutcome,
      retained: cleanup.retained,
      quality: 'unknown',
      completeness: 'unavailable',
      limitations: [code],
    },
    interference: [{ kind: 'observation-gap', observedAt: finalizedAt }],
    completeness: 'unavailable',
  };
}

function cloneLaunch(launch: TerminalSpec): TerminalSpec {
  return {
    command: launch.command,
    args: [...launch.args],
    cwd: launch.cwd,
    env: launch.env ? { ...launch.env } : undefined,
    cols: launch.cols,
    rows: launch.rows,
  };
}

function cloneLaunchProvider(provider: AgentLaunchProvider): AgentLaunchProvider {
  return {
    ...provider,
    ...(provider.briefing ? { briefing: { ...provider.briefing } } : {}),
    ...(provider.historyKinds ? { historyKinds: [...provider.historyKinds] } : {}),
    ...(provider.nativeInvocation
      ? {
          nativeInvocation: {
            ...provider.nativeInvocation,
            commands: provider.nativeInvocation.commands.map((command) => ({ ...command })),
            environmentVariables: [...provider.nativeInvocation.environmentVariables],
            ...(provider.nativeInvocation.imposter ? { imposter: { ...provider.nativeInvocation.imposter } } : {}),
          },
        }
      : {}),
  };
}

function cloneProviderDescriptor(provider: AgentProviderDescriptor): AgentProviderDescriptor {
  return { ...provider, ...(provider.briefing ? { briefing: { ...provider.briefing } } : {}) };
}

function cloneDistributionProvider(provider: DistributionProvider): DistributionProvider {
  return {
    ...provider,
    commands: [...provider.commands],
    npmPackages: [...provider.npmPackages],
    brewNames: [...provider.brewNames],
    ...(provider.installDirectories === undefined ? {} : { installDirectories: [...provider.installDirectories] }),
    detectors: provider.detectors.map((detector) => ({ ...detector })),
  };
}

function cloneProfileProvider(provider: ProfileProvider): ProfileProvider {
  // Deep: the runtime checks login routes against its own copy, which a host
  // must not be able to widen by editing what it was handed.
  const { service, signInRoutes } = provider.support;
  return {
    ...provider,
    support: {
      ...provider.support,
      sharedSurfaces: [...provider.support.sharedSurfaces],
      ...(service === undefined ? {} : { service: { ...service } }),
      ...(signInRoutes === undefined
        ? {}
        : {
            signInRoutes: signInRoutes.map((route) => ({
              ...route,
              ...(route.service === undefined ? {} : { service: { ...route.service } }),
            })),
          }),
    },
  };
}

/**
 * Stamp the requested profile onto an available snapshot before validation, so
 * a consumer can key usage by account without the adapter having to know which
 * profile the host asked about.
 */
function stampUsageProfile(result: unknown, profileId: string | undefined): unknown {
  if (profileId === undefined || !result || typeof result !== 'object') return result;
  const candidate = result as { status?: unknown; snapshot?: unknown };
  if (candidate.status !== 'available' || !candidate.snapshot || typeof candidate.snapshot !== 'object') return result;
  return { ...candidate, snapshot: { ...(candidate.snapshot as Record<string, unknown>), profileId } };
}

function identityFields(identity: RuntimeRunIdentity): {
  runtimeRunId: string;
  runtimeEpoch: number;
  externalRefs: ExternalRef[];
} {
  return {
    runtimeRunId: identity.runtimeRunId,
    runtimeEpoch: identity.runtimeEpoch,
    externalRefs: identity.externalRefs.map((ref) => ({ ...ref })),
  };
}

function preparationFailure(
  code: PreparationFailure['error']['code'],
  message: string,
  run?: ManagedRun,
  terminalOutcome?: CreationRequestTerminalOutcome,
): PreparationFailure {
  return {
    ...(run ? identityFields(run.identity) : {}),
    ...(terminalOutcome ? { terminalOutcome } : {}),
    error: { code, message },
  };
}

/** A provider's private options as a record a resume's model choice can be laid over. */
function isOptionRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * What an error a provider threw while preparing or creating a session says in
 * the failure a caller reads. Only the adapter's own refusal carries words: its
 * sentence, held to one line by the rule for a person's terminal, and its code.
 * Any other error's text (a path, a token, a stack) is the reporter's alone,
 * and the failure says `generic`.
 */
function providerError(
  thrown: unknown,
  agent: string,
  generic: string,
):
  | { code: 'AGENT_LAUNCH_REFUSED'; message: string; refusal: { code: string } }
  | { code: 'AGENT_SESSION_CREATE_FAILED'; message: string } {
  if (!isAgentLaunchRefusedError(thrown)) return { code: 'AGENT_SESSION_CREATE_FAILED', message: generic };
  return {
    code: 'AGENT_LAUNCH_REFUSED',
    message: boundSpawnThroughText(thrown.message.replace(/\r\n|\r|\n/gu, ' ')) || `agent launch refused: ${agent}`,
    refusal: { code: thrown.code },
  };
}

/**
 * A run id names its staging directory only as one plain path segment. The runtime mints its own ids, but an attached
 * or restored run's is the host's, and a removal is recursive: `..` would name the root's parent.
 */
function isStagingSegment(runtimeRunId: string): boolean {
  return runtimeRunId !== '' && runtimeRunId !== '.' && runtimeRunId !== '..' && !/[/\\\0]/u.test(runtimeRunId);
}

function runInfo(run: ManagedRun): RuntimeRunInfo {
  return {
    ...identityFields(run.identity),
    agent: run.identity.providerId,
    operation: run.operation,
    status: run.status,
    ...(run.terminalSessionId ? { terminalSessionId: run.terminalSessionId } : {}),
    ...(run.nativeSessionClaim
      ? {
          nativeSession: { ...run.nativeSessionClaim.value },
          nativeSessionRevision: run.nativeSessionClaim.revision,
        }
      : {}),
    ...(run.preparationId ? { preparationId: run.preparationId } : {}),
    ...(run.creationClaim ? { creationClaim: { ...run.creationClaim } } : {}),
    ...(run.terminalOutcome ? { terminalOutcome: run.terminalOutcome } : {}),
  };
}

function sourceDerivedEventId(runtimeRunId: string, source: NonNullable<AgentEventEnvelope['sourceEventRef']>): string {
  const digest = createHash('sha256')
    .update(runtimeRunId)
    .update('\0')
    .update(
      JSON.stringify([
        source.namespace,
        source.eventId,
        source.revisionKey ?? null,
        source.sourceGeneration ?? null,
        source.cursorStart ?? null,
        source.cursorEnd ?? null,
      ]),
    )
    .digest('hex');
  return `source:${digest}`;
}

const MAX_ACKNOWLEDGED_FAILURE_BLOCKERS = 1_024;
const MAX_SOURCE_EVENT_IDENTITIES = 20_000;
const DEFAULT_TERMINAL_FAILURE_CAPACITY = 256;
const MAX_TERMINAL_RUN_INFOS = 1_024;

export function createAgentRuntime(options: AgentRuntimeOptions): AgentRuntime {
  const providers = new Map<string, AgentProvider>();
  for (const configuredProvider of options.providers) {
    const descriptor = AgentProviderDescriptorSchema.parse(configuredProvider.descriptor);
    const provider: AgentProvider = { ...configuredProvider, descriptor };
    if (providers.has(descriptor.id)) {
      throw new Error(`duplicate agent provider: ${JSON.stringify(descriptor.id)}`);
    }
    providers.set(descriptor.id, provider);
  }
  const providerCatalog = [...providers.values()].map((provider) => provider.descriptor);
  const launchProviders = [...providers.values()].flatMap((provider): AgentLaunchProvider[] => {
    if (!provider.launch) return [];
    // The agent descriptor is the authority for briefing support, including in the launch inventory.
    const { briefing: _launchBriefing, ...launchDescriptor } = provider.launch.provider;
    const descriptor = AgentLaunchProviderSchema.parse({
      ...launchDescriptor,
      ...(provider.descriptor.briefing ? { briefing: provider.descriptor.briefing } : {}),
    });
    if (descriptor.id !== provider.descriptor.id || descriptor.label !== provider.descriptor.label) {
      throw new Error(
        `launch provider ${JSON.stringify({ id: descriptor.id, label: descriptor.label })} does not match agent provider ${JSON.stringify(provider.descriptor)}`,
      );
    }
    if (descriptor.nativeInvocation && !provider.launch.normalizeInvocation) {
      throw new Error(
        `launch provider ${JSON.stringify(provider.descriptor.id)} advertises native invocation without a normalizer`,
      );
    }
    if (descriptor.nativeInvocation?.imposter && !provider.launch.continuation) {
      throw new Error(
        `launch provider ${JSON.stringify(provider.descriptor.id)} advertises an imposter without a continuation codec`,
      );
    }
    return [descriptor];
  });
  const launchCommandOwners = new Map<string, string>();
  for (const descriptor of launchProviders) {
    for (const command of descriptor.nativeInvocation?.commands ?? []) {
      const existingOwner = launchCommandOwners.get(command.name);
      if (existingOwner) {
        throw new Error(
          `native launch command ${JSON.stringify(command.name)} is advertised by both ${JSON.stringify(existingOwner)} and ${JSON.stringify(descriptor.id)}`,
        );
      }
      launchCommandOwners.set(command.name, descriptor.id);
    }
  }
  const launchProvidersById = new Map(launchProviders.map((provider) => [provider.id, provider]));
  const accountUsageProviders = [...providers.values()].flatMap((provider): AccountUsageProvider[] => {
    if (!provider.accountUsage) return [];
    const descriptor = AccountUsageProviderSchema.parse(provider.accountUsage.provider);
    if (descriptor.id !== provider.descriptor.id || descriptor.label !== provider.descriptor.label) {
      throw new Error(
        `account usage provider ${JSON.stringify({ id: descriptor.id, label: descriptor.label })} does not match agent provider ${JSON.stringify(provider.descriptor)}`,
      );
    }
    return [descriptor];
  });
  const accountUsageProvidersById = new Map(accountUsageProviders.map((provider) => [provider.id, provider]));
  const distributionProviders = [...providers.values()].flatMap((provider): DistributionProvider[] => {
    if (!provider.distribution) return [];
    const descriptor = DistributionProviderSchema.parse(provider.distribution.provider);
    if (descriptor.id !== provider.descriptor.id || descriptor.label !== provider.descriptor.label) {
      throw new Error(
        `distribution provider ${JSON.stringify({ id: descriptor.id, label: descriptor.label })} does not match agent provider ${JSON.stringify(provider.descriptor)}`,
      );
    }
    return [descriptor];
  });
  const distributionProvidersById = new Map(distributionProviders.map((provider) => [provider.id, provider]));
  const profileProviders = [...providers.values()].flatMap((provider): ProfileProvider[] => {
    if (!provider.profiles) return [];
    const descriptor = ProfileProviderSchema.parse(provider.profiles.provider);
    if (descriptor.id !== provider.descriptor.id || descriptor.label !== provider.descriptor.label) {
      throw new Error(
        `profile provider ${JSON.stringify({ id: descriptor.id, label: descriptor.label })} does not match agent provider ${JSON.stringify(provider.descriptor)}`,
      );
    }
    // Whether a root can be signed out natively is the composed service's
    // fact, not the adapter's declaration to keep in step.
    return [
      {
        ...descriptor,
        support: { ...descriptor.support, signOut: typeof provider.profiles.signOut === 'function' },
      },
    ];
  });
  const profileRegistryProviders = new Map<string, ProfileRegistryProvider>(
    profileProviders.map((descriptor) => [
      descriptor.id,
      { provider: descriptor, service: providers.get(descriptor.id)!.profiles! },
    ]),
  );
  const extensionProviderEntries = composeExtensionProviders(providers.values());
  const monitorClock = options.monitorClock ?? createSystemMonitorClock();
  const runs = new Map<string, ManagedRun>();
  const terminalFailuresByRunId = new Map<string, TerminalFailureEntry>();
  const terminalRunInfos = new Map<string, RuntimeRunInfo>();
  const sessionsByRunId = new Map<string, ManagedSession>();
  const sessionsByTerminalId = new Map<string, ManagedSession>();
  const preparations = new Map<string, ManagedPreparation>();
  const preparationTombstones = new Map<string, PreparationTombstone>();
  const preparationCleanups = new Map<string, Promise<void>>();
  const workspaceFinalizations = new WeakMap<Workspace, Promise<RuntimeWorkspaceFinalization>>();
  // One git observer per repository cwd, whatever the number of sessions there.
  const gitObservers = createGitObserverPool(
    options.serviceEnvironment === undefined ? {} : { env: options.serviceEnvironment },
  );
  const inflightCreations = new Map<string, InflightCreation>();
  const pendingCreations = new Set<Promise<CreateAgentSessionResult | PrepareAgentSessionResult>>();
  const prewarmAbort = new AbortController();
  const modelDiscoveryAbort = new AbortController();
  const pendingModelDiscoveries = new Set<Promise<AgentModelDiscoveryResult>>();
  const pendingPrewarms = new Map<string, Promise<void>>();
  const warmedAt = new Map<string, number>();
  const claims = new Map<string, Map<symbol, 'direct' | 'exclusive'>>();
  const listeners = new Set<(terminalSessionId: string, envelope: RuntimeAgentEventEnvelope) => void>();
  const monitorStateListeners = new Set<(state: AgentMonitorState) => void>();
  const monitorNotificationListeners = new Set<(notification: MonitorNotification) => void>();
  const monitorRemovedListeners = new Set<(runtimeRunId: string, removal: MonitorRemoval) => void>();
  const acknowledgedFailureBlockers = new Set<string>();
  const accountUsageListeners = new Set<(provider: AccountUsageProvider, result: AccountUsageFetchResult) => void>();
  const accountUsageInflight = new Map<string, Promise<AccountUsageFetchResult>>();
  const profileListeners = new Set<(profiles: AgentProfile[]) => void>();
  const preparationTtlMs = options.preparationTtlMs ?? 30_000;
  const terminalFailureCapacity = options.terminalFailureCapacity ?? DEFAULT_TERMINAL_FAILURE_CAPACITY;
  if (!Number.isFinite(preparationTtlMs) || preparationTtlMs <= 0) {
    throw new Error('preparationTtlMs must be a positive finite number');
  }
  if (!Number.isSafeInteger(terminalFailureCapacity) || terminalFailureCapacity <= 0) {
    throw new Error('terminalFailureCapacity must be a positive safe integer');
  }
  // A relative root would move with the host's working directory.
  if (options.staging !== undefined && !isAbsolute(options.staging.root)) {
    throw new Error('staging.root must be an absolute path');
  }
  const stagingRoot = options.staging === undefined ? undefined : resolvePath(options.staging.root);
  let disposed = false;

  const report = (err: unknown): void => options.onError?.(err instanceof Error ? err : new Error(String(err)));
  const extensionReader = createExtensionInventoryReader({
    providers: extensionProviderEntries,
    resolveProfile: (providerId, profileId) => resolveSessionProfile(providerId, profileId, { allowRetired: true }),
    nativeDefaultProfileId: (providerId) =>
      profileRegistryProviders.get(providerId)?.provider.support.nativeDefaultRoot
        ? nativeDefaultProfileId(providerId)
        : undefined,
    report,
  });
  const extensionCatalogs = createExtensionCatalogReader({
    providers: extensionProviderEntries,
    resolveProfile: (providerId, profileId) => resolveSessionProfile(providerId, profileId, { allowRetired: true }),
    nativeDefaultProfileId: (providerId) =>
      profileRegistryProviders.get(providerId)?.provider.support.nativeDefaultRoot
        ? nativeDefaultProfileId(providerId)
        : undefined,
    report,
  });
  const extensionActs = createExtensionActRunner({
    providers: extensionProviderEntries,
    reader: extensionReader,
    catalogs: extensionCatalogs,
    // a retired account's agent is no longer the profile's: acts need a live one
    resolveProfile: (providerId, profileId) => resolveSessionProfile(providerId, profileId, {}),
    nativeDefaultProfileId: (providerId) =>
      profileRegistryProviders.get(providerId)?.provider.support.nativeDefaultRoot
        ? nativeDefaultProfileId(providerId)
        : undefined,
    ...(options.extensions?.run === undefined ? {} : { run: options.extensions.run }),
    // a sign-in's terminal is the host's, like a profile login's
    host: options.host,
    report,
  });

  const inventory: InstallInventory = createInstallationInventory({
    providers: [...providers.values()].flatMap((provider): InventoryProvider[] => {
      const service = provider.distribution;
      if (!service) return [];
      return [
        {
          providerId: provider.descriptor.id,
          service,
          // The launcher the runtime would actually exec, so the active install
          // is the one this runtime binds rather than the first on PATH.
          launchExecutables: (provider.launch?.provider.nativeInvocation?.commands ?? []).map(
            (command) => command.executable,
          ),
        },
      ];
    }),
    ...(options.distribution?.searchPath === undefined ? {} : { searchPath: options.distribution.searchPath }),
    ...(options.distribution?.home === undefined ? {} : { home: options.distribution.home }),
    ...(options.distribution?.brewPrefixes === undefined ? {} : { brewPrefixes: options.distribution.brewPrefixes }),
    onError: report,
  });
  const releaseCache = createReleaseEtagCache();
  /** An install runs with the list the inventory searches, so the agent it leaves is found where it looks. */
  const installSearchPath = (): string | undefined => options.distribution?.searchPath ?? process.env.PATH;

  /**
   * The profile registry reads a file, so it is built on first use rather than
   * at construction: a runtime that never touches profiles never touches disk.
   */
  let profileServices: Promise<{ registry: ProfileRegistry; onboarding: ProfileOnboarding }> | undefined;
  let profileRegistryForDispose: ProfileRegistry | undefined;
  function profileRuntime(): Promise<{ registry: ProfileRegistry; onboarding: ProfileOnboarding }> {
    profileServices ??= (async () => {
      const registry = createProfileRegistry({
        providers: [...profileRegistryProviders.values()],
        store: options.profiles?.store ?? createFileProfileStore(),
        onError: report,
      });
      profileRegistryForDispose = registry;
      registry.onChange((snapshot) => {
        for (const listener of profileListeners) {
          try {
            listener(snapshot);
          } catch (error) {
            report(error);
          }
        }
      });
      const onboarding = createProfileOnboarding({
        registry,
        providers: profileRegistryProviders,
        allocator: createProfileRootAllocator({
          ...(options.profiles?.rootsDirectory === undefined
            ? {}
            : { rootsDirectory: options.profiles.rootsDirectory }),
        }),
        host: options.host,
        defaultCwd: options.defaultCwd,
        onError: report,
      });
      return { registry, onboarding };
    })();
    return profileServices;
  }

  /**
   * Resolve a requested profile id for one provider before any resource is
   * allocated. A retired account starts nothing new; only a process that is
   * still running under it may be attached again (`allowRetired`), and reads
   * such as usage may still name it.
   */
  async function resolveSessionProfile(
    providerId: string,
    profileId: string,
    resolution: { allowRetired?: boolean } = {},
  ): Promise<{ profile: AgentProfile } | { error: string }> {
    if (!profileRegistryProviders.has(providerId)) {
      return { error: `agent provider does not expose account profiles: ${providerId}` };
    }
    const profile = await (await profileRuntime()).registry.get(profileId);
    if (!profile) return { error: `unknown account profile: ${profileId}` };
    if (profile.provider !== providerId) {
      return { error: `account profile ${profileId} belongs to ${profile.provider}, not ${providerId}` };
    }
    if (profile.retiredAt !== undefined && resolution.allowRetired !== true) {
      return { error: `account profile ${profileId} is signed out` };
    }
    return { profile };
  }

  /**
   * Spawn requests that named neither a profile nor a set, marked by `spawn`
   * so `createSession` applies the default set there — where a refusal can
   * still be a run's typed failure — and nowhere else: resume and attach
   * never consult the default.
   */
  const defaultedSpawns = new WeakSet<CreateAgentSessionOptions>();

  /**
   * Resume requests whose `agentOptions` the runtime restored from the
   * continuation, marked by `resume`: a model selection lays its translation
   * over those, where a caller's own native options refuse it.
   */
  const restoredResumes = new WeakSet<CreateAgentSessionOptions>();

  /**
   * Prepare requests from a native invocation whose launch environment names
   * an active account, marked by `prepareInvocation` with the account its one
   * registry read matched: the run is prepared under it, as a spawn naming it
   * would be, without a second read that could fail the run, and the request
   * itself still names no profile, so its creation fingerprint is unchanged.
   */
  const attributedAccounts = new WeakMap<CreateAgentSessionOptions, AgentProfile>();

  /**
   * The account a creation runs under: an attributed account, a named
   * profile, a named set's, the default set's, or none. `setId` names the set
   * when a named set resolved to no account — the native set, the provider's
   * own root.
   */
  async function resolveProfileChoice(
    request: CreateAgentSessionOptions,
  ): Promise<{ profile?: AgentProfile; setId?: string } | { error: string }> {
    const attributed = attributedAccounts.get(request);
    if (attributed !== undefined) return { profile: attributed };
    const defaulted = defaultedSpawns.has(request);
    if (request.profile === undefined && request.profileSet === undefined && !defaulted) return {};
    if (!profileRegistryProviders.has(request.agent)) {
      // The default is only ever a choice among accounts a provider can have,
      // and the native set is every provider's own root, accounts or not.
      if (defaulted) return {};
      if (request.profile === undefined && request.profileSet === NATIVE_PROFILE_SET_ID) {
        return { setId: NATIVE_PROFILE_SET_ID };
      }
      return { error: `agent provider does not expose account profiles: ${request.agent}` };
    }
    try {
      const resolved = await (
        await profileRuntime()
      ).onboarding.resolveSpawnProfile(request.agent, {
        ...(request.profile === undefined ? {} : { profile: request.profile }),
        ...(request.profileSet === undefined ? {} : { profileSet: request.profileSet }),
      });
      if ('error' in resolved) return resolved;
      if (resolved.profileId === undefined) return defaulted ? {} : { setId: resolved.setId };
      const checked = await resolveSessionProfile(request.agent, resolved.profileId);
      if ('error' in checked) {
        // The default's account signed out between the two reads: the default
        // was a preference, and the provider's own root is what it falls to.
        return defaulted ? {} : checked;
      }
      if (request.profileSet !== undefined && checked.profile.set !== request.profileSet) {
        return { error: `account profile ${checked.profile.id} is not in profile set ${request.profileSet}` };
      }
      return { profile: checked.profile };
    } catch (error) {
      report(error);
      // A registry that cannot be read (a newer build's file, a torn write, a
      // permission) must not stop plain spawns, which never read it before
      // sets: the default is a preference, and the provider's own root is what
      // a spawn used then. A named profile or set is a demand the registry has
      // to answer, so that one fails — typed, with its run terminal.
      return defaulted ? {} : { error: 'account profiles could not be read' };
    }
  }

  /** The default set's account for a provider, when it has one; never a throw. */
  async function defaultAccountFor(providerId: string): Promise<string | undefined> {
    if (!profileRegistryProviders.has(providerId)) return undefined;
    try {
      const resolved = await (await profileRuntime()).onboarding.resolveSpawnProfile(providerId, {});
      return 'error' in resolved ? undefined : resolved.profileId;
    } catch (error) {
      report(error);
      return undefined;
    }
  }

  async function readModelCatalog(
    provider: AgentProvider,
    context: AgentModelDiscoveryContext,
  ): Promise<AgentModelDiscoveryResult> {
    const id = provider.descriptor.id;
    if (!provider.models)
      return {
        status: 'unsupported',
        provider: id,
        code: 'unsupported',
        message: 'This provider does not expose model discovery.',
      };
    const signal = AbortSignal.any([modelDiscoveryAbort.signal, ...(context.signal ? [context.signal] : [])]);
    if (signal.aborted)
      return { status: 'cancelled', provider: id, code: 'cancelled', message: 'Model discovery was cancelled.' };
    const operation = Promise.resolve().then(async (): Promise<AgentModelDiscoveryResult> => {
      try {
        const result = AgentModelDiscoveryResultSchema.parse(await provider.models!.discover({ ...context, signal }));
        if (signal.aborted)
          return { status: 'cancelled', provider: id, code: 'cancelled', message: 'Model discovery was cancelled.' };
        if (result.status === 'available') {
          if (
            result.catalog.provider !== id ||
            result.catalog.cwd !== context.cwd ||
            result.catalog.profileId !== context.profile?.id
          )
            throw new Error('model discovery context mismatch');
        } else if (result.provider !== id) throw new Error('foreign model discovery result');
        return result;
      } catch {
        return {
          status: signal.aborted ? 'cancelled' : 'error',
          provider: id,
          code: signal.aborted ? 'cancelled' : 'invalid-response',
          message: signal.aborted
            ? 'Model discovery was cancelled.'
            : 'The provider did not return a valid model catalog.',
        };
      }
    });
    pendingModelDiscoveries.add(operation);
    try {
      return await operation;
    } finally {
      pendingModelDiscoveries.delete(operation);
    }
  }

  async function selectedModelOptions(
    provider: AgentProvider,
    request: CreateAgentSessionOptions,
    cwd: string,
    profile: AgentProfile | undefined,
  ): Promise<unknown> {
    if (request.modelSelection === undefined) return request.agentOptions;
    const restored = restoredResumes.has(request) ? request.agentOptions : undefined;
    if (request.agentOptions !== undefined && restored === undefined)
      throw new AgentLaunchRefusedError(
        'INVALID_MODEL_SELECTION',
        'Choose either a model selection or provider-native launch options.',
      );
    // A resume starts at a selection only where the adapter's resume takes the
    // options it translates to; anywhere else it would resume without it.
    if (request.resume !== undefined && provider.models && provider.models.provider.resumeSelection !== true)
      throw new AgentLaunchRefusedError(
        'INVALID_MODEL_SELECTION',
        `${provider.descriptor.label} cannot start a resumed session at a model selection; resume without one.`,
      );
    const parsed = AgentModelSelectionSchema.safeParse(request.modelSelection);
    if (!parsed.success)
      throw new AgentLaunchRefusedError('INVALID_MODEL_SELECTION', 'The model selection is malformed.');
    const selection = parsed.data;
    const result = await readModelCatalog(provider, { cwd, ...(profile ? { profile } : {}) });
    if (result.status !== 'available') throw new AgentLaunchRefusedError('MODEL_DISCOVERY_UNAVAILABLE', result.message);
    const selected = provider.models!.toAgentOptions(validateModelSelection(result.catalog, selection), result.catalog);
    if (restored === undefined) return selected;
    // Both are the provider's own option records: the continuation's account
    // root and implementation, then the model choice over them.
    if (!isOptionRecord(restored) || !isOptionRecord(selected))
      throw new AgentLaunchRefusedError(
        'INVALID_MODEL_SELECTION',
        `${provider.descriptor.label} cannot start a resumed session at a model selection; resume without one.`,
      );
    return { ...restored, ...selected };
  }

  /**
   * The host's launch values for a run, once its account resolved: the set
   * the account belongs to, or the native set for the provider's own root.
   * Checked, never kept on the run; nothing when the host keeps none or
   * cannot answer — the run starts without them.
   */
  async function launchEnvironmentFor(
    providerId: string,
    profile: AgentProfile | undefined,
    run: ManagedRun,
  ): Promise<Readonly<Record<string, string>> | undefined> {
    if (options.launchEnvironment === undefined) return undefined;
    try {
      return launchValues(
        await options.launchEnvironment({
          providerId,
          profileSetId: profile?.set ?? run.profileSetId ?? NATIVE_PROFILE_SET_ID,
          ...(profile === undefined ? {} : { profileId: profile.id }),
        }),
      );
    } catch (error) {
      report(error);
      return undefined;
    }
  }

  function bindRunProfile(run: ManagedRun, profile: AgentProfile): void {
    run.profileId = profile.id;
    run.profileSetId = profile.set;
  }

  /**
   * Match the adapter's effective account binding, falling back to the shell
   * environment when the invocation does not override it.
   *
   * A managed profile matches when every one of its binding variables is
   * present with its own value. An environment that carries none of this
   * provider's binding names is the vendor's default root. An environment that
   * carries a binding name with an unknown value is a root Puppeteer did not
   * allocate, so it is left unattributed rather than mislabelled.
   *
   * `account` is the matched profile when it is active (not signed out): the
   * one a run can be prepared under. One registry read answers both.
   */
  async function attributeInvocationProfile(
    invocation: AgentNativeInvocation,
    profileBinding?: Readonly<Record<string, string>>,
  ): Promise<{ profileId?: string; account?: AgentProfile }> {
    const { providerId } = invocation;
    const environment = profileBinding ?? invocation.environment;
    const entry = profileRegistryProviders.get(providerId);
    if (!entry || !entry.provider.support.supported) return {};
    const managed = await (await profileRuntime()).registry.managed(providerId);
    // An explicit binding still names a custom root when no managed profiles exist yet.
    const bindingNames = new Set(Object.keys(profileBinding ?? {}));
    for (const profile of managed) {
      const binding = entry.service.bindingEnvironment(profile);
      const names = Object.keys(binding);
      for (const name of names) bindingNames.add(name);
      if (names.length > 0 && names.every((name) => environment[name] === binding[name])) {
        return profile.retiredAt === undefined
          ? { profileId: profile.id, account: profile }
          : { profileId: profile.id };
      }
    }
    if ([...bindingNames].some((name) => environment[name] !== undefined)) return {};
    return entry.provider.support.nativeDefaultRoot ? { profileId: nativeDefaultProfileId(providerId) } : {};
  }

  function continuationFor(provider: AgentProvider, nativeSessionId: string, run: ManagedRun): AgentContinuation {
    return AgentContinuationSchema.parse({
      providerId: provider.descriptor.id,
      nativeSessionId,
      implementation: run.launchImplementation ?? 'native',
      ...(run.continuationState === undefined ? {} : { state: run.continuationState }),
      // RA-D7: a resume of a conversation the agent has not written yet cannot succeed, and a
      // host must not end the live process for it
      ...(run.durableRecordSeen?.() === false ? { resumable: false } : {}),
      // a placeholder the adapter minted names no conversation of the agent's yet: a host that keeps the sessions
      // a run held skips it. Only true is written; the word goes once the binding names the agent's own id
      ...(run.nativeSessionProvisional?.() === true ? { provisional: true } : {}),
    });
  }

  function captureContinuationState(
    provider: AgentProvider,
    providerOptions: AgentProviderSessionOptions,
    run: ManagedRun,
  ): void {
    // a host's launch values never reach what the host persists
    const {
      environment: _values,
      mcpServers: _servers,
      allowTools: _tools,
      instructions: _instructions,
      ...captured
    } = providerOptions;
    run.continuationState = provider.launch?.continuation?.capture(captured);
    // Validate before a provider allocates process/socket resources. The final
    // continuation is rebuilt with authoritative native identity afterward.
    continuationFor(provider, 'pending-native-session', run);
  }

  const validateAccountUsageResult = (provider: AccountUsageProvider, value: unknown): AccountUsageFetchResult => {
    const parsed = AccountUsageFetchResultSchema.safeParse(value);
    const resultProvider = parsed.success
      ? 'snapshot' in parsed.data
        ? parsed.data.snapshot.provider
        : parsed.data.provider
      : undefined;
    if (parsed.success && resultProvider === provider.id) return parsed.data;
    report(
      new Error(
        parsed.success
          ? `account usage result provider ${JSON.stringify(resultProvider)} does not match ${JSON.stringify(provider.id)}`
          : `account usage result for ${JSON.stringify(provider.id)} failed schema validation`,
      ),
    );
    return {
      status: 'unavailable',
      provider: provider.id,
      message: `account usage fetch failed for ${provider.id}`,
      retryable: true,
    };
  };

  function actionBase(
    run: ManagedRun,
    semanticActionKey: string,
    effectiveAt?: string,
  ): Pick<
    OwnActionV2Input,
    | 'recordId'
    | 'runtimeRunId'
    | 'runtimeEpoch'
    | 'effectiveAt'
    | 'quality'
    | 'completeness'
    | 'terminalSessionId'
    | 'nativeSession'
  > {
    return {
      recordId: createOwnActionRecordId(run.identity.runtimeRunId, semanticActionKey),
      runtimeRunId: run.identity.runtimeRunId,
      runtimeEpoch: run.identity.runtimeEpoch,
      quality: 'exact',
      completeness: 'complete',
      ...(effectiveAt === undefined ? {} : { effectiveAt }),
      ...(run.terminalSessionId === undefined ? {} : { terminalSessionId: run.terminalSessionId }),
      ...(run.nativeSessionClaim === undefined ? {} : { nativeSession: { ...run.nativeSessionClaim.value } }),
    };
  }

  async function recordAction(action: OwnActionV2Input): Promise<void> {
    try {
      await options.recorder?.recordV2(action);
    } catch (error) {
      // Custom recorder implementations still cannot interrupt the process path.
      report(error);
    }
  }

  function fanOutMonitorState(state: AgentMonitorState): void {
    for (const listener of monitorStateListeners) {
      try {
        listener(state);
      } catch (error) {
        report(error);
      }
    }
  }

  function fanOutMonitorNotification(notification: MonitorNotification): void {
    for (const listener of monitorNotificationListeners) {
      try {
        listener(notification);
      } catch (error) {
        report(error);
      }
    }
  }

  function installRunMonitor(run: ManagedRun): void {
    if (run.monitor) return;
    const provider = providers.get(run.identity.providerId);
    run.monitor = new AgentMonitorService({
      runtimeRunId: run.identity.runtimeRunId,
      runtimeEpoch: run.identity.runtimeEpoch,
      providerId: run.identity.providerId,
      executionMode: provider?.executionMode ?? 'native-tui',
      observationLevel: 'terminal-only',
      allocatedAt: monitorClock.now().toISOString(),
      clock: monitorClock,
      ...(options.monitorCoalesceMs === undefined ? {} : { coalesceMs: options.monitorCoalesceMs }),
      ...(options.monitorNotificationCapacity === undefined
        ? {}
        : { notificationCapacity: options.monitorNotificationCapacity }),
      onState: fanOutMonitorState,
      onNotification: fanOutMonitorNotification,
      onError: report,
    });
  }

  function startRunMonitor(run: ManagedRun): void {
    installRunMonitor(run);
    run.monitor?.start();
  }

  function discardRunMonitor(run: ManagedRun): void {
    run.monitor?.remove();
    run.monitor = undefined;
  }

  function removeRunMonitor(run: ManagedRun): void {
    const monitor = run.monitor;
    if (!monitor) return;
    monitor.remove();
    run.monitor = undefined;
    publishMonitorRemoved(run.identity.runtimeRunId, run.identity.runtimeEpoch);
  }

  function publishMonitorRemoved(runtimeRunId: string, runtimeEpoch: number): void {
    const removal: MonitorRemoval = { runtimeEpoch };
    for (const listener of monitorRemovedListeners) {
      try {
        listener(runtimeRunId, removal);
      } catch (error) {
        report(error);
      }
    }
  }

  function rememberTerminalRunInfo(info: RuntimeRunInfo): void {
    terminalRunInfos.delete(info.runtimeRunId);
    terminalRunInfos.set(info.runtimeRunId, info);
    while (terminalRunInfos.size > MAX_TERMINAL_RUN_INFOS) {
      const oldest = terminalRunInfos.keys().next().value as string | undefined;
      if (!oldest) break;
      terminalRunInfos.delete(oldest);
    }
  }

  function removeTerminalFailure(runtimeRunId: string, rememberInfo = true): boolean {
    const retained = terminalFailuresByRunId.get(runtimeRunId);
    if (!retained) return false;
    terminalFailuresByRunId.delete(runtimeRunId);
    retained.monitor.remove();
    publishMonitorRemoved(runtimeRunId, retained.info.runtimeEpoch);
    if (rememberInfo) rememberTerminalRunInfo(retained.info);
    return true;
  }

  function retainTerminalFailure(run: ManagedRun): void {
    const monitor = run.monitor;
    if (!monitor) {
      // Allocation/preparation can fail before the canonical monitor service is
      // constructed. Release that incomplete run instead of retaining it.
      if (!terminalFailuresByRunId.has(run.identity.runtimeRunId)) releaseTerminalRun(run);
      return;
    }
    monitor.freeze();
    run.monitor = undefined;
    runs.delete(run.identity.runtimeRunId);
    terminalRunInfos.delete(run.identity.runtimeRunId);
    terminalFailuresByRunId.delete(run.identity.runtimeRunId);
    terminalFailuresByRunId.set(run.identity.runtimeRunId, { info: runInfo(run), monitor });
    while (terminalFailuresByRunId.size > terminalFailureCapacity) {
      const oldest = terminalFailuresByRunId.keys().next().value as string | undefined;
      if (!oldest) break;
      removeTerminalFailure(oldest);
    }
  }

  function releaseTerminalRun(run: ManagedRun): void {
    runs.delete(run.identity.runtimeRunId);
    rememberTerminalRunInfo(runInfo(run));
  }

  function recordRunAllocated(run: ManagedRun, completeness: 'complete' | 'partial' = 'complete'): Promise<void> {
    return recordAction({
      ...actionBase(run, 'run.allocated'),
      type: 'run.allocated',
      completeness,
      providerId: run.identity.providerId,
      operation: run.operation,
      externalRefs: run.identity.externalRefs.map((ref) => ({ ...ref })),
      ...(run.creationClaim === undefined ? {} : { creationClaim: { ...run.creationClaim } }),
    });
  }

  function recordRunStartFailure(
    run: ManagedRun,
    stage: OwnActionV2InputFor<'run.start-failed'>['stage'],
    code: string,
  ): Promise<void> {
    return recordAction({
      ...actionBase(run, `run.start-failed:${run.identity.runtimeEpoch}:${stage}:${code}`, new Date().toISOString()),
      type: 'run.start-failed',
      stage,
      code,
    });
  }

  function recordPolicyConflict(
    run: ManagedRun,
    code: string,
    policy: OwnActionV2InputFor<'policy.conflict'>['policy'],
  ): Promise<void> {
    const conflictId = randomUUID();
    return recordAction({
      ...actionBase(run, `policy-conflict:${run.identity.runtimeEpoch}:${conflictId}`, new Date().toISOString()),
      type: 'policy.conflict',
      code,
      policy,
    });
  }

  async function recordWorkspaceEvidence(run: ManagedRun, workspace: Workspace): Promise<void> {
    const baseline = workspace.baseline;
    await recordAction({
      ...actionBase(run, `workspace:${workspace.workspaceInstanceId}:allocated`, baseline.capturedAt),
      type: 'workspace.allocated',
      workspaceInstanceId: workspace.workspaceInstanceId,
      mode: workspace.mode,
      ...(workspace.branch === undefined ? {} : { branch: workspace.branch }),
      repositoryKind: baseline.repository.kind,
      ...(baseline.repository.digest === undefined ? {} : { repositoryDigest: { ...baseline.repository.digest } }),
      isolation: baseline.isolation,
      knownConcurrentClaims: baseline.knownConcurrentClaims,
    });
    await recordAction({
      ...actionBase(run, `workspace:${workspace.workspaceInstanceId}:baseline`, baseline.capturedAt),
      type: 'workspace.baseline',
      quality: baseline.quality,
      completeness: baseline.completeness,
      workspaceInstanceId: workspace.workspaceInstanceId,
      ...(workspace.initialCommit === undefined ? {} : { initialCommit: workspace.initialCommit }),
      initialDirtyFileCount: workspace.initialDirtyFiles.length,
      capturedAt: baseline.capturedAt,
      git: baseline.git,
    });
    run.monitor?.acceptWorkspace({
      kind: 'workspace',
      schemaVersion: 1,
      recordId: `workspace:${workspace.workspaceInstanceId}:topology`,
      observedAt: monitorClock.now().toISOString(),
      source: { id: 'runtime-workspace', kind: 'workspace-allocation' },
      quality: 'exact',
      completeness: 'complete',
      provisional: false,
      evidence: [{ namespace: 'workspace', id: workspace.workspaceInstanceId }],
      operation: 'upsert',
      value: {
        kind: 'environment',
        cwd: workspace.root,
        worktrees: workspace.mode === 'worktree' ? [workspace.root] : [],
      },
    });
    run.monitor?.acceptWorkspace({
      kind: 'workspace',
      schemaVersion: 1,
      recordId: `workspace:${workspace.workspaceInstanceId}:provenance-baseline`,
      observedAt: monitorClock.now().toISOString(),
      source: { id: 'runtime-workspace', kind: 'workspace-provenance' },
      quality: baseline.quality,
      completeness: baseline.completeness,
      provisional: false,
      evidence: [{ namespace: 'workspace', id: `${workspace.workspaceInstanceId}:baseline` }],
      operation: 'provenance',
      value: workspaceMonitorProvenance(workspace),
    });
  }

  function recordProcessSpawned(
    run: ManagedRun,
    terminalSessionId: string,
    processId?: number,
    restored = false,
  ): Promise<void> {
    return recordAction({
      ...actionBase(run, `process:${run.identity.runtimeEpoch}:spawned`, new Date().toISOString()),
      type: 'process.spawned',
      terminalSessionId,
      ...(processId === undefined ? {} : { processId }),
      ...(restored ? { restored: true } : {}),
    });
  }

  function recordNativeSessionCorrelation(
    run: ManagedRun,
    effectiveAt = new Date().toISOString(),
    evidence?: { namespace: string; id: string; revisionKey?: string },
  ): Promise<void> {
    const claim = run.nativeSessionClaim;
    if (!claim || run.recordedNativeSessionRevision === claim.revision) return Promise.resolve();
    const previousRecordId = run.nativeSessionRecordId;
    const semanticActionKey = `native-session:${run.identity.runtimeEpoch}:${claim.revision}`;
    const recordId = createOwnActionRecordId(run.identity.runtimeRunId, semanticActionKey);
    run.recordedNativeSessionRevision = claim.revision;
    run.nativeSessionRecordId = recordId;
    return recordAction({
      ...actionBase(run, semanticActionKey, effectiveAt),
      type: 'native-session.correlated',
      recordId,
      nativeSession: { ...claim.value },
      nativeSessionRevision: claim.revision,
      ...(evidence === undefined ? {} : { evidence: [evidence] }),
      ...(previousRecordId === undefined ? {} : { correctionOfRecordId: previousRecordId }),
    });
  }

  function processExitReason(exit: AgentProcessExit): ProcessExitReason {
    switch (exit.reason) {
      case 'completed':
      case 'user-terminated':
      case 'runtime-terminated':
      case 'signal':
      case 'crash':
      case 'spawn-failed':
      case 'workspace-failed':
        return exit.reason;
      // Ghosttea owns the terminal process and reports its more specific exit
      // vocabulary at the app/runtime boundary. Normalize those outcomes here
      // so an expected host termination never becomes an `unknown` crash.
      case 'application-terminated':
      case 'service-terminated':
        return 'runtime-terminated';
      case 'crashed':
        return 'crash';
      case 'signaled':
        return 'signal';
      default:
        if (exit.requestedTermination === 'user') return 'user-terminated';
        if (exit.requestedTermination === 'application' || exit.requestedTermination === 'service-shutdown') {
          return 'runtime-terminated';
        }
        // Some terminal hosts only report that the adopted PID disappeared.
        // A concrete signal or non-zero exit is still failure evidence; null
        // process data is not, and must remain an unclassified exit.
        if (exit.signal !== null) return 'signal';
        if (exit.exitCode !== null && exit.exitCode !== 0) return 'crash';
        return 'unknown';
    }
  }

  function allocateRun(
    request: CreateAgentSessionOptions,
    operation: RuntimeCreationOperation,
  ): { run: ManagedRun; validationError?: RuntimeIdentityError } {
    const runtimeRunId = randomUUID();
    try {
      const run: ManagedRun = {
        identity: allocateRuntimeRunIdentity({
          providerId: request.agent,
          creationRequestId: request.creationRequestId,
          externalRefs: request.externalRefs,
          runtimeRunId,
        }),
        operation,
        status: 'allocated',
      };
      runs.set(runtimeRunId, run);
      installRunMonitor(run);
      return { run };
    } catch (error) {
      if (!(error instanceof RuntimeIdentityError)) throw error;
      const run: ManagedRun = {
        identity: {
          runtimeRunId,
          runtimeEpoch: 1,
          providerId: request.agent,
          externalRefs: [],
        },
        operation,
        status: 'terminal',
        terminalOutcome: { kind: 'failed', code: error.code },
      };
      runs.set(runtimeRunId, run);
      installRunMonitor(run);
      return { run, validationError: error };
    }
  }

  function sessionFailure(
    run: ManagedRun,
    code: AgentSessionFailure['error']['code'],
    message: string,
    terminalOutcome = run.terminalOutcome,
  ): AgentSessionFailure {
    return {
      ...identityFields(run.identity),
      ...(terminalOutcome ? { terminalOutcome } : {}),
      error: { code, message },
    };
  }

  function operationFailure(
    run: ManagedRun,
    code: AgentSessionFailure['error']['code'] | PreparationFailure['error']['code'],
    message: string,
    terminalOutcome = run.terminalOutcome,
  ): AgentSessionFailure | PreparationFailure {
    return run.operation === 'create'
      ? sessionFailure(run, code as AgentSessionFailure['error']['code'], message, terminalOutcome)
      : preparationFailure(code as PreparationFailure['error']['code'], message, run, terminalOutcome);
  }

  /** Where a run's launch files live: `<root>/<runtimeRunId>`, when the host named a root and the id is one segment. */
  function stagingDirFor(runtimeRunId: string): string | undefined {
    return stagingRoot === undefined || !isStagingSegment(runtimeRunId) ? undefined : join(stagingRoot, runtimeRunId);
  }

  /**
   * Make a launching run's staging directory, 0700 and empty (the root made 0700 when absent), once the run and its
   * workspace exist and just before its provider is asked; undefined when the host named no root.
   */
  async function openStaging(run: ManagedRun): Promise<string | undefined> {
    if (stagingRoot === undefined) return undefined;
    const dir = stagingDirFor(run.identity.runtimeRunId);
    // the runtime mints a launching run's id itself
    if (dir === undefined) throw new Error(`run id cannot name a staging directory: ${run.identity.runtimeRunId}`);
    await mkdir(stagingRoot, { recursive: true, mode: 0o700 });
    // never one that already exists: a directory handed over is the run's alone, and empty
    await mkdir(dir, { mode: 0o700 });
    run.stagingDir = dir;
    return dir;
  }

  /**
   * A run marked terminal is over, and its launch files go with it. A detach marks nothing, so a released run keeps
   * them. The binding's own dispose may still be removing the files it wrote inside; both removals are forced.
   */
  async function closeStaging(run: ManagedRun): Promise<void> {
    const dir = run.stagingDir;
    if (dir === undefined) return;
    run.stagingDir = undefined;
    await rm(dir, { recursive: true, force: true }).catch(report);
  }

  async function markRunTerminal(
    run: ManagedRun,
    outcome: CreationRequestTerminalOutcome,
    retention: { deferFailureRetention?: boolean } = {},
  ): Promise<void> {
    run.status = 'terminal';
    run.terminalOutcome = outcome;
    startRunMonitor(run);
    if (outcome.kind === 'failed') {
      const current = run.monitor?.current();
      const alreadyPublishedByHostExit =
        current !== undefined &&
        !current.alive &&
        current.blockers.some(
          (blocker) =>
            blocker.id === 'run:runtime' && blocker.kind === 'failure' && blocker.failure?.code === outcome.code,
        );
      if (!alreadyPublishedByHostExit) {
        run.monitor?.updateRun('failed', {
          alive: false,
          code: outcome.code,
          detail: `Run failed: ${outcome.code}`,
          recoverable: false,
        });
      }
    } else if (run.monitor?.current().alive) {
      run.monitor.updateRun('exited', { alive: false });
    }
    const creationRequestId = run.identity.creationRequestId;
    if (creationRequestId && options.creationRegistry) {
      try {
        await options.creationRegistry.markTerminal({
          creationRequestId,
          runtimeRunId: run.identity.runtimeRunId,
          runtimeEpoch: run.identity.runtimeEpoch,
          outcome,
        });
      } catch (error) {
        report(error);
      }
    }
    // after the durable mark: a host's sweep keeps what its records still hold live
    await closeStaging(run);
    if (outcome.kind === 'failed' && !retention.deferFailureRetention) retainTerminalFailure(run);
  }

  function creationFingerprint(
    operation: RuntimeCreationOperation,
    request: PrepareAgentSessionOptions,
    externalRefs: readonly ExternalRef[],
  ): string {
    const cwd = request.cwd ?? options.defaultCwd;
    const workspace = {
      mode: request.workspace?.mode ?? 'direct',
      path: request.workspace?.path ?? cwd,
      ...(request.workspace?.baseRef === undefined ? {} : { baseRef: request.workspace.baseRef }),
      ...(request.workspace?.branchName === undefined ? {} : { branchName: request.workspace.branchName }),
      ...(request.workspace?.resumeBranch === undefined ? {} : { resumeBranch: request.workspace.resumeBranch }),
      ...(request.workspace?.resumeRoot === undefined ? {} : { resumeRoot: request.workspace.resumeRoot }),
      ...(request.workspace?.workspacesRoot === undefined ? {} : { workspacesRoot: request.workspace.workspacesRoot }),
    };
    return canonicalizeCreationFingerprint({
      operation,
      agent: request.agent,
      cwd,
      workspace,
      externalRefs,
      ...(request.resume === undefined ? {} : { resume: request.resume }),
      ...(request.title === undefined ? {} : { title: request.title }),
      ...(request.agentOptions === undefined ? {} : { agentOptions: request.agentOptions }),
      ...(request.modelSelection === undefined ? {} : { modelSelection: request.modelSelection }),
      ...pickAgentBriefing(request),
      // What a launch does with a refusal is part of what was asked.
      ...(request.briefingRefusal === undefined ? {} : { briefingRefusal: request.briefingRefusal }),
      // Two requests that differ only by account are different runs.
      ...(request.profile === undefined ? {} : { profile: request.profile }),
      ...(request.profileSet === undefined ? {} : { profileSet: request.profileSet }),
    });
  }

  function runFromClaim(
    request: CreateAgentSessionOptions,
    claim: CreationRequestClaim,
    compatiblePayload = true,
  ): ManagedRun {
    const current = runs.get(claim.runtimeRunId);
    if (current) {
      current.creationClaim ??= { ...claim.ref };
      return current;
    }
    const retainedFailure = terminalFailuresByRunId.get(claim.runtimeRunId);
    if (retainedFailure) {
      return {
        identity: {
          runtimeRunId: retainedFailure.info.runtimeRunId,
          runtimeEpoch: retainedFailure.info.runtimeEpoch,
          providerId: retainedFailure.info.agent,
          creationRequestId: request.creationRequestId,
          externalRefs: retainedFailure.info.externalRefs.map((ref) => ({ ...ref })),
        },
        operation: retainedFailure.info.operation,
        status: 'terminal',
        terminalSessionId: retainedFailure.info.terminalSessionId,
        terminalOutcome: retainedFailure.info.terminalOutcome,
        creationClaim: { ...claim.ref },
        monitor: retainedFailure.monitor,
      };
    }
    const run: ManagedRun = {
      identity: compatiblePayload
        ? allocateRuntimeRunIdentity({
            providerId: request.agent,
            creationRequestId: request.creationRequestId,
            externalRefs: request.externalRefs,
            runtimeRunId: claim.runtimeRunId,
            runtimeEpoch: claim.runtimeEpoch,
          })
        : {
            runtimeRunId: claim.runtimeRunId,
            runtimeEpoch: claim.runtimeEpoch,
            providerId: 'unknown',
            externalRefs: [],
          },
      operation: claim.operation,
      status: claim.state === 'terminal' ? 'terminal' : 'allocated',
      creationClaim: { ...claim.ref },
      ...(claim.terminalOutcome ? { terminalOutcome: claim.terminalOutcome } : {}),
    };
    if (compatiblePayload) {
      if (claim.state !== 'terminal' || claim.terminalOutcome?.kind === 'failed') {
        runs.set(run.identity.runtimeRunId, run);
        installRunMonitor(run);
        startRunMonitor(run);
      }
      if (claim.terminalOutcome?.kind === 'failed') {
        run.monitor?.updateRun('failed', {
          alive: false,
          code: claim.terminalOutcome.code,
          detail: `Run failed: ${claim.terminalOutcome.code}`,
          recoverable: false,
        });
        retainTerminalFailure(run);
      } else if (claim.state === 'terminal') {
        rememberTerminalRunInfo(runInfo(run));
      }
    }
    return run;
  }

  function terminalClaimFailure(run: ManagedRun): AgentSessionFailure | PreparationFailure {
    return operationFailure(
      run,
      'CREATION_REQUEST_TERMINAL',
      `creation request already reached a terminal outcome for run ${run.identity.runtimeRunId}`,
      run.terminalOutcome,
    );
  }

  function beginCreation<T extends CreateAgentSessionResult | PrepareAgentSessionResult>(
    operation: RuntimeCreationOperation,
    request: PrepareAgentSessionOptions,
    execute: (run: ManagedRun, request: PrepareAgentSessionOptions) => Promise<T>,
  ): Promise<T> {
    let launchFailure: ReturnType<typeof providerError> | undefined;
    const original = request;
    const briefingAsked = AGENT_BRIEFING_FIELDS.filter((field) => request[field] !== undefined);
    let briefingWithheld: readonly AgentBriefingWithheld[] = [];
    try {
      const provider = providers.get(request.agent);
      // Snapshot the briefing synchronously: a caller cannot change it while allocation, model discovery or
      // workspace acquisition is pending, nor can an adapter mutate the caller's server/environment records.
      if (provider) {
        const settled = settleAgentBriefing(
          request,
          provider.descriptor.briefing,
          provider.descriptor.label,
          request.briefingRefusal,
        );
        request = withAgentBriefing(request, settled.briefing);
        briefingWithheld = settled.withheld;
      }
      if (defaultedSpawns.has(original)) defaultedSpawns.add(request);
      if (restoredResumes.has(original)) restoredResumes.add(request);
      const attributed = attributedAccounts.get(original);
      if (attributed !== undefined) attributedAccounts.set(request, attributed);
    } catch (error) {
      launchFailure = providerError(error, request.agent, 'Invalid per-run briefing.');
    }
    // Idempotency tracks only requests with creationRequestId. Shutdown must
    // also wait for anonymous requests, including workspace/provider awaits.
    const promise = Promise.resolve().then(() =>
      executeCreation(
        operation,
        request,
        (run) => {
          run.briefingAsked = briefingAsked;
          run.briefingWithheld = briefingWithheld;
          return execute(run, request);
        },
        launchFailure,
      ),
    );
    pendingCreations.add(promise);
    const clear = () => pendingCreations.delete(promise);
    promise.then(clear, clear);
    return promise;
  }

  function executeCreation<T extends CreateAgentSessionResult | PrepareAgentSessionResult>(
    operation: RuntimeCreationOperation,
    request: CreateAgentSessionOptions,
    execute: (run: ManagedRun) => Promise<T>,
    launchFailure?: ReturnType<typeof providerError>,
  ): Promise<T> {
    const accepted = allocateRun(request, operation);
    const proposedRun = accepted.run;
    if (accepted.validationError) {
      const failure = operationFailure(
        proposedRun,
        accepted.validationError.code,
        accepted.validationError.message,
      ) as T;
      proposedRun.result = failure;
      return (async () => {
        await markRunTerminal(proposedRun, { kind: 'failed', code: accepted.validationError!.code });
        await recordRunAllocated(proposedRun, 'partial');
        await recordRunStartFailure(proposedRun, 'validation', accepted.validationError!.code);
        return failure;
      })();
    }

    if (launchFailure) {
      const failure = {
        ...operationFailure(proposedRun, launchFailure.code, launchFailure.message),
        error: launchFailure,
      } as T;
      proposedRun.result = failure;
      return (async () => {
        await markRunTerminal(proposedRun, { kind: 'failed', code: launchFailure.code });
        await recordRunAllocated(proposedRun, 'partial');
        await recordRunStartFailure(proposedRun, 'validation', launchFailure.code);
        return failure;
      })();
    }

    const creationRequestId = proposedRun.identity.creationRequestId;
    if (!creationRequestId) {
      startRunMonitor(proposedRun);
      const promise = (async () => {
        await recordRunAllocated(proposedRun);
        return execute(proposedRun);
      })();
      promise.then((result) => (proposedRun.result = result), report);
      return promise;
    }

    let canonicalFingerprint: string;
    try {
      canonicalFingerprint = creationFingerprint(operation, request, proposedRun.identity.externalRefs);
    } catch (error) {
      if (!(error instanceof RuntimeIdentityError)) throw error;
      proposedRun.status = 'terminal';
      proposedRun.terminalOutcome = { kind: 'failed', code: error.code };
      const failure = operationFailure(proposedRun, error.code, error.message) as T;
      proposedRun.result = failure;
      return (async () => {
        await markRunTerminal(proposedRun, { kind: 'failed', code: error.code });
        await recordRunAllocated(proposedRun, 'partial');
        await recordRunStartFailure(proposedRun, 'validation', error.code);
        return failure;
      })();
    }

    const inflight = inflightCreations.get(creationRequestId);
    if (inflight) {
      runs.delete(proposedRun.identity.runtimeRunId);
      discardRunMonitor(proposedRun);
      if (inflight.operation !== operation || inflight.canonicalFingerprint !== canonicalFingerprint) {
        const failure = operationFailure(
          inflight.run,
          'CREATION_REQUEST_CONFLICT',
          `creationRequestId is already bound to a different request: ${creationRequestId}`,
        ) as T;
        return (async () => {
          await recordPolicyConflict(inflight.run, 'CREATION_REQUEST_CONFLICT', 'runtime-identity');
          return failure;
        })();
      }
      return inflight.promise as Promise<T>;
    }

    const promise = (async (): Promise<T> => {
      if (!options.creationRegistry) {
        await markRunTerminal(proposedRun, { kind: 'failed', code: 'CREATION_CLAIM_STORE_UNAVAILABLE' });
        await recordRunAllocated(proposedRun, 'partial');
        await recordRunStartFailure(proposedRun, 'binding', 'CREATION_CLAIM_STORE_UNAVAILABLE');
        return operationFailure(
          proposedRun,
          'CREATION_CLAIM_STORE_UNAVAILABLE',
          'creationRequestId requires an available durable creation registry',
        ) as T;
      }

      let claimResult;
      try {
        claimResult = await options.creationRegistry.claim({
          creationRequestId,
          canonicalFingerprint,
          proposedRuntimeRunId: proposedRun.identity.runtimeRunId,
          operation,
        });
      } catch (error) {
        await markRunTerminal(proposedRun, { kind: 'failed', code: 'CREATION_CLAIM_STORE_UNAVAILABLE' });
        report(error);
        await recordRunAllocated(proposedRun, 'partial');
        await recordRunStartFailure(proposedRun, 'binding', 'CREATION_CLAIM_STORE_UNAVAILABLE');
        return operationFailure(
          proposedRun,
          'CREATION_CLAIM_STORE_UNAVAILABLE',
          'durable creation request allocation failed before workspace or process creation',
        ) as T;
      }

      if (claimResult.status === 'conflict') {
        runs.delete(proposedRun.identity.runtimeRunId);
        discardRunMonitor(proposedRun);
        const claimedRun = runFromClaim(request, claimResult.claim, false);
        await recordPolicyConflict(claimedRun, 'CREATION_REQUEST_CONFLICT', 'runtime-identity');
        return operationFailure(
          claimedRun,
          'CREATION_REQUEST_CONFLICT',
          `creationRequestId is already bound to a different request: ${creationRequestId}`,
        ) as T;
      }

      if (claimResult.status === 'existing') {
        runs.delete(proposedRun.identity.runtimeRunId);
        discardRunMonitor(proposedRun);
        const claimedRun = runFromClaim(request, claimResult.claim);
        if (claimedRun.status === 'terminal') return terminalClaimFailure(claimedRun) as T;
        if (claimedRun.result) return claimedRun.result as T;
        return operationFailure(
          claimedRun,
          'CREATION_REQUEST_RECOVERY_REQUIRED',
          `run ${claimedRun.identity.runtimeRunId} is allocated but is not restored in this runtime host`,
        ) as T;
      }

      proposedRun.creationClaim = { ...claimResult.claim.ref };
      startRunMonitor(proposedRun);
      await recordRunAllocated(proposedRun);
      const result = await execute(proposedRun);
      proposedRun.result = result;
      return result;
    })();

    const entry: InflightCreation = { operation, canonicalFingerprint, run: proposedRun, promise };
    inflightCreations.set(creationRequestId, entry);
    const clear = () => {
      if (inflightCreations.get(creationRequestId) === entry) inflightCreations.delete(creationRequestId);
    };
    promise.then(clear, clear);
    return promise;
  }

  const providerAccountUsageUnsubs = [...providers.values()]
    .map((provider) => {
      const service = provider.accountUsage;
      if (!service?.subscribe) return undefined;
      const descriptor = accountUsageProvidersById.get(provider.descriptor.id)!;
      return service.subscribe((candidate) => {
        if (disposed) return;
        const result = validateAccountUsageResult(descriptor, candidate);
        for (const listener of accountUsageListeners) {
          try {
            listener(descriptor, result);
          } catch (error) {
            report(error);
          }
        }
      });
    })
    .filter((unsubscribe): unsubscribe is () => void => unsubscribe !== undefined);

  function rememberTombstone(preparationId: string, tombstone: PreparationTombstone): void {
    preparationTombstones.set(preparationId, tombstone);
    if (preparationTombstones.size > 1_024) {
      const oldest = preparationTombstones.keys().next().value as string | undefined;
      if (oldest) preparationTombstones.delete(oldest);
    }
  }

  async function cleanupWorkspace(workspace: Workspace): Promise<{
    retained: boolean;
    cleanupOutcome: WorkspaceCleanupOutcomeV2;
    reason?: string;
  }> {
    if (workspace.mode !== 'worktree' && workspace.mode !== 'copy') {
      return { retained: false, cleanupOutcome: 'not-applicable' };
    }
    let retained = false;
    let reason: string | undefined;
    try {
      await workspace.destroy();
      return { retained, cleanupOutcome: 'removed' };
    } catch (error) {
      if (error instanceof WorkspaceError && error.code === 'WORKSPACE_DIRTY') {
        retained = true;
        reason = error.message;
        return { retained, cleanupOutcome: 'retained-dirty', reason };
      }
      report(error);
      return { retained: true, cleanupOutcome: 'failed', reason: 'workspace cleanup failed' };
    }
  }

  function triggerForExit(reason: ProcessExitReason | undefined): WorkspaceFinalizationTriggerV2 {
    if (reason === undefined) return 'runtime-disposal';
    if (reason === 'completed') return 'clean-exit';
    if (reason === 'unknown') return 'unclassified-exit';
    if (reason === 'user-terminated' || reason === 'runtime-terminated') return 'cancellation';
    return 'crash';
  }

  function finalizeWorkspace(
    run: ManagedRun,
    lease: WorkspaceLease,
    trigger: WorkspaceFinalizationTriggerV2,
  ): Promise<RuntimeWorkspaceFinalization> {
    const existing = workspaceFinalizations.get(lease.workspace);
    if (existing) return existing;
    const { workspace } = lease;
    const finalization = (async (): Promise<RuntimeWorkspaceFinalization> => {
      let metadata: WorkspaceSessionMetadata | undefined;
      try {
        metadata = await workspace.finalize({ knownConcurrentClaims: lease.currentConcurrentClaims() });
      } catch (error) {
        report(error);
        const cleanup = await cleanupWorkspace(workspace);
        const failedAt = new Date().toISOString();
        const failureCode = error instanceof WorkspaceError ? error.code : 'WORKSPACE_FINALIZE_FAILED';
        run.monitor?.acceptWorkspace({
          kind: 'workspace',
          schemaVersion: 1,
          recordId: `workspace:${workspace.workspaceInstanceId}:provenance-finalization-failed`,
          observedAt: failedAt,
          source: { id: 'runtime-workspace', kind: 'workspace-provenance' },
          quality: 'unknown',
          completeness: 'unavailable',
          provisional: false,
          evidence: [{ namespace: 'workspace', id: `${workspace.workspaceInstanceId}:finalization-failed` }],
          operation: 'provenance',
          value: failedWorkspaceMonitorProvenance(workspace, failedAt, failureCode, cleanup),
        });
        await recordAction({
          ...actionBase(run, `workspace:${workspace.workspaceInstanceId}:finalization-failed`, failedAt),
          type: 'workspace.finalization-failed',
          quality: 'unknown',
          completeness: 'unavailable',
          workspaceInstanceId: workspace.workspaceInstanceId,
          code: failureCode,
          outcome: 'failed',
          trigger,
          cleanupOutcome: cleanup.cleanupOutcome,
          retained: cleanup.retained,
        });
        return cleanup;
      } finally {
        // The cooperative lease covers the final Git observation and cleanup boundary.
        if (metadata === undefined) lease.releaseClaim();
      }

      const cleanup = await cleanupWorkspace(workspace);
      const provenance = metadata.provenance;
      const outcome =
        cleanup.cleanupOutcome === 'failed' && provenance.outcome === 'complete'
          ? ('partial' as const)
          : provenance.outcome === 'failed'
            ? ('unavailable' as const)
            : provenance.outcome;
      const completeness =
        cleanup.cleanupOutcome === 'failed' && provenance.completeness === 'complete'
          ? ('partial' as const)
          : provenance.completeness;
      const quality =
        cleanup.cleanupOutcome === 'failed' && (provenance.quality === 'strong' || provenance.quality === 'exact')
          ? ('derived' as const)
          : provenance.quality;
      run.monitor?.acceptWorkspace({
        kind: 'workspace',
        schemaVersion: 1,
        recordId: `workspace:${workspace.workspaceInstanceId}:provenance-finalized`,
        observedAt: provenance.finalizedAt,
        source: { id: 'runtime-workspace', kind: 'workspace-provenance' },
        quality,
        completeness,
        provisional: false,
        evidence: [{ namespace: 'workspace', id: `${workspace.workspaceInstanceId}:finalized` }],
        operation: 'provenance',
        value: workspaceMonitorProvenance(workspace, { ...provenance, outcome, quality, completeness }, cleanup),
      });
      try {
        await recordAction({
          ...actionBase(run, `workspace:${workspace.workspaceInstanceId}:finalized`, provenance.finalizedAt),
          type: 'workspace.finalized',
          quality,
          completeness,
          workspaceInstanceId: workspace.workspaceInstanceId,
          ...(metadata.initialCommit === undefined ? {} : { initialCommit: metadata.initialCommit }),
          ...(metadata.finalCommit === undefined ? {} : { finalCommit: metadata.finalCommit }),
          filesTouchedCount: provenance.changes.filesTouchedCount,
          insertions: provenance.changes.insertions,
          deletions: provenance.changes.deletions,
          retained: cleanup.retained,
          outcome,
          trigger,
          cleanupOutcome: cleanup.cleanupOutcome,
          git: provenance.git,
          reachableCommits: provenance.reachableCommits,
          ...(provenance.changes.filesFingerprint === undefined
            ? {}
            : { filesFingerprint: { ...provenance.changes.filesFingerprint } }),
          interference: provenance.interference.map((entry) => ({ ...entry })),
          knownConcurrentClaims: provenance.knownConcurrentClaims,
        });
        return { metadata, ...cleanup };
      } finally {
        lease.releaseClaim();
      }
    })();
    workspaceFinalizations.set(workspace, finalization);
    return finalization;
  }

  async function closeManaged(
    managed: ManagedSession,
    exit?: AgentProcessExit,
    mode: { detach?: boolean | undefined } = {},
  ): Promise<AgentWorkspaceFinal | undefined> {
    if (sessionsByTerminalId.get(managed.info.terminalSessionId) !== managed) return undefined;
    if (mode.detach) {
      // The HOST is leaving; the process, its terminal and its workspace are
      // not (stable ingress). Nothing is marked terminal, nothing is
      // finalized, no exit is dispatched or recorded: the durable claim stays
      // allocated for the host that re-attaches, the adapter's observation is
      // released, and the workspace lease is merely dropped here.
      sessionsByTerminalId.delete(managed.info.terminalSessionId);
      if (sessionsByRunId.get(managed.run.identity.runtimeRunId) === managed) {
        sessionsByRunId.delete(managed.run.identity.runtimeRunId);
      }
      managed.unsubscribe();
      managed.gitObserver?.stop();
      // RELEASED, not closed: the binding keeps every file the running
      // process depends on (its staged settings and hook forwarders) and
      // lets in-flight posts drain; only the host's listeners and tails go.
      await managed.agentController.dispose({ release: true }).catch(report);
      managed.releaseClaim();
      removeRunMonitor(managed.run);
      releaseTerminalRun(managed.run);
      return undefined;
    }
    const normalizedExitReason = exit ? processExitReason(exit) : undefined;
    if (exit) {
      managed.dispatch(
        {
          type: 'process:exited',
          ...(exit.exitCode === null ? {} : { exitCode: exit.exitCode }),
          ...(exit.signal === null ? {} : { signal: exit.signal }),
          reason: normalizedExitReason!,
        },
        'runtime',
        'authoritative',
      );
    }
    sessionsByTerminalId.delete(managed.info.terminalSessionId);
    if (sessionsByRunId.get(managed.run.identity.runtimeRunId) === managed) {
      sessionsByRunId.delete(managed.run.identity.runtimeRunId);
    }
    if (managed.preparationId) {
      preparations.delete(managed.preparationId);
      rememberTombstone(managed.preparationId, { kind: 'cancelled', run: managed.run });
    }
    managed.unsubscribe();
    managed.gitObserver?.stop();
    const terminalOutcome: CreationRequestTerminalOutcome = !exit
      ? { kind: 'closed', reason: 'runtime-disposed' }
      : normalizedExitReason === 'completed'
        ? { kind: 'closed', reason: 'process-exit' }
        : normalizedExitReason === 'unknown'
          ? { kind: 'closed', reason: 'unclassified-process-exit' }
          : normalizedExitReason === 'user-terminated' || normalizedExitReason === 'runtime-terminated'
            ? { kind: 'cancelled' }
            : { kind: 'failed', code: normalizedExitReason ?? 'unknown' };
    const terminalClaim = markRunTerminal(managed.run, terminalOutcome, {
      deferFailureRetention: terminalOutcome.kind === 'failed',
    });

    if (exit) {
      await recordAction({
        ...actionBase(managed.run, `process:${managed.run.identity.runtimeEpoch}:exited`, new Date().toISOString()),
        type: 'process.exited',
        terminalSessionId: managed.info.terminalSessionId,
        exitCode: exit.exitCode,
        signal: exit.signal,
        reason: normalizedExitReason!,
      });
    }

    await managed.agentController.dispose().catch(report);
    await terminalClaim;
    let final: AgentWorkspaceFinal | undefined;
    try {
      const finalized = await finalizeWorkspace(managed.run, managed, triggerForExit(normalizedExitReason));
      if (finalized.metadata) {
        final = {
          runtimeRunId: managed.run.identity.runtimeRunId,
          runtimeEpoch: managed.run.identity.runtimeEpoch,
          terminalSessionId: managed.info.terminalSessionId,
          runtimeSessionId: managed.info.terminalSessionId,
          metadata: finalized.metadata,
          retained: finalized.retained,
          ...(finalized.reason === undefined ? {} : { reason: finalized.reason }),
        };
      }
    } finally {
      if (terminalOutcome.kind === 'failed') {
        retainTerminalFailure(managed.run);
      } else {
        removeRunMonitor(managed.run);
        releaseTerminalRun(managed.run);
      }
    }
    return final;
  }

  function reserveClaim(
    identity: string,
    mode: WorkspaceMode,
  ): Pick<WorkspaceLease, 'releaseClaim' | 'currentConcurrentClaims'> {
    if (mode !== 'direct' && mode !== 'exclusive') {
      return { releaseClaim: () => undefined, currentConcurrentClaims: () => 0 };
    }
    const active = claims.get(identity);
    const conflict =
      mode === 'exclusive' ? active && active.size > 0 : active && [...active.values()].includes('exclusive');
    if (conflict) {
      const description =
        mode === 'exclusive' ? 'another direct or exclusive agent is active' : 'an exclusive agent is active';
      throw new WorkspaceError('WORKSPACE_CONFLICT', `cannot start ${mode} agent on ${identity}: ${description}`);
    }

    const token = Symbol(mode);
    const entries = active ?? new Map<symbol, 'direct' | 'exclusive'>();
    entries.set(token, mode);
    claims.set(identity, entries);
    let released = false;
    return {
      currentConcurrentClaims: () => {
        const current = claims.get(identity);
        return Math.max(0, (current?.size ?? 0) - (current?.has(token) ? 1 : 0));
      },
      releaseClaim: () => {
        if (released) return;
        released = true;
        const current = claims.get(identity);
        current?.delete(token);
        if (current?.size === 0) claims.delete(identity);
      },
    };
  }

  async function acquireWorkspace(
    request: CreateAgentSessionOptions,
    run: ManagedRun,
  ): Promise<WorkspaceLease | WorkspaceLeaseFailure> {
    const cwd = request.cwd ?? options.defaultCwd;
    const workspaceRequest: WorkspaceRequest = {
      mode: request.workspace?.mode ?? 'direct',
      path: request.workspace?.path ?? cwd,
      baseRef: request.workspace?.baseRef,
      branchName: request.workspace?.branchName,
      resumeBranch: request.workspace?.resumeBranch,
      resumeRoot: request.workspace?.resumeRoot,
      workspacesRoot: request.workspace?.workspacesRoot,
    };

    let claim: Pick<WorkspaceLease, 'releaseClaim' | 'currentConcurrentClaims'> = {
      releaseClaim: () => undefined,
      currentConcurrentClaims: () => 0,
    };
    try {
      if (workspaceRequest.mode === 'direct' || workspaceRequest.mode === 'exclusive') {
        claim = reserveClaim(await workspaceIdentity(workspaceRequest.path), workspaceRequest.mode);
      }
    } catch (err) {
      if (!(err instanceof WorkspaceError)) throw err;
      if (err.code === 'WORKSPACE_CONFLICT') {
        await recordPolicyConflict(run, err.code, 'workspace-isolation');
      }
      return { error: { code: err.code, message: err.message } };
    }

    try {
      workspaceRequest.provenance = {
        knownConcurrentClaims: claim.currentConcurrentClaims(),
        ...(options.recorder
          ? {
              keyedDigest: (domain, canonicalValue) =>
                options.recorder!.keyedDigest(`workspace:${domain}`, canonicalValue),
            }
          : {}),
      };
      const workspace = await createWorkspace(workspaceRequest);
      await recordWorkspaceEvidence(run, workspace);
      return { workspace, ...claim };
    } catch (err) {
      claim.releaseClaim();
      if (err instanceof WorkspaceError) return { error: { code: err.code, message: err.message } };
      throw err;
    }
  }

  async function submitManagedPrompt(managed: ManagedSession, submission: PromptSubmission): Promise<PromptReceipt> {
    const injectionId = randomUUID();
    const receipt = await managed.session.services.prompt.submit(submission);
    managed.run.monitor?.recordPromptReceipt(injectionId, monitorClock.now().toISOString());
    try {
      await options.recorder?.recordInjection({
        ...actionBase(managed.run, `injection:${injectionId}`, new Date().toISOString()),
        type: 'injection.receipt',
        injectionId,
        prompt: submission.text,
        outcome: receipt.status,
        ...(receipt.status === 'confirmed'
          ? receipt.turnId === undefined
            ? {}
            : { turnId: receipt.turnId }
          : { reasonPresent: receipt.reason.length > 0 }),
      });
    } catch (error) {
      report(error);
    }
    return receipt;
  }

  function manageSession(
    provider: AgentProvider,
    session: AgentAdapterBinding,
    lease: WorkspaceLease,
    run: ManagedRun,
    extras: { preparationId?: string | undefined; processId?: number | undefined; restored?: boolean | undefined } = {},
  ): AgentSessionInfo {
    if (sessionsByTerminalId.has(session.runtimeSessionId)) {
      throw new Error(`terminal already has an active agent session: ${session.runtimeSessionId}`);
    }
    if (sessionsByRunId.has(run.identity.runtimeRunId)) {
      throw new Error(`runtime run already has an active agent session: ${run.identity.runtimeRunId}`);
    }
    const initialNativeClaim =
      run.nativeSessionClaim ?? createNativeSessionClaim(provider.descriptor.id, session.sessionId, 'observed');
    run.nativeSessionClaim = initialNativeClaim;
    run.terminalSessionId = session.runtimeSessionId;
    run.status = 'active';
    run.durableRecordSeen = session.durableRecordSeen?.bind(session);
    // an adopted or restored run reads the word of the binding it now holds, never an earlier one's
    run.nativeSessionProvisional = session.nativeSessionProvisional?.bind(session);
    const info: AgentSessionInfo = {
      provider: cloneProviderDescriptor(provider.descriptor),
      agent: provider.descriptor.id,
      ...identityFields(run.identity),
      terminalSessionId: session.runtimeSessionId,
      nativeSession: { ...initialNativeClaim.value },
      nativeSessionRevision: initialNativeClaim.revision,
      continuation: continuationFor(provider, initialNativeClaim.value.id, run),
      sessionId: session.sessionId,
      runtimeSessionId: session.runtimeSessionId,
      workspace: workspaceInfo(lease.workspace),
    };
    if (extras.preparationId !== undefined) info.preparationId = extras.preparationId;
    if (extras.processId !== undefined) info.processId = extras.processId;
    if (run.profileId !== undefined) info.profileId = run.profileId;
    if (run.profileSetId !== undefined) info.profileSetId = run.profileSetId;
    const briefingReceipt = agentBriefingReceipt(run.briefingAsked ?? [], run.briefingWithheld ?? []);
    if (briefingReceipt) info.briefing = briefingReceipt;
    if (!run.monitor) throw new Error(`runtime monitor was not installed for run ${run.identity.runtimeRunId}`);
    let managed: ManagedSession | undefined;
    const agentController = createAgentController({
      adapter: session,
      info,
      monitor: run.monitor,
      submitPrompt: (submission) =>
        managed
          ? submitManagedPrompt(managed, submission)
          : Promise.resolve({ status: 'rejected', reason: 'agent session is not ready' }),
      onListenerError: report,
    });
    const agent = agentController.agent;
    void recordProcessSpawned(run, session.runtimeSessionId, extras.processId, extras.restored);
    void recordNativeSessionCorrelation(run);
    run.monitor?.updateSessionMetadata({
      executionMode: provider.executionMode ?? 'native-tui',
      observationLevel: session.observationLevel(),
      terminalSessionId: session.runtimeSessionId,
    });
    run.monitor?.updateRun(activeMonitorLifecycle(agent.lifecycle), {
      alive: true,
      nativeSession: initialNativeClaim.value,
    });
    let deliverySequence = 0;
    const seenSourceEventIds = new Set<string>();
    let gitObserver: GitStateObserver | undefined;

    const updateNativeSession = (
      nativeSessionId: string,
      effectiveAt: string,
      evidence?: { namespace: string; id: string; revisionKey?: string },
    ): void => {
      const current = run.nativeSessionClaim!;
      const next = reviseNativeSessionClaim(current, {
        namespace: provider.descriptor.id,
        id: nativeSessionId,
        basis: 'observed',
        quality: 'exact',
      });
      if (next === current) return;
      run.nativeSessionClaim = next;
      info.nativeSession = { ...next.value };
      info.nativeSessionRevision = next.revision;
      info.continuation = continuationFor(provider, next.value.id, run);
      info.sessionId = next.value.id;
      run.monitor?.updateRun(activeMonitorLifecycle(agent.lifecycle), { alive: true, nativeSession: next.value });
      void recordNativeSessionCorrelation(run, effectiveAt, evidence);
    };

    const dispatch = (
      event: AgentEvent,
      source: AgentEventSource,
      confidence: AgentEventConfidence,
      nativeEvent?: unknown,
      upstream?: AgentEventEnvelope | AdapterEventCandidate,
      reduceIntoState = true,
      hostProcessEvidence = false,
    ): void => {
      if (event.type === 'usage:tokens-used' && (upstream?.replay || !liveUsageOrigin(source))) return;
      const sourceEventRef =
        upstream?.sourceEventRef ??
        (upstream?.eventId ? { namespace: provider.descriptor.id, eventId: upstream.eventId } : undefined);
      const eventId = sourceEventRef ? sourceDerivedEventId(run.identity.runtimeRunId, sourceEventRef) : randomUUID();
      if (sourceEventRef) {
        if (seenSourceEventIds.has(eventId)) return;
        seenSourceEventIds.add(eventId);
        while (seenSourceEventIds.size > MAX_SOURCE_EVENT_IDENTITIES) {
          const oldest = seenSourceEventIds.values().next().value as string | undefined;
          if (oldest === undefined) break;
          seenSourceEventIds.delete(oldest);
        }
      }
      const envelope: RuntimeAgentEventEnvelope = {
        eventId,
        type: agentEventType(event),
        category: agentEventCategory(event),
        runtimeRunId: run.identity.runtimeRunId,
        runtimeEpoch: run.identity.runtimeEpoch,
        sequence: ++deliverySequence,
        sessionId: upstream?.sessionId || info.sessionId,
        ...(upstream?.nativeSessionId === undefined ? {} : { nativeSessionId: upstream.nativeSessionId }),
        ...(upstream?.promptId === undefined ? {} : { promptId: upstream.promptId }),
        ...(upstream?.turnId === undefined ? {} : { turnId: upstream.turnId }),
        ...(upstream?.agentId === undefined ? {} : { agentId: upstream.agentId }),
        ...(upstream?.agentType === undefined ? {} : { agentType: upstream.agentType }),
        ...(upstream?.actorKey === undefined ? {} : { actorKey: upstream.actorKey }),
        ...(upstream?.actorRole === undefined ? {} : { actorRole: upstream.actorRole }),
        ...(upstream?.providerVersion === undefined ? {} : { providerVersion: upstream.providerVersion }),
        ...(sourceEventRef === undefined ? {} : { sourceEventRef }),
        timestamp: upstream?.timestamp ?? new Date().toISOString(),
        monotonicTime: upstream?.monotonicTime ?? performance.now(),
        source,
        confidence,
        ...(upstream?.replay ? { replay: true } : {}),
        event,
        ...(nativeEvent !== undefined ? { nativeEvent } : {}),
      };
      const nativeSessionId =
        envelope.nativeSessionId ??
        (envelope.event.type === 'session:started' ? envelope.event.nativeSessionId : undefined);
      if (nativeSessionId) {
        updateNativeSession(
          nativeSessionId,
          envelope.timestamp,
          sourceEventRef === undefined
            ? undefined
            : {
                namespace: sourceEventRef.namespace,
                id: sourceEventRef.eventId,
                ...(sourceEventRef.revisionKey === undefined ? {} : { revisionKey: sourceEventRef.revisionKey }),
              },
        );
      }
      // RA-D7: the adapter says it has seen the durable record before it publishes what it read
      // there, so the continuation turns resumable with the first such event, under the same id.
      // Likewise a provisional mark goes with the first event after the binding stops saying so,
      // whether or not that event moved the claim (a payload id is read only from session:started,
      // so a session:forked never moves it)
      if (
        (info.continuation.resumable === false && run.durableRecordSeen?.() !== false) ||
        (info.continuation.provisional === true && run.nativeSessionProvisional?.() !== true)
      ) {
        info.continuation = continuationFor(provider, run.nativeSessionClaim!.value.id, run);
      }
      // accept() hands back the uncopied states on either side of the event (the reducer never mutates in place);
      // the application getter `agent.state` would deep-copy the whole session per event to read one cwd.
      if (!isCanonicalApplicationEvent(session, envelope)) {
        const { previousState, state } = agentController.accept(envelope, {
          projectMonitor: false,
          projectState: reduceIntoState,
          publish: false,
        });
        const currentCwd = state.environment.currentCwd?.value;
        if (currentCwd && currentCwd !== previousState.environment.currentCwd?.value) gitObserver?.setCwd(currentCwd);
        return;
      }
      const { previousState, state } = agentController.accept(envelope, {
        projectState: reduceIntoState,
        hostProcessEvidence,
      });
      const currentCwd = state.environment.currentCwd?.value;
      if (currentCwd && currentCwd !== previousState.environment.currentCwd?.value) gitObserver?.setCwd(currentCwd);
      for (const listener of listeners) {
        try {
          listener(info.terminalSessionId, envelope);
        } catch {
          // Listener faults stay out of the observation pipeline.
        }
      }
    };

    managed = {
      session,
      agent,
      agentController,
      run,
      info,
      workspace: lease.workspace,
      unsubscribe: () => undefined,
      releaseClaim: lease.releaseClaim,
      currentConcurrentClaims: lease.currentConcurrentClaims,
      preparationId: extras.preparationId,
      dispatch: (event, source, confidence, nativeEvent) =>
        dispatch(event, source, confidence, nativeEvent, undefined, true, true),
    };
    sessionsByRunId.set(run.identity.runtimeRunId, managed);
    sessionsByTerminalId.set(info.terminalSessionId, managed);
    try {
      const updateAdapterMetadata = (): void => {
        run.monitor?.updateSessionMetadata({
          executionMode: provider.executionMode ?? 'native-tui',
          observationLevel: session.observationLevel(),
          terminalSessionId: session.runtimeSessionId,
        });
      };
      const acceptCandidate = (candidate: AdapterEventCandidate): void => {
        updateAdapterMetadata();
        const parsedCandidate = AdapterEventCandidateSchema.safeParse(candidate);
        if (!parsedCandidate.success) {
          report(new Error(`Adapter emitted invalid candidate metadata: ${parsedCandidate.error.message}`));
          return;
        }
        if (!isAgentEventType(parsedCandidate.data.type)) {
          report(new Error(`Adapter emitted an unregistered event route: ${String(candidate.type)}`));
          return;
        }
        const parsed = safeParseAgentEvent(parsedCandidate.data.type, parsedCandidate.data.event);
        if (!parsed.success) {
          report(new Error(`Adapter emitted invalid ${parsedCandidate.data.type}: ${parsed.error.message}`));
          return;
        }
        dispatch(
          parsed.data,
          parsedCandidate.data.source,
          parsedCandidate.data.confidence,
          parsedCandidate.data.nativeEvent,
          parsedCandidate.data as AdapterEventCandidate,
          true,
        );
      };

      managed.unsubscribe = session.events.onCandidate(acceptCandidate);
    } catch (error) {
      sessionsByRunId.delete(run.identity.runtimeRunId);
      sessionsByTerminalId.delete(info.terminalSessionId);
      throw error;
    }

    if (!agent.state.environment.currentCwd) {
      dispatch({ type: 'environment:updated', currentCwd: lease.workspace.root }, 'runtime', 'derived');
    }
    gitObserver = gitObservers.observe({
      cwd: agent.state.environment.currentCwd?.value ?? lease.workspace.root,
      onChange: (git) => dispatch({ type: 'environment:updated', git }, 'runtime', 'derived'),
      onError: report,
    });
    managed.gitObserver = gitObserver;
    return cloneAgentSessionInfo(info);
  }

  async function destroyUnusedPreparation(
    preparation: ManagedPreparation,
    tombstone: PreparationTombstone['kind'],
    trigger: WorkspaceFinalizationTriggerV2 = 'cancellation',
    outcome: CreationRequestTerminalOutcome = { kind: 'cancelled' },
  ): Promise<void> {
    if (preparations.get(preparation.id) !== preparation) return;
    preparations.delete(preparation.id);
    rememberTombstone(preparation.id, { kind: tombstone, run: preparation.run });
    clearTimeout(preparation.timer);
    const terminalClaim = markRunTerminal(preparation.run, outcome, {
      deferFailureRetention: outcome.kind === 'failed',
    });
    const cleanup = (async () => {
      try {
        await preparation.prepared.dispose();
      } catch (err) {
        report(err);
      }
      await finalizeWorkspace(preparation.run, preparation, trigger);
      await terminalClaim;
      if (outcome.kind === 'failed') retainTerminalFailure(preparation.run);
      else {
        removeRunMonitor(preparation.run);
        releaseTerminalRun(preparation.run);
      }
    })();
    preparationCleanups.set(preparation.id, cleanup);
    await cleanup;
    if (preparationCleanups.get(preparation.id) === cleanup) preparationCleanups.delete(preparation.id);
  }

  async function tombstoneFailure(preparationId: string): Promise<PreparationFailure> {
    await preparationCleanups.get(preparationId);
    const tombstone = preparationTombstones.get(preparationId);
    if (tombstone?.kind === 'expired') {
      return preparationFailure('PREPARATION_EXPIRED', `prepared session expired: ${preparationId}`, tombstone.run);
    }
    if (tombstone?.kind === 'cancelled') {
      return preparationFailure(
        'PREPARATION_CANCELLED',
        `prepared session was cancelled or closed: ${preparationId}`,
        tombstone.run,
      );
    }
    return preparationFailure('PREPARATION_NOT_FOUND', `prepared session not found: ${preparationId}`);
  }

  /**
   * Every check `prepareInvocation` makes before it prepares anything, and all
   * that `classifyInvocation` makes: the schema, the provider and its
   * capability, the environment allow-list, the imposter's shape, then the
   * adapter's word on the argv. Pure: no run, no profile, no file, no process.
   * Only an accepted invocation carries the adapter's resolution onward, and
   * only `prepareInvocation` reads it.
   */
  function classifyNativeInvocation(request: AgentNativeInvocation):
    | Exclude<ClassifyAgentInvocationResult, { status: 'accepted' }>
    | {
        status: 'accepted';
        invocation: AgentNativeInvocation;
        provider: AgentProvider;
        resolution: Extract<AgentNativeInvocationResolution, { status: 'accepted' }>;
      } {
    const unsupported = (
      code: Extract<ClassifyAgentInvocationResult, { status: 'unsupported' }>['code'],
      reason: string,
    ) => ({ status: 'unsupported' as const, code, reason });
    const parsed = AgentNativeInvocationSchema.safeParse({
      providerId: request.providerId,
      cwd: request.cwd,
      argv: request.argv,
      environment: request.environment,
      implementation: request.implementation,
    });
    if (!parsed.success) return unsupported('INVALID_NATIVE_INVOCATION', 'native invocation failed schema validation');
    const invocation = parsed.data;
    const provider = providers.get(invocation.providerId);
    const service = provider?.launch;
    const capability = launchProvidersById.get(invocation.providerId)?.nativeInvocation;
    if (!provider || !service?.normalizeInvocation || !capability || !provider.prepareSession) {
      return unsupported(
        'NATIVE_INVOCATION_UNSUPPORTED',
        `agent provider does not support native terminal invocation: ${invocation.providerId}`,
      );
    }
    const allowedEnvironment = new Set(capability.environmentVariables);
    const unexpectedEnvironment = Object.keys(invocation.environment).find((name) => !allowedEnvironment.has(name));
    if (unexpectedEnvironment) {
      return unsupported(
        'INVALID_NATIVE_INVOCATION',
        `native invocation environment is not accepted by ${invocation.providerId}: ${unexpectedEnvironment}`,
      );
    }
    if (invocation.implementation.kind === 'imposter') {
      const imposter = capability.imposter;
      const validStateRoot =
        imposter?.state === 'isolated-root'
          ? invocation.implementation.stateRoot !== undefined
          : invocation.implementation.stateRoot === undefined;
      if (!imposter || !validStateRoot) {
        return unsupported(
          'INVALID_NATIVE_INVOCATION',
          `imposter implementation does not match ${invocation.providerId} launch capabilities`,
        );
      }
    }

    const normalizationFailed = unsupported(
      'INVALID_NATIVE_INVOCATION',
      `native invocation normalization failed for ${invocation.providerId}`,
    );
    let normalized: AgentNativeInvocationResolution;
    try {
      normalized = service.normalizeInvocation(invocation);
    } catch (error) {
      report(error);
      return normalizationFailed;
    }
    switch (normalized.status) {
      case 'accepted':
        return { status: 'accepted', invocation, provider, resolution: normalized };
      case 'passthrough': {
        // Hosts switch on the kind: an adapter's unknown kind is its bug, not a fourth kind.
        const kind = AgentNativeInvocationPassthroughKindSchema.safeParse(normalized.kind);
        return kind.success
          ? { status: 'passthrough', kind: kind.data, reason: normalized.reason }
          : normalizationFailed;
      }
      case 'rejected':
        return {
          status: 'rejected',
          reason: normalized.reason,
          ...(typeof normalized.argument === 'string' ? { argument: normalized.argument } : {}),
        };
      default:
        return normalizationFailed;
    }
  }

  async function cancelPrepared(preparationId: string): Promise<CancelPreparedSessionResult> {
    const preparation = preparations.get(preparationId);
    if (!preparation) {
      const tombstone = preparationTombstones.get(preparationId);
      if (tombstone?.kind === 'cancelled') return { cancelled: true };
      return tombstoneFailure(preparationId);
    }
    if (preparation.status === 'adopting') {
      await preparation.adoption;
      return cancelPrepared(preparationId);
    }
    if (preparation.status === 'adopted') {
      const managed = sessionsByTerminalId.get(preparation.adoptedRuntimeSessionId!);
      if (managed) {
        await closeManaged(managed, {
          exitCode: null,
          signal: null,
          reason: 'runtime-terminated',
        });
      }
      rememberTombstone(preparationId, { kind: 'cancelled', run: preparation.run });
      return { cancelled: true };
    }
    await destroyUnusedPreparation(preparation, 'cancelled');
    return { cancelled: true };
  }

  async function spawnAgent(request: CreateAgentSessionOptions): Promise<Agent | AgentSessionFailure> {
    const created = await runtime.createSession(request);
    if ('error' in created) return created;
    const agent = sessionsByTerminalId.get(created.terminalSessionId)?.agent;
    if (!agent) {
      return sessionFailure(
        runs.get(created.runtimeRunId)!,
        'AGENT_SESSION_CREATE_FAILED',
        'agent session was created without a runtime Agent instance',
      );
    }
    return agent;
  }

  /** `spawn` names a profile, a set, or neither — and neither means the default set's account. */
  function spawnInProfile(request: SpawnAgentOptions): Promise<Agent | AgentSessionFailure> {
    // A resume never consults the default — not even one that arrives through
    // spawn from a host forwarding CreateAgentSessionOptions unchecked: it
    // continues in the root it was born in, which a request cannot see here.
    const resuming = (request as CreateAgentSessionOptions).resume !== undefined;
    if (request.profile !== undefined || request.profileSet !== undefined || resuming) return spawnAgent(request);
    const defaulted: CreateAgentSessionOptions = { ...request };
    defaultedSpawns.add(defaulted);
    return spawnAgent(defaulted);
  }

  const runtime: AgentRuntime = {
    spawn: spawnInProfile,

    async resume(request) {
      const continuation = AgentContinuationSchema.parse(request.continuation);
      const provider = providers.get(continuation.providerId);
      const descriptor = launchProvidersById.get(continuation.providerId);
      const spawnRequest: CreateAgentSessionOptions = {
        agent: continuation.providerId,
        cwd: request.cwd,
        title: request.title,
        creationRequestId: request.creationRequestId,
        externalRefs: request.externalRefs,
        workspace: request.workspace,
        resume: continuation.nativeSessionId,
        // Resolved by createSession, which fails the resume with
        // AGENT_PROFILE_NOT_FOUND when the id is unknown or foreign.
        profile: request.profile,
        ingress: request.ingress,
        ...pickAgentBriefing(request),
        // Discovered again and validated in createSession, in the account and
        // workspace the resume resolves to, as a launch is.
        ...(request.modelSelection === undefined ? {} : { modelSelection: request.modelSelection }),
      };
      if (!provider) return spawnAgent(spawnRequest);
      if (descriptor && !descriptor.resume) {
        throw new Error(`agent provider does not support resume: ${continuation.providerId}`);
      }
      if (continuation.implementation === 'imposter' && !descriptor?.nativeInvocation?.imposter) {
        throw new Error(`agent provider cannot restore an imposter continuation: ${continuation.providerId}`);
      }
      if (continuation.state !== undefined && !provider.launch?.continuation) {
        throw new Error(`agent provider cannot restore continuation state: ${continuation.providerId}`);
      }
      const cwd = request.cwd ?? options.defaultCwd;
      const agentOptions = provider.launch?.continuation?.restore(continuation.state, { cwd });
      const resumeRequest: CreateAgentSessionOptions = {
        ...spawnRequest,
        ...(agentOptions === undefined ? {} : { agentOptions }),
      };
      if (agentOptions !== undefined) restoredResumes.add(resumeRequest);
      const resumed = await spawnAgent(resumeRequest);
      if ('error' in resumed) return resumed;
      const managed = sessionsByRunId.get(resumed.runtimeRunId);
      if (managed) {
        managed.run.launchImplementation = continuation.implementation;
        managed.info.continuation = continuationFor(provider, managed.info.nativeSession.id, managed.run);
      }
      return resumed;
    },

    agent(id) {
      return sessionsByTerminalId.get(id)?.agent ?? sessionsByRunId.get(id)?.agent;
    },

    providers() {
      return providerCatalog.map(cloneProviderDescriptor);
    },

    accountUsageProviders() {
      return accountUsageProviders.map((provider) => ({
        ...provider,
        refresh: { ...provider.refresh },
      }));
    },

    launchProviders() {
      return launchProviders.map(cloneLaunchProvider);
    },

    modelProviders() {
      return [...providers.values()].flatMap((provider) => {
        if (!provider.models) return [];
        const descriptor = AgentModelProviderSchema.parse(provider.models.provider);
        if (descriptor.id !== provider.descriptor.id) throw new Error('Model service provider mismatch.');
        return [descriptor];
      });
    },

    async discoverModels(request) {
      if (disposed) throw new Error('agent runtime is disposed');
      const provider = providers.get(request.agent);
      if (!provider)
        return {
          status: 'unsupported',
          provider: request.agent,
          code: 'unsupported',
          message: 'Unknown agent provider.',
        };
      if (!provider.models)
        return {
          status: 'unsupported',
          provider: request.agent,
          code: 'unsupported',
          message: 'This provider does not expose model discovery.',
        };
      if (request.signal?.aborted)
        return {
          status: 'cancelled',
          provider: request.agent,
          code: 'cancelled',
          message: 'Model discovery was cancelled.',
        };
      if (
        request.timeoutMs !== undefined &&
        (!Number.isInteger(request.timeoutMs) || request.timeoutMs < 1 || request.timeoutMs > 120_000)
      )
        return {
          status: 'error',
          provider: request.agent,
          code: 'invalid-context',
          message: 'Model discovery timeout must be between 1 and 120000 milliseconds.',
        };
      const choiceRequest: CreateAgentSessionOptions = {
        agent: request.agent,
        profile: request.profile,
        profileSet: request.profileSet,
      };
      if (request.profile === undefined && request.profileSet === undefined) defaultedSpawns.add(choiceRequest);
      const choice = await resolveProfileChoice(choiceRequest);
      if ('error' in choice)
        return { status: 'error', provider: request.agent, code: 'invalid-context', message: choice.error };
      return readModelCatalog(provider, {
        cwd: resolvePath(request.cwd ?? options.defaultCwd),
        ...(choice.profile ? { profile: choice.profile } : {}),
        signal: request.signal,
        timeoutMs: request.timeoutMs,
      });
    },

    async prewarm(providerId, profileId) {
      if (disposed) throw new Error('agent runtime is disposed');
      const provider = providers.get(providerId);
      if (!provider?.prewarm) return;
      // Warm what the next spawn will use: the named account, else the default
      // set's for this provider (a plain spawn's), else the provider's own root.
      // A shell without an account binding explicitly passes null: its native environment.
      const target =
        profileId === null
          ? undefined
          : (profileId ?? (profileRegistryProviders.has(providerId) ? await defaultAccountFor(providerId) : undefined));
      const key = JSON.stringify([providerId, target ?? null]);
      const pending = pendingPrewarms.get(key);
      if (pending) return pending;
      // Opening several panes must not repeatedly spawn cache probes. The
      // vendor still owns cache freshness when an actual session is launched.
      if (Date.now() - (warmedAt.get(key) ?? -Infinity) < 60_000) return;
      const operation = Promise.resolve().then(async () => {
        let profile: AgentProfile | undefined;
        if (target !== undefined) {
          // A signed-out account starts nothing, a probe included: its root
          // may be on its way to deletion.
          const resolved = await resolveSessionProfile(providerId, target);
          if ('error' in resolved) throw new Error(resolved.error);
          profile = resolved.profile;
        }
        prewarmAbort.signal.throwIfAborted();
        await provider.prewarm!({ ...(profile ? { profile } : {}), signal: prewarmAbort.signal });
        warmedAt.set(key, Date.now());
      });
      pendingPrewarms.set(key, operation);
      try {
        await operation;
      } finally {
        pendingPrewarms.delete(key);
      }
    },

    async accountUsage(providerId, profileId): Promise<AccountUsageFetchResult> {
      if (disposed) throw new Error('agent runtime is disposed');
      // One account has one quota, so reads coalesce per provider and profile.
      const key = `${providerId} ${profileId ?? ''}`;
      const existing = accountUsageInflight.get(key);
      if (existing) return existing;

      const provider = providers.get(providerId);
      if (!provider) {
        return {
          status: 'unsupported',
          provider: providerId,
          message: `unknown agent provider: ${providerId}`,
          retryable: false,
        };
      }
      const service = provider.accountUsage;
      if (!service) {
        return {
          status: 'unsupported',
          provider: providerId,
          message: `agent provider does not expose account usage: ${providerId}`,
          retryable: false,
        };
      }

      const descriptor = accountUsageProvidersById.get(providerId)!;
      // Registered before the first await so concurrent callers coalesce even
      // while the profile is still being resolved.
      const request = (async (): Promise<AccountUsageFetchResult> => {
        let profile: AgentProfile | undefined;
        if (profileId !== undefined) {
          const resolved = await resolveSessionProfile(providerId, profileId, { allowRetired: true });
          if ('error' in resolved) {
            return { status: 'unsupported', provider: providerId, message: resolved.error, retryable: false };
          }
          profile = resolved.profile;
        }
        // The native default account is read without a profile: its root is
        // whatever the adapter uses when no variable is bound.
        const result = await (profile?.kind === 'managed' ? service.fetch({ profile }) : service.fetch());
        return validateAccountUsageResult(descriptor, stampUsageProfile(result, profileId));
      })()
        .catch((error: unknown): AccountUsageFetchResult => {
          report(error);
          return {
            status: 'unavailable',
            provider: providerId,
            message: `account usage fetch failed for ${providerId}`,
            retryable: true,
          };
        })
        .finally(() => accountUsageInflight.delete(key));
      accountUsageInflight.set(key, request);
      return request;
    },

    distributionProviders() {
      return distributionProviders.map(cloneDistributionProvider);
    },

    async inspectInstallations(request: InspectInstallationsOptions = {}): Promise<AgentInstallation[]> {
      if (disposed) throw new Error('agent runtime is disposed');
      return inventory.inspect(request);
    },

    async checkReleases(request: CheckReleasesOptions): Promise<ReleaseCheckResult> {
      if (disposed) throw new Error('agent runtime is disposed');
      const descriptor = distributionProvidersById.get(request.providerId);
      const service = providers.get(request.providerId)?.distribution;
      if (!descriptor || !service) {
        return {
          provider: request.providerId,
          checkedAt: new Date().toISOString(),
          releases: [],
          behind: [],
          failures: [
            {
              status: 'unsupported',
              provider: request.providerId,
              message: `agent provider does not expose distribution: ${request.providerId}`,
              retryable: false,
            },
          ],
        };
      }
      const installed = await inventory.active(request.providerId);
      return checkProviderReleases({
        provider: descriptor,
        service,
        ...(installed === undefined ? {} : { installed }),
        network: request.network === true,
        fetch: options.distribution?.fetch ?? globalThis.fetch,
        cache: releaseCache,
        onError: report,
      });
    },

    async updateInstallation(request: UpdateInstallationOptions): Promise<UpdateReceipt> {
      if (disposed) throw new Error('agent runtime is disposed');
      const startedAt = new Date().toISOString();
      const descriptor = distributionProvidersById.get(request.providerId);
      const service = providers.get(request.providerId)?.distribution;
      if (!descriptor || !service) {
        return {
          provider: request.providerId,
          status: 'unsupported',
          startedAt,
          finishedAt: new Date().toISOString(),
          message: `agent provider does not expose distribution: ${request.providerId}`,
        };
      }
      const installations = await inventory.inspect({ providerId: request.providerId });
      const install =
        request.executable === undefined
          ? installations.find((entry) => entry.active)
          : installations.find((entry) => entry.executable === request.executable);
      if (!install) {
        return {
          provider: request.providerId,
          status: 'failed',
          startedAt,
          finishedAt: new Date().toISOString(),
          message: `no installation found for ${request.providerId}`,
        };
      }
      return runInstallationUpdate({
        provider: descriptor,
        service,
        install,
        reinspect: async () => {
          const refreshed = await inventory.inspect({ providerId: request.providerId, refresh: true });
          return (
            refreshed.find((entry) => entry.executable === install.executable) ??
            refreshed.find((entry) => entry.active)
          );
        },
        transcriptsDirectory: options.distribution?.transcriptsDirectory ?? defaultUpdateTranscriptsDirectory(),
        ...(options.distribution?.run === undefined ? {} : { run: options.distribution.run }),
        onError: report,
        ...(request.onOutput === undefined ? {} : { onOutput: request.onOutput }),
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      });
    },

    async planInstall(request: InstallPlanOptions): Promise<InstallPlan | DistributionFailure> {
      if (disposed) throw new Error('agent runtime is disposed');
      const descriptor = distributionProvidersById.get(request.providerId);
      const service = providers.get(request.providerId)?.distribution;
      if (!descriptor || !service) {
        return {
          status: 'unsupported',
          provider: request.providerId,
          message: `agent provider does not expose distribution: ${request.providerId}`,
          retryable: false,
        };
      }
      const read = readInstallRecipe(service, report);
      if (!read.ok) {
        return { status: 'unavailable', provider: request.providerId, message: read.message, retryable: false };
      }
      const { recipe } = read;
      const unsupported =
        recipe === undefined ? `${descriptor.label} declares no install` : installUnsupportedHere(descriptor, recipe);
      if (recipe === undefined || unsupported !== undefined) {
        return {
          status: 'unsupported',
          provider: request.providerId,
          message: unsupported ?? `${descriptor.label} declares no install`,
          retryable: false,
        };
      }
      const plan = await planAgentInstall(recipe, { searchPath: installSearchPath() });
      return { provider: request.providerId, ...plan };
    },

    async installAgent(request: InstallAgentOptions): Promise<InstallReceipt> {
      if (disposed) throw new Error('agent runtime is disposed');
      const descriptor = distributionProvidersById.get(request.providerId);
      const service = providers.get(request.providerId)?.distribution;
      if (!descriptor || !service) {
        const at = new Date().toISOString();
        return {
          provider: request.providerId,
          status: 'unsupported',
          startedAt: at,
          finishedAt: at,
          message: `agent provider does not expose distribution: ${request.providerId}`,
        };
      }
      return runAgentInstall({
        provider: descriptor,
        service,
        inspect: async () => {
          const found = await inventory.inspect({ providerId: request.providerId, refresh: true });
          return found.find((entry) => entry.active) ?? found[0];
        },
        searchPath: installSearchPath(),
        transcriptsDirectory: options.distribution?.transcriptsDirectory ?? defaultUpdateTranscriptsDirectory(),
        ...(options.distribution?.run === undefined ? {} : { run: options.distribution.run }),
        onError: report,
        ...(request.onOutput === undefined ? {} : { onOutput: request.onOutput }),
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      });
    },

    async planUpdate(request: UpdatePlanOptions): Promise<UpdatePlan | DistributionFailure> {
      if (disposed) throw new Error('agent runtime is disposed');
      const service = providers.get(request.providerId)?.distribution;
      if (!distributionProvidersById.has(request.providerId) || !service) {
        return {
          status: 'unsupported',
          provider: request.providerId,
          message: `agent provider does not expose distribution: ${request.providerId}`,
          retryable: false,
        };
      }
      const installations = await inventory.inspect({ providerId: request.providerId });
      const install =
        request.executable === undefined
          ? installations.find((entry) => entry.active)
          : installations.find((entry) => entry.executable === request.executable);
      if (!install) {
        return {
          status: 'unavailable',
          provider: request.providerId,
          message: `no installation found for ${request.providerId}`,
          retryable: true,
        };
      }
      try {
        const plan = await planInstallationUpdate(service, install);
        return { provider: request.providerId, executable: install.executable, ...plan };
      } catch (error) {
        report(error);
        return {
          status: 'unavailable',
          provider: request.providerId,
          message: 'adapter could not produce an update recipe',
          retryable: false,
        };
      }
    },

    profileProviders() {
      return profileProviders.map(cloneProfileProvider);
    },

    async profiles(providerId?: string): Promise<AgentProfile[]> {
      if (disposed) throw new Error('agent runtime is disposed');
      return (await profileRuntime()).registry.list(providerId);
    },

    async profile(profileId: string): Promise<AgentProfile | undefined> {
      if (disposed) throw new Error('agent runtime is disposed');
      return (await profileRuntime()).registry.get(profileId);
    },

    async createProfile(request: CreateProfileOptions): Promise<AgentProfile | ProfileFailure> {
      if (disposed) throw new Error('agent runtime is disposed');
      return (await profileRuntime()).onboarding.createProfile(request);
    },

    async removeProfile(profileId: string): Promise<boolean> {
      if (disposed) throw new Error('agent runtime is disposed');
      return (await profileRuntime()).onboarding.removeProfile(profileId);
    },

    async retireProfile(profileId: string): Promise<AgentProfile | ProfileFailure> {
      if (disposed) throw new Error('agent runtime is disposed');
      return (await profileRuntime()).onboarding.retireProfile(profileId);
    },

    async signOutProfile(profileId: string): Promise<ProfileSignOutResult> {
      if (disposed) throw new Error('agent runtime is disposed');
      // A sign-out takes the credential a running session may still need; the
      // host waits for its sessions (retire first, sign out when they end).
      const using = [...runs.values()].filter((run) => run.profileId === profileId && run.status !== 'terminal');
      if (using.length > 0) {
        return {
          status: 'invalid',
          message: `${using.length} session${using.length === 1 ? '' : 's'} still run under ${profileId}`,
          retryable: false,
        };
      }
      return (await profileRuntime()).onboarding.signOutProfile(profileId);
    },

    async profileSets(): Promise<ProfileSetInfo[]> {
      if (disposed) throw new Error('agent runtime is disposed');
      return (await profileRuntime()).registry.sets();
    },

    async profileSet(setId: string): Promise<ProfileSetInfo | undefined> {
      if (disposed) throw new Error('agent runtime is disposed');
      return (await profileRuntime()).registry.getSet(setId);
    },

    async createProfileSet(request: CreateProfileSetOptions): Promise<ProfileSetInfo | ProfileFailure> {
      if (disposed) throw new Error('agent runtime is disposed');
      return (await profileRuntime()).onboarding.createProfileSet(request);
    },

    async updateProfileSet(request: UpdateProfileSetOptions): Promise<ProfileSetInfo | ProfileFailure> {
      if (disposed) throw new Error('agent runtime is disposed');
      return (await profileRuntime()).onboarding.updateProfileSet(request);
    },

    async setDefaultProfileSet(setId: string): Promise<ProfileSetInfo | ProfileFailure> {
      if (disposed) throw new Error('agent runtime is disposed');
      return (await profileRuntime()).onboarding.setDefaultProfileSet(setId);
    },

    async removeProfileSet(setId: string): Promise<RemovedProfileSet | ProfileFailure> {
      if (disposed) throw new Error('agent runtime is disposed');
      return (await profileRuntime()).onboarding.removeProfileSet(setId);
    },

    async profileBindingEnvironment(profileIds: readonly string[]): Promise<Record<string, string>> {
      if (disposed) throw new Error('agent runtime is disposed');
      return (await profileRuntime()).onboarding.bindingEnvironment(profileIds);
    },

    async profileObservationRoot(profileId: string): Promise<string | undefined> {
      if (disposed) throw new Error('agent runtime is disposed');
      const profile = await (await profileRuntime()).registry.get(profileId);
      if (!profile) return undefined;
      // The mapping from a profile to its history layout root is provider
      // specific, so it comes from the adapter's own service, never from here.
      return profileRegistryProviders.get(profile.provider)?.service.observationRoot(profile);
    },

    async startProfileLogin(request: StartProfileLoginOptions): Promise<ProfileLoginResult> {
      if (disposed) throw new Error('agent runtime is disposed');
      return (await profileRuntime()).onboarding.startLogin(request);
    },

    async verifyProfile(profileId: string): Promise<ProfileIdentity | ProfileFailure> {
      if (disposed) throw new Error('agent runtime is disposed');
      return (await profileRuntime()).onboarding.verifyProfile(profileId);
    },

    onProfilesChanged(listener) {
      profileListeners.add(listener);
      return () => profileListeners.delete(listener);
    },

    extensionProviders() {
      return [...extensionProviderEntries.values()].map((entry) => cloneExtensionProvider(entry.provider));
    },

    async extensionInventory(providerId: string, profileId?: string) {
      if (disposed) throw new Error('agent runtime is disposed');
      return extensionReader.inventory(providerId, profileId);
    },

    async extensionCatalog(providerId: string, profileId?: string, options?: { fresh?: boolean }) {
      if (disposed) throw new Error('agent runtime is disposed');
      return extensionCatalogs.catalog(providerId, profileId, options);
    },

    async planExtensionAct(request) {
      if (disposed) throw new Error('agent runtime is disposed');
      return extensionActs.plan(request);
    },

    async runExtensionAct(request) {
      if (disposed) throw new Error('agent runtime is disposed');
      return extensionActs.run(request);
    },

    async startExtensionAct(request) {
      if (disposed) throw new Error('agent runtime is disposed');
      return extensionActs.start(request);
    },

    async settleExtensionAct(started, ended) {
      if (disposed) throw new Error('agent runtime is disposed');
      return extensionActs.settle(started, ended);
    },

    async extensionActPlans(providerId, profileId, items, adds, skills, offers) {
      if (disposed) throw new Error('agent runtime is disposed');
      return extensionActs.plans({
        providerId,
        ...(profileId === undefined ? {} : { profileId }),
        items,
        ...(adds === undefined ? {} : { adds }),
        ...(skills?.adds === undefined ? {} : { skills: skills.adds }),
        ...(skills?.keep === undefined ? {} : { keep: skills.keep }),
        ...(offers?.installs === undefined ? {} : { installs: offers.installs }),
        ...(offers?.sources === undefined ? {} : { sources: offers.sources }),
        ...(offers?.only === true ? { offersOnly: true } : {}),
      });
    },

    createSession(request: CreateAgentSessionOptions): Promise<CreateAgentSessionResult> {
      if (disposed) throw new Error('agent runtime is disposed');
      return beginCreation('create', request, async (run, request) => {
        run.status = 'preparing';
        run.monitor?.updateRun('preparing', { alive: true });
        const provider = providers.get(request.agent);
        if (!provider) {
          await markRunTerminal(run, { kind: 'failed', code: 'AGENT_NOT_FOUND' });
          await recordRunStartFailure(run, 'provider-lookup', 'AGENT_NOT_FOUND');
          return sessionFailure(run, 'AGENT_NOT_FOUND', `unknown agent provider: ${request.agent}`);
        }

        const choice = await resolveProfileChoice(request);
        if ('error' in choice) {
          await markRunTerminal(run, { kind: 'failed', code: 'AGENT_PROFILE_NOT_FOUND' });
          await recordRunStartFailure(run, 'validation', 'AGENT_PROFILE_NOT_FOUND');
          return sessionFailure(run, 'AGENT_PROFILE_NOT_FOUND', choice.error);
        }
        const profile = choice.profile;
        if (profile !== undefined) bindRunProfile(run, profile);
        else if ('setId' in choice && choice.setId !== undefined) run.profileSetId = choice.setId;

        let lease: WorkspaceLease | WorkspaceLeaseFailure;
        try {
          lease = await acquireWorkspace(request, run);
        } catch (error) {
          report(error);
          await markRunTerminal(run, { kind: 'failed', code: 'WORKSPACE_CREATE_FAILED' });
          await recordRunStartFailure(run, 'workspace', 'WORKSPACE_CREATE_FAILED');
          return sessionFailure(run, 'WORKSPACE_CREATE_FAILED', 'workspace allocation failed');
        }
        if ('error' in lease) {
          await markRunTerminal(run, { kind: 'failed', code: lease.error.code });
          await recordRunStartFailure(run, 'workspace', lease.error.code);
          return sessionFailure(run, lease.error.code, lease.error.message);
        }

        const environment = await launchEnvironmentFor(request.agent, profile, run);
        const providerOptions = {
          runtimeRunId: run.identity.runtimeRunId,
          cwd: lease.workspace.root,
          resume: request.resume,
          title: request.title,
          host: options.host,
          agentOptions: request.agentOptions,
          ...pickAgentBriefing(request),
          ...(profile === undefined ? {} : { profile }),
          ...(request.ingress === undefined ? {} : { ingress: request.ingress }),
          ...(environment === undefined ? {} : { environment }),
        };
        let session: AgentAdapterBinding;
        try {
          providerOptions.agentOptions = await selectedModelOptions(provider, request, lease.workspace.root, profile);
          captureContinuationState(provider, providerOptions, run);
          const stagingDir = await openStaging(run);
          session = await provider.createSession({
            ...providerOptions,
            ...(stagingDir === undefined ? {} : { stagingDir }),
          });
        } catch (error) {
          report(error);
          const failure = providerError(error, request.agent, `agent session creation failed: ${request.agent}`);
          await markRunTerminal(run, { kind: 'failed', code: failure.code }, { deferFailureRetention: true });
          await recordRunStartFailure(run, 'process-spawn', failure.code);
          await finalizeWorkspace(run, lease, 'preparation-failure');
          retainTerminalFailure(run);
          return { ...sessionFailure(run, failure.code, failure.message), error: failure };
        }

        try {
          return manageSession(provider, session, lease, run);
        } catch (error) {
          await session.dispose().catch(report);
          report(error);
          await markRunTerminal(
            run,
            { kind: 'failed', code: 'AGENT_SESSION_CREATE_FAILED' },
            { deferFailureRetention: true },
          );
          await recordRunStartFailure(run, 'binding', 'AGENT_SESSION_CREATE_FAILED');
          await finalizeWorkspace(run, lease, 'preparation-failure');
          retainTerminalFailure(run);
          return sessionFailure(run, 'AGENT_SESSION_CREATE_FAILED', `agent session binding failed: ${request.agent}`);
        }
      });
    },

    classifyInvocation(invocation) {
      const classified = classifyNativeInvocation(invocation);
      return classified.status === 'accepted' ? { status: 'accepted' } : classified;
    },

    async prepareInvocation(request) {
      if (disposed) throw new Error('agent runtime is disposed');
      const classified = classifyNativeInvocation(request);
      switch (classified.status) {
        case 'unsupported':
          return preparationFailure(classified.code, classified.reason);
        case 'passthrough':
          return {
            error: { code: 'NATIVE_INVOCATION_PASSTHROUGH', message: classified.reason, passthrough: classified.kind },
          };
        case 'rejected':
          return {
            error: {
              code: 'INVALID_NATIVE_INVOCATION',
              message: classified.reason,
              ...(classified.argument === undefined ? {} : { argument: classified.argument }),
            },
          };
      }
      const { invocation, provider, resolution: normalized } = classified;
      // A typed launch runs under the active account its effective binding
      // names, as a spawn that named the account would: the provider is handed
      // that profile. One registry read attributes it; a registry that cannot
      // be read leaves the launch unattributed, as before, and is reported.
      let attribution: { profileId?: string; account?: AgentProfile } = {};
      try {
        attribution = await attributeInvocationProfile(invocation, normalized.profileBinding);
      } catch (error) {
        report(error);
      }
      const prepareRequest: PrepareAgentSessionOptions = {
        agent: invocation.providerId,
        cwd: invocation.cwd,
        title: request.title,
        creationRequestId: request.creationRequestId,
        externalRefs: request.externalRefs,
        workspace: request.workspace,
        resume: normalized.resume,
        ...(normalized.options === undefined ? {} : { agentOptions: normalized.options }),
        ...(request.ingress === undefined ? {} : { ingress: request.ingress }),
        ...pickAgentBriefing(request),
        ...(request.briefingRefusal === undefined ? {} : { briefingRefusal: request.briefingRefusal }),
      };
      if (attribution.account !== undefined) attributedAccounts.set(prepareRequest, attribution.account);
      const result = await runtime.prepareSession(prepareRequest);
      if ('error' in result) return result;
      const run = runs.get(result.runtimeRunId);
      if (run) {
        run.launchImplementation = invocation.implementation.kind;
        result.continuation = continuationFor(provider, result.nativeSession.id, run);
        // prepareSession bound an active account. Otherwise attribution only
        // labels the run: the vendor's own root, or a signed-out account's.
        if (run.profileId === undefined && attribution.profileId !== undefined) {
          run.profileId = attribution.profileId;
          try {
            run.profileSetId = (await (await profileRuntime()).registry.get(run.profileId))?.set;
          } catch (error) {
            report(error);
          }
        }
      }
      return result;
    },

    prepareSession(request: PrepareAgentSessionOptions): Promise<PrepareAgentSessionResult> {
      if (disposed) throw new Error('agent runtime is disposed');
      return beginCreation('prepare', request, async (run, request) => {
        run.status = 'preparing';
        run.monitor?.updateRun('preparing', { alive: true });
        const provider = providers.get(request.agent);
        if (!provider) {
          await markRunTerminal(run, { kind: 'failed', code: 'AGENT_NOT_FOUND' });
          await recordRunStartFailure(run, 'provider-lookup', 'AGENT_NOT_FOUND');
          return preparationFailure('AGENT_NOT_FOUND', `unknown agent provider: ${request.agent}`, run);
        }
        if (!provider.prepareSession) {
          await markRunTerminal(run, { kind: 'failed', code: 'PREPARATION_UNSUPPORTED' });
          await recordRunStartFailure(run, 'preparation', 'PREPARATION_UNSUPPORTED');
          return preparationFailure(
            'PREPARATION_UNSUPPORTED',
            `agent provider does not support caller-owned terminal preparation: ${request.agent}`,
            run,
          );
        }

        const choice = await resolveProfileChoice(request);
        if ('error' in choice) {
          await markRunTerminal(run, { kind: 'failed', code: 'AGENT_PROFILE_NOT_FOUND' });
          await recordRunStartFailure(run, 'validation', 'AGENT_PROFILE_NOT_FOUND');
          return preparationFailure('AGENT_PROFILE_NOT_FOUND', choice.error, run);
        }
        const profile = choice.profile;
        if (profile !== undefined) bindRunProfile(run, profile);
        else if ('setId' in choice && choice.setId !== undefined) run.profileSetId = choice.setId;

        let lease: WorkspaceLease | WorkspaceLeaseFailure;
        try {
          lease = await acquireWorkspace(request, run);
        } catch (error) {
          report(error);
          await markRunTerminal(run, { kind: 'failed', code: 'WORKSPACE_CREATE_FAILED' });
          await recordRunStartFailure(run, 'workspace', 'WORKSPACE_CREATE_FAILED');
          return preparationFailure('WORKSPACE_CREATE_FAILED', 'workspace allocation failed', run);
        }
        if ('error' in lease) {
          await markRunTerminal(run, { kind: 'failed', code: lease.error.code });
          await recordRunStartFailure(run, 'workspace', lease.error.code);
          return preparationFailure(lease.error.code, lease.error.message, run);
        }

        const providerOptions = {
          runtimeRunId: run.identity.runtimeRunId,
          cwd: lease.workspace.root,
          resume: request.resume,
          title: request.title,
          host: options.host,
          agentOptions: request.agentOptions,
          ...pickAgentBriefing(request),
          ...(request.briefingRefusal === undefined ? {} : { briefingRefusal: request.briefingRefusal }),
          ...(profile === undefined ? {} : { profile }),
          ...(request.ingress === undefined ? {} : { ingress: request.ingress }),
        };
        let prepared: PreparedProviderSession;
        try {
          providerOptions.agentOptions = await selectedModelOptions(provider, request, lease.workspace.root, profile);
          captureContinuationState(provider, providerOptions, run);
          const stagingDir = await openStaging(run);
          prepared = await provider.prepareSession({
            ...providerOptions,
            ...(stagingDir === undefined ? {} : { stagingDir }),
          });
        } catch (error) {
          report(error);
          const failure = providerError(error, request.agent, `agent session preparation failed: ${request.agent}`);
          await markRunTerminal(run, { kind: 'failed', code: failure.code }, { deferFailureRetention: true });
          await recordRunStartFailure(run, 'preparation', failure.code);
          await finalizeWorkspace(run, lease, 'preparation-failure');
          retainTerminalFailure(run);
          return { ...preparationFailure(failure.code, failure.message, run), error: failure };
        }

        const preparationId = randomUUID();
        const expiresAtMs = Date.now() + preparationTtlMs;
        const nativeSessionClaim = createNativeSessionClaim(provider.descriptor.id, prepared.sessionId, 'observed');
        run.nativeSessionClaim = nativeSessionClaim;
        await recordNativeSessionCorrelation(run);
        run.preparationId = preparationId;
        run.status = 'prepared';
        // Prepared is not started: no process runs until the host spawns and adopts it.
        run.monitor?.updateRun('preparing', { alive: true, nativeSession: nativeSessionClaim.value });
        run.briefingWithheld = [...(run.briefingWithheld ?? []), ...(prepared.briefingWithheld ?? [])];
        const briefingReceipt = agentBriefingReceipt(run.briefingAsked ?? [], run.briefingWithheld);
        const publicInfo: PreparedAgentSessionInfo = {
          preparationId,
          agent: provider.descriptor.id,
          ...identityFields(run.identity),
          nativeSession: { ...nativeSessionClaim.value },
          nativeSessionRevision: nativeSessionClaim.revision,
          // no binding is held yet, so nothing says this id is provisional: the adopted binding's word decides
          continuation: continuationFor(provider, nativeSessionClaim.value.id, run),
          sessionId: prepared.sessionId,
          launch: cloneLaunch(prepared.launch),
          workspace: workspaceInfo(lease.workspace),
          expiresAt: new Date(expiresAtMs).toISOString(),
          ...(briefingReceipt ? { briefing: briefingReceipt } : {}),
        };
        const timer = setTimeout(() => {
          const current = preparations.get(preparationId);
          if (current?.status === 'prepared') void destroyUnusedPreparation(current, 'expired');
        }, preparationTtlMs);
        timer.unref?.();
        const managed: ManagedPreparation = {
          id: preparationId,
          provider,
          run,
          prepared,
          status: 'prepared',
          timer,
          ...lease,
        };
        preparations.set(preparationId, managed);
        if (disposed) {
          await destroyUnusedPreparation(managed, 'cancelled', 'runtime-disposal');
          return preparationFailure('PREPARATION_CANCELLED', 'agent runtime was disposed during preparation', run);
        }
        return publicInfo;
      });
    },

    async adoptPrepared(
      preparationId: string,
      adoptOptions: AdoptPreparedSessionOptions,
    ): Promise<AdoptPreparedSessionResult> {
      if (disposed) throw new Error('agent runtime is disposed');
      const preparation = preparations.get(preparationId);
      if (!preparation) return tombstoneFailure(preparationId);
      const terminalSessionId = adoptOptions.terminalSessionId ?? adoptOptions.runtimeSessionId;
      if (
        adoptOptions.terminalSessionId !== undefined &&
        adoptOptions.runtimeSessionId !== undefined &&
        adoptOptions.terminalSessionId !== adoptOptions.runtimeSessionId
      ) {
        return preparationFailure(
          'PREPARATION_ADOPT_FAILED',
          'terminalSessionId and deprecated runtimeSessionId must match when both are supplied',
          preparation.run,
        );
      }
      if (!terminalSessionId) {
        return preparationFailure('PREPARATION_ADOPT_FAILED', 'terminalSessionId must be non-empty', preparation.run);
      }
      if (adoptOptions.runtimeRunId && adoptOptions.runtimeRunId !== preparation.run.identity.runtimeRunId) {
        return preparationFailure(
          'PREPARATION_ADOPT_FAILED',
          `prepared session belongs to run ${preparation.run.identity.runtimeRunId}, not ${adoptOptions.runtimeRunId}`,
          preparation.run,
        );
      }
      if (
        adoptOptions.processId !== undefined &&
        (!Number.isSafeInteger(adoptOptions.processId) || adoptOptions.processId <= 0)
      ) {
        return preparationFailure(
          'PREPARATION_ADOPT_FAILED',
          'processId must be a positive safe integer',
          preparation.run,
        );
      }
      if (preparation.status === 'adopted') {
        if (preparation.adoptedRuntimeSessionId !== terminalSessionId) {
          return preparationFailure(
            'PREPARATION_ALREADY_ADOPTED',
            `prepared session is already adopted by ${preparation.adoptedRuntimeSessionId}`,
            preparation.run,
          );
        }
        if (
          preparation.adoptedProcessId !== undefined &&
          adoptOptions.processId !== undefined &&
          preparation.adoptedProcessId !== adoptOptions.processId
        ) {
          return preparationFailure(
            'PREPARATION_ALREADY_ADOPTED',
            `prepared session is already adopted by process ${preparation.adoptedProcessId}`,
            preparation.run,
          );
        }
        if (preparation.adoptedProcessId === undefined && adoptOptions.processId !== undefined) {
          preparation.adoptedProcessId = adoptOptions.processId;
          preparation.adoptedInfo!.processId = adoptOptions.processId;
        }
        return preparation.adoptedInfo!;
      }
      if (preparation.status === 'adopting') {
        if (preparation.adoptedRuntimeSessionId !== terminalSessionId) {
          return preparationFailure(
            'PREPARATION_ALREADY_ADOPTED',
            `prepared session is being adopted by ${preparation.adoptedRuntimeSessionId}`,
            preparation.run,
          );
        }
        if (
          preparation.adoptedProcessId !== undefined &&
          adoptOptions.processId !== undefined &&
          preparation.adoptedProcessId !== adoptOptions.processId
        ) {
          return preparationFailure(
            'PREPARATION_ALREADY_ADOPTED',
            `prepared session is being adopted by process ${preparation.adoptedProcessId}`,
            preparation.run,
          );
        }
        if (preparation.adoptedProcessId === undefined) preparation.adoptedProcessId = adoptOptions.processId;
        return preparation.adoption!;
      }
      if (sessionsByTerminalId.has(terminalSessionId)) {
        return preparationFailure(
          'RUNTIME_SESSION_CONFLICT',
          `terminal already has an active agent session: ${terminalSessionId}`,
          preparation.run,
        );
      }

      preparation.status = 'adopting';
      preparation.adoptedRuntimeSessionId = terminalSessionId;
      preparation.adoptedProcessId = adoptOptions.processId;
      clearTimeout(preparation.timer);
      preparation.adoption = (async (): Promise<AdoptPreparedSessionResult> => {
        try {
          const session = await preparation.prepared.adopt(terminalSessionId);
          if (session.runtimeSessionId !== terminalSessionId) {
            throw new Error(`provider adopted terminal ${session.runtimeSessionId}; expected ${terminalSessionId}`);
          }
          if (session.sessionId !== preparation.prepared.sessionId) {
            throw new Error(
              `provider adopted native session ${session.sessionId}; expected ${preparation.prepared.sessionId}`,
            );
          }
          if (disposed) throw new Error('agent runtime was disposed during adoption');
          if (sessionsByTerminalId.has(terminalSessionId)) {
            throw new Error(`terminal gained an active agent session during adoption: ${terminalSessionId}`);
          }
          const info = manageSession(preparation.provider, session, preparation, preparation.run, {
            preparationId,
            processId: preparation.adoptedProcessId,
          });
          preparation.status = 'adopted';
          preparation.adoptedInfo = info;
          return info;
        } catch (err) {
          await recordRunStartFailure(preparation.run, 'adoption', 'PREPARATION_ADOPT_FAILED');
          await destroyUnusedPreparation(preparation, 'cancelled', 'preparation-failure', {
            kind: 'failed',
            code: 'PREPARATION_ADOPT_FAILED',
          });
          return preparationFailure(
            'PREPARATION_ADOPT_FAILED',
            err instanceof Error ? err.message : String(err),
            preparation.run,
          );
        }
      })();
      return preparation.adoption;
    },

    async restoreSession(restore: RestoreAgentSessionOptions): Promise<CreateAgentSessionResult> {
      if (disposed) throw new Error('agent runtime is disposed');
      const current = runs.get(restore.runtimeRunId);
      if (!Number.isSafeInteger(restore.expectedRuntimeEpoch) || restore.expectedRuntimeEpoch < 1) {
        const invalidRun: ManagedRun = current ?? {
          identity: {
            runtimeRunId: restore.runtimeRunId,
            runtimeEpoch: 1,
            providerId: restore.agent,
            externalRefs: [],
          },
          operation: 'create',
          status: 'allocated',
        };
        return sessionFailure(
          invalidRun,
          'RUNTIME_RESTORE_FAILED',
          'expectedRuntimeEpoch must be a positive safe integer',
        );
      }
      const currentSession = sessionsByRunId.get(restore.runtimeRunId);
      if (currentSession) {
        let compatibleRefs = false;
        try {
          compatibleRefs =
            canonicalizeCreationFingerprint(currentSession.run.identity.externalRefs) ===
            canonicalizeCreationFingerprint(restore.externalRefs ?? []);
        } catch {
          compatibleRefs = false;
        }
        if (
          currentSession.run.identity.providerId === restore.agent &&
          currentSession.run.identity.creationRequestId === restore.creationRequestId &&
          currentSession.run.identity.runtimeEpoch === restore.expectedRuntimeEpoch + 1 &&
          compatibleRefs &&
          currentSession.info.terminalSessionId === restore.session.runtimeSessionId &&
          currentSession.info.nativeSession.id === restore.session.sessionId
        ) {
          return cloneAgentSessionInfo(currentSession.info);
        }
        return sessionFailure(
          currentSession.run,
          'RUNTIME_RUN_CONFLICT',
          `runtime run already has a different active terminal or native session: ${restore.runtimeRunId}`,
        );
      }

      let identity: RuntimeRunIdentity;
      try {
        identity = allocateRuntimeRunIdentity({
          providerId: restore.agent,
          creationRequestId: restore.creationRequestId,
          externalRefs: restore.externalRefs,
          runtimeRunId: restore.runtimeRunId,
          runtimeEpoch: restore.expectedRuntimeEpoch,
        });
      } catch (error) {
        if (!(error instanceof RuntimeIdentityError)) throw error;
        const invalidRun: ManagedRun =
          current ??
          ({
            identity: {
              runtimeRunId: restore.runtimeRunId,
              runtimeEpoch: restore.expectedRuntimeEpoch,
              providerId: restore.agent,
              externalRefs: [],
            },
            operation: 'create',
            status: 'allocated',
          } satisfies ManagedRun);
        return sessionFailure(invalidRun, error.code, error.message);
      }
      const provisional: ManagedRun = current ?? { identity, operation: 'create', status: 'allocated' as const };
      const continuation =
        restore.continuation === undefined ? undefined : AgentContinuationSchema.safeParse(restore.continuation);
      if (continuation !== undefined && (!continuation.success || continuation.data.providerId !== restore.agent)) {
        return sessionFailure(
          provisional,
          'RUNTIME_RESTORE_FAILED',
          `the continuation to restore is not a continuation of ${restore.agent}`,
        );
      }
      if (!options.creationRegistry) {
        return sessionFailure(
          provisional,
          'CREATION_CLAIM_STORE_UNAVAILABLE',
          'restoring a runtime run requires its durable creation registry',
        );
      }
      if (sessionsByTerminalId.has(restore.session.runtimeSessionId)) {
        return sessionFailure(
          provisional,
          'RUNTIME_RUN_CONFLICT',
          `terminal already has an active agent session: ${restore.session.runtimeSessionId}`,
        );
      }

      let restoredClaim;
      try {
        restoredClaim = await options.creationRegistry.incrementRuntimeEpoch({
          creationRequestId: restore.creationRequestId,
          runtimeRunId: restore.runtimeRunId,
          expectedRuntimeEpoch: restore.expectedRuntimeEpoch,
        });
      } catch (error) {
        report(error);
        return sessionFailure(provisional, 'RUNTIME_RESTORE_FAILED', 'durable runtime-run restoration failed');
      }
      if (!restoredClaim.advanced) {
        return sessionFailure(
          provisional,
          'RUNTIME_RESTORE_FAILED',
          `runtime epoch has already advanced to ${restoredClaim.claim.runtimeEpoch}; restore from that state instead`,
        );
      }

      const provider = providers.get(restore.agent);
      const kept = continuation !== undefined && continuation.success ? continuation.data : undefined;
      // the launch files are where the run's launch staged them, found by its id, and go at this run's end
      const stagingDir = stagingDirFor(restore.runtimeRunId);
      const run: ManagedRun = {
        identity: { ...identity, runtimeEpoch: restoredClaim.claim.runtimeEpoch },
        operation: restoredClaim.claim.operation,
        status: 'allocated',
        creationClaim: { ...restoredClaim.claim.ref },
        // the run continues as it was launched: a typed root's state and an imposter's mark outlive the host that
        // lost them, so the next continuation (and a resume of it) is the launch's, not `native` with no state
        ...(kept?.state === undefined ? {} : { continuationState: kept.state }),
        ...(kept === undefined ? {} : { launchImplementation: kept.implementation }),
        ...(stagingDir === undefined ? {} : { stagingDir }),
      };
      if (current?.monitor) removeRunMonitor(current);
      runs.set(run.identity.runtimeRunId, run);
      installRunMonitor(run);
      startRunMonitor(run);
      run.monitor?.updateRun('preparing', { alive: true });
      if (!provider) {
        await markRunTerminal(run, { kind: 'failed', code: 'AGENT_NOT_FOUND' });
        await recordRunStartFailure(run, 'restore', 'AGENT_NOT_FOUND');
        return sessionFailure(run, 'AGENT_NOT_FOUND', `unknown agent provider: ${restore.agent}`);
      }

      let claim: Pick<WorkspaceLease, 'releaseClaim' | 'currentConcurrentClaims'>;
      try {
        claim = reserveClaim(restore.workspace.identity, restore.workspace.mode);
      } catch (error) {
        if (error instanceof WorkspaceError) {
          if (error.code === 'WORKSPACE_CONFLICT') {
            await recordPolicyConflict(run, error.code, 'workspace-isolation');
          }
          if (restore.attaching) {
            removeRunMonitor(run);
            runs.delete(run.identity.runtimeRunId);
          } else {
            await markRunTerminal(run, { kind: 'failed', code: error.code });
          }
          await recordRunStartFailure(run, 'restore', error.code);
          return sessionFailure(run, error.code, error.message);
        }
        throw error;
      }
      const lease: WorkspaceLease = { workspace: restore.workspace, ...claim };
      try {
        await recordWorkspaceEvidence(run, restore.workspace);
        return manageSession(provider, restore.session, lease, run, {
          restored: true,
        });
      } catch (error) {
        await restore.session.dispose(restore.attaching ? { release: true } : undefined).catch(report);
        report(error);
        if (restore.attaching) {
          // The process is alive: its claim stays allocated (at the epoch this
          // restore advanced it to — the host re-syncs from the claim), and
          // only this runtime's provisional run and monitor are dropped.
          await recordRunStartFailure(run, 'restore', 'RUNTIME_RESTORE_FAILED');
          lease.releaseClaim();
          removeRunMonitor(run);
          runs.delete(run.identity.runtimeRunId);
          return sessionFailure(
            run,
            'RUNTIME_RESTORE_FAILED',
            'attached agent session could not be bound; the claim stays allocated for the live process',
          );
        }
        await markRunTerminal(run, { kind: 'failed', code: 'RUNTIME_RESTORE_FAILED' }, { deferFailureRetention: true });
        await recordRunStartFailure(run, 'restore', 'RUNTIME_RESTORE_FAILED');
        await finalizeWorkspace(run, lease, 'preparation-failure');
        retainTerminalFailure(run);
        return sessionFailure(run, 'RUNTIME_RESTORE_FAILED', 'restored agent session could not be bound');
      }
    },

    async attach(request: AttachAgentOptions): Promise<CreateAgentSessionResult> {
      if (disposed) throw new Error('agent runtime is disposed');
      const pending = (async (): Promise<CreateAgentSessionResult> => {
        const provisional: ManagedRun = runs.get(request.runtimeRunId) ?? {
          identity: {
            runtimeRunId: request.runtimeRunId,
            runtimeEpoch: request.expectedRuntimeEpoch,
            providerId: request.agent,
            creationRequestId: request.creationRequestId,
            externalRefs: [...(request.externalRefs ?? [])],
          },
          operation: 'create',
          status: 'allocated',
        };
        const provider = providers.get(request.agent);
        if (!provider) {
          return sessionFailure(provisional, 'AGENT_NOT_FOUND', `unknown agent provider: ${request.agent}`);
        }
        if (!provider.attachSession) {
          return sessionFailure(
            provisional,
            'ATTACH_UNSUPPORTED',
            `agent provider cannot attach to a running session: ${request.agent}`,
          );
        }
        // The continuation the host kept is read as a resume reads it, before anything is bound: the same provider,
        // an imposter only where the provider can launch one, and state only where it has a codec to restore it.
        let continuation: AgentContinuation | undefined;
        if (request.continuation !== undefined) {
          const parsed = AgentContinuationSchema.safeParse(request.continuation);
          if (!parsed.success) {
            return sessionFailure(
              provisional,
              'RUNTIME_RESTORE_FAILED',
              'the continuation the host kept does not parse',
            );
          }
          const refusal =
            parsed.data.providerId !== request.agent
              ? `the continuation the host kept is not a continuation of ${request.agent}`
              : parsed.data.implementation === 'imposter' &&
                  !launchProvidersById.get(request.agent)?.nativeInvocation?.imposter
                ? `agent provider cannot restore an imposter continuation: ${request.agent}`
                : parsed.data.state !== undefined && !provider.launch?.continuation
                  ? `agent provider cannot restore continuation state: ${request.agent}`
                  : undefined;
          if (refusal !== undefined) return sessionFailure(provisional, 'RUNTIME_RESTORE_FAILED', refusal);
          continuation = parsed.data;
        }
        let profile: AgentProfile | undefined;
        if (request.profile !== undefined) {
          // The process is already running under this account, signed out or not.
          const resolved = await resolveSessionProfile(request.agent, request.profile, { allowRetired: true });
          if ('error' in resolved) return sessionFailure(provisional, 'AGENT_PROFILE_NOT_FOUND', resolved.error);
          profile = resolved.profile;
        }
        // Identity is validated BEFORE anything is bound: a stale epoch, a
        // foreign or terminal claim, or a run this runtime already manages must
        // not take the live process's ingress port or build a workspace only to
        // be refused inside the restore.
        const already = sessionsByRunId.get(request.runtimeRunId);
        if (already) {
          let compatibleRefs = false;
          try {
            compatibleRefs =
              canonicalizeCreationFingerprint(already.run.identity.externalRefs) ===
              canonicalizeCreationFingerprint(request.externalRefs ?? []);
          } catch {
            // Invalid refs cannot identify an existing attachment.
          }
          if (
            already.run.identity.providerId === request.agent &&
            already.run.identity.creationRequestId === request.creationRequestId &&
            already.run.identity.runtimeEpoch === request.expectedRuntimeEpoch + 1 &&
            already.info.terminalSessionId === request.terminalSessionId &&
            already.info.nativeSession.id === request.sessionId &&
            compatibleRefs
          ) {
            return cloneAgentSessionInfo(already.info);
          }
          return sessionFailure(provisional, 'RUNTIME_RUN_CONFLICT', 'runtime run already has a different attachment');
        }
        if (sessionsByTerminalId.has(request.terminalSessionId)) {
          return sessionFailure(provisional, 'RUNTIME_RUN_CONFLICT', 'terminal already has an active agent session');
        }
        if (!options.creationRegistry) {
          return sessionFailure(
            provisional,
            'CREATION_CLAIM_STORE_UNAVAILABLE',
            'attach requires the durable creation registry the run was claimed in',
          );
        }
        let claim: CreationRequestClaim | undefined;
        try {
          claim = await options.creationRegistry.lookup({
            creationRequestId: request.creationRequestId,
            runtimeRunId: request.runtimeRunId,
          });
        } catch (error) {
          report(error);
          return sessionFailure(provisional, 'RUNTIME_RESTORE_FAILED', 'durable runtime-run claim could not be read');
        }
        if (!claim) {
          return sessionFailure(provisional, 'RUNTIME_RESTORE_FAILED', 'no durable claim exists for this run');
        }
        if (claim.state === 'terminal') {
          return sessionFailure(
            provisional,
            'RUNTIME_RESTORE_FAILED',
            'the durable runtime-run claim is terminal; it cannot be re-attached',
          );
        }
        if (claim.runtimeEpoch !== request.expectedRuntimeEpoch) {
          return sessionFailure(
            provisional,
            'RUNTIME_RESTORE_FAILED',
            `runtime epoch has already advanced to ${claim.runtimeEpoch}; restore from that state instead`,
          );
        }
        // The host's own launch options win; else the codec restores them from the continuation, as a resume does.
        let agentOptions = request.agentOptions;
        if (agentOptions === undefined && continuation !== undefined) {
          try {
            agentOptions = provider.launch?.continuation?.restore(continuation.state, { cwd: request.cwd });
          } catch (error) {
            report(error);
            return sessionFailure(
              provisional,
              'RUNTIME_RESTORE_FAILED',
              `agent provider could not restore the continuation's launch options: ${request.agent}`,
            );
          }
        }
        let session: AgentAdapterBinding;
        try {
          session = await provider.attachSession({
            runtimeRunId: request.runtimeRunId,
            sessionId: request.sessionId,
            runtimeSessionId: request.terminalSessionId,
            cwd: request.cwd,
            host: options.host,
            ...(request.ingress === undefined ? {} : { ingress: request.ingress }),
            agentOptions,
            ...(profile === undefined ? {} : { profile }),
            ...(request.attachRecord === undefined ? {} : { attachRecord: request.attachRecord }),
            ...(request.onAttachRecord === undefined ? {} : { onAttachRecord: request.onAttachRecord }),
            ...(request.replayAfter === undefined ? {} : { replayAfter: request.replayAfter }),
          });
        } catch (error) {
          report(error);
          // as a failed create's (`providerError`): only the adapter's own refusal carries words, its sentence held
          // to one line; any other error's text is the reporter's alone, and the failure says the generic sentence
          const failure = sessionFailure(
            provisional,
            'ATTACH_FAILED',
            isAgentAttachRefusedError(error)
              ? `agent provider could not attach to the running session: ${
                  boundSpawnThroughText(error.message.replace(/\r\n|\r|\n/gu, ' ')) || request.agent
                }`
              : 'agent provider could not attach to the running session',
          );
          // the adapter's word on what the host does instead, carried as it said it, and why, when that is a word
          // this copy knows (a host states it without the vendor's text)
          if (!isAgentAttachRefusedError(error)) return failure;
          // rv-el7-limits (3), ruled at its lean, C (James, 2026-11-06): the `refusal` carry.
          const why =
            error.code !== undefined && AGENT_ATTACH_REFUSAL_CODES.includes(error.code) ? error.code : undefined;
          return {
            ...failure,
            error: { ...failure.error, next: error.next, ...(why === undefined ? {} : { refusal: { code: why } }) },
          };
        }
        if (session.sessionId !== request.sessionId || session.runtimeSessionId !== request.terminalSessionId) {
          await session.dispose({ release: true }).catch(report);
          return sessionFailure(
            provisional,
            'ATTACH_FAILED',
            'agent provider attached a different native session or terminal than the host asked for',
          );
        }
        let workspace: Workspace;
        try {
          workspace = await createWorkspace({
            mode: request.workspace?.mode ?? 'direct',
            path: request.workspace?.path ?? request.cwd,
            baseRef: request.workspace?.baseRef,
            branchName: request.workspace?.branchName,
            resumeBranch: request.workspace?.resumeBranch,
            resumeRoot: request.workspace?.resumeRoot,
            workspacesRoot: request.workspace?.workspacesRoot,
          });
        } catch (error) {
          await session.dispose({ release: true }).catch(report);
          if (error instanceof WorkspaceError) return sessionFailure(provisional, error.code, error.message);
          throw error;
        }
        const restored = disposed
          ? sessionFailure(provisional, 'ATTACH_FAILED', 'runtime was disposed while attaching')
          : await this.restoreSession({
              creationRequestId: request.creationRequestId,
              runtimeRunId: request.runtimeRunId,
              expectedRuntimeEpoch: request.expectedRuntimeEpoch,
              agent: request.agent,
              session,
              workspace,
              attaching: true,
              ...(request.externalRefs === undefined ? {} : { externalRefs: request.externalRefs }),
              ...(continuation === undefined ? {} : { continuation }),
            });
        if ('error' in restored) {
          // Bindings are idempotent to dispose; a failure inside the bind path
          // already released it, every earlier refusal did not. A workspace this
          // attach materialized goes with it; one it merely resumed (an existing
          // worktree the live process may be working in) is never destroyed.
          await session.dispose({ release: true }).catch(report);
          if (request.workspace?.resumeRoot === undefined) await workspace.destroy().catch(report);
          return restored;
        }
        // The attach's own word, on its result alone: the run's kept info never carries it.
        const replay = request.replayAfter === undefined ? {} : await attachReplayOutcome(session);
        if (profile !== undefined) {
          const managed = sessionsByRunId.get(restored.runtimeRunId);
          if (managed) {
            bindRunProfile(managed.run, profile);
            managed.info.profileId = profile.id;
            if (profile.set !== undefined) managed.info.profileSetId = profile.set;
            return { ...cloneAgentSessionInfo(managed.info), ...replay };
          }
        }
        return { ...restored, ...replay };
      })();
      pendingCreations.add(pending);
      const clear = () => pendingCreations.delete(pending);
      pending.then(clear, clear);
      return pending;
    },

    cancelPrepared,

    async sweepStaging(sweep) {
      if (disposed) throw new Error('agent runtime is disposed');
      if (stagingRoot === undefined) return;
      const keep = new Set<string>(sweep.keep);
      let entries: string[];
      try {
        entries = await readdir(stagingRoot);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') report(error);
        return;
      }
      // This runtime's own runs are read after the listing: a run whose directory was listed was allocated before
      // it was made, so it is here unless it has ended, and a run that ended removed its own.
      const ownLive = (entry: string): boolean => {
        const run = runs.get(entry);
        return run !== undefined && run.status !== 'terminal';
      };
      await Promise.all(
        entries
          .filter((entry) => !keep.has(entry) && !ownLive(entry))
          .map((entry) => rm(join(stagingRoot, entry), { recursive: true, force: true }).catch(report)),
      );
    },

    runtimeRunInfo: (id) => {
      const run = runs.get(id);
      return run ? runInfo(run) : (terminalFailuresByRunId.get(id)?.info ?? terminalRunInfos.get(id));
    },
    monitorState: (id) =>
      sessionsByRunId.get(id)?.agent.monitor ??
      runs.get(id)?.monitor?.current() ??
      terminalFailuresByRunId.get(id)?.monitor.current(),
    monitorStates() {
      const states: AgentMonitorState[] = [];
      for (const [id, run] of runs) {
        // The same reading as monitorState(id): the live Agent's projection first.
        const state = sessionsByRunId.get(id)?.agent.monitor ?? run.monitor?.current();
        if (state) states.push(state);
      }
      for (const retained of terminalFailuresByRunId.values()) states.push(retained.monitor.current());
      return states;
    },
    observeMonitor(id) {
      const agent = sessionsByRunId.get(id)?.agent;
      if (agent) return agent.observeMonitor();
      const monitor = runs.get(id)?.monitor ?? terminalFailuresByRunId.get(id)?.monitor;
      if (!monitor) throw new Error(`monitor not found: ${id}`);
      return monitor.observe();
    },
    onMonitorState(listener) {
      monitorStateListeners.add(listener);
      return () => monitorStateListeners.delete(listener);
    },
    onMonitorNotification(listener) {
      monitorNotificationListeners.add(listener);
      return () => monitorNotificationListeners.delete(listener);
    },
    onMonitorRemoved(listener) {
      monitorRemovedListeners.add(listener);
      return () => monitorRemovedListeners.delete(listener);
    },
    async acknowledgeFailureBlocker(runtimeRunId, blockerId) {
      const acknowledgmentKey = `${runtimeRunId}\0${blockerId}`;
      if (acknowledgedFailureBlockers.has(acknowledgmentKey)) return true;
      const retained = terminalFailuresByRunId.get(runtimeRunId);
      const monitor = retained?.monitor;
      if (!retained || !monitor || monitor.current().alive || !monitor.acknowledgeFailure(blockerId)) return false;
      acknowledgedFailureBlockers.add(acknowledgmentKey);
      if (acknowledgedFailureBlockers.size > MAX_ACKNOWLEDGED_FAILURE_BLOCKERS) {
        const oldest = acknowledgedFailureBlockers.values().next().value as string | undefined;
        if (oldest) acknowledgedFailureBlockers.delete(oldest);
      }
      removeTerminalFailure(runtimeRunId);
      return true;
    },
    recordingStatus: (): ActionRecorderStatus | undefined => options.recorder?.status(),
    onRecordingStatus(listener) {
      return options.recorder?.onStatus(listener) ?? (() => undefined);
    },
    sessionInfo: (id) => {
      const info = sessionsByTerminalId.get(id)?.info;
      return info ? cloneAgentSessionInfo(info) : undefined;
    },
    sessionState: (id) => sessionsByTerminalId.get(id)?.agent.state,
    observationLevel: (id) => sessionsByTerminalId.get(id)?.agent.observationLevel,

    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    onAccountUsage(listener) {
      accountUsageListeners.add(listener);
      return () => accountUsageListeners.delete(listener);
    },

    async submitPrompt(runtimeSessionId, submission): Promise<PromptReceipt> {
      const managed = sessionsByTerminalId.get(runtimeSessionId);
      if (!managed) return { status: 'rejected', reason: 'agent session not found' };
      return managed.agent.submitPrompt(submission);
    },

    async workspaceDiff(runtimeSessionId) {
      return (await sessionsByTerminalId.get(runtimeSessionId)?.workspace.diff()) ?? null;
    },

    async handleProcessExit(runtimeSessionId, exit) {
      const managed = sessionsByTerminalId.get(runtimeSessionId);
      return managed ? closeManaged(managed, exit) : undefined;
    },

    async dispose(disposeOptions) {
      if (disposed) return [];
      disposed = true;
      const detach = disposeOptions?.detach === true;
      prewarmAbort.abort();
      modelDiscoveryAbort.abort();
      await Promise.allSettled([...pendingModelDiscoveries]);
      await Promise.allSettled([...pendingPrewarms.values()]);
      await Promise.allSettled([...pendingCreations]);
      const pendingAdoptions = [...preparations.values()]
        .filter((preparation) => preparation.status === 'adopting')
        .map((preparation) => preparation.adoption!);
      await Promise.all(pendingAdoptions);
      await Promise.all(
        [...preparations.values()]
          .filter((preparation) => preparation.status === 'prepared')
          .map((preparation) => destroyUnusedPreparation(preparation, 'cancelled')),
      );
      const finals = await Promise.all(
        [...sessionsByTerminalId.values()].map((managed) => closeManaged(managed, undefined, { detach })),
      );
      for (const unsubscribe of providerAccountUsageUnsubs) {
        try {
          unsubscribe();
        } catch (error) {
          report(error);
        }
      }
      // a detach released every binding: a provider keeps what the released processes still use
      await Promise.all(
        [...providers.values()].map((provider) => Promise.resolve(provider.dispose?.({ detach })).catch(report)),
      );
      for (const run of runs.values()) removeRunMonitor(run);
      for (const runtimeRunId of [...terminalFailuresByRunId.keys()]) removeTerminalFailure(runtimeRunId, false);
      terminalRunInfos.clear();
      listeners.clear();
      monitorStateListeners.clear();
      monitorNotificationListeners.clear();
      monitorRemovedListeners.clear();
      accountUsageListeners.clear();
      profileListeners.clear();
      profileRegistryForDispose?.dispose();
      inventory.invalidate();
      releaseCache.clear();
      return finals.filter((value): value is AgentWorkspaceFinal => value !== undefined);
    },
  };
  return runtime;
}
