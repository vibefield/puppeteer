/** Complete OpenCode native-TUI recipe: private backend + REST/SSE + exact attach. */

import { randomUUID } from 'node:crypto';
import { openCodeV2Environment, startOpenCodeV2Backend } from './launch/v2.js';
import { OpenCodeV2Client } from './transport/client-v2.js';
import { OpenCodeV2Normalizer } from './normalization/pipeline-v2.js';
import { sameOpenCodeDirectory } from './launch/directory.js';
import {
  AgentLaunchRefusedError,
  type AgentEvent,
  type AgentAdapterBinding,
  type AgentTuiSessionOptions,
  type TerminalSpec,
} from '@vibefield/puppeteer-core';
import type { AdapterMonitorObservationBatch } from '@vibefield/puppeteer-core/monitor-spi';
import { startOpenCodeBackend, type OpenCodeBackend } from './launch/backend.js';
import { withoutOpenCodeServerPasswords } from './launch/credentials.js';
import {
  OpenCodeClient,
  type OpenCodeModelSelection,
  type OpenCodePermissionRequest,
  type OpenCodeQuestionRequest,
  type OpenCodeSessionInfo,
} from './transport/client.js';
import { OPENCODE_LAUNCH_FLAGS, resolveOpenCodeExecutable } from './detection.js';
import { OpenCodeEventStream, type OpenCodeSseRecord } from './transport/event-stream.js';
import {
  projectOpenCodeChild,
  projectOpenCodeHistory,
  projectOpenCodePermission,
  projectOpenCodeQuestion,
  projectOpenCodeStatus,
} from './observation/history.js';
import {
  OpenCodeNormalizer,
  type NormalizeOpenCodeOptions,
  type OpenCodeNormalizedEvent,
} from './normalization/pipeline.js';
import { OpenCodeMonitorEvidence } from './normalization/monitor.js';
import { OpenCodeEventSource, runtimeOpenCodeEvent } from './services/event-source.js';
import { OpenCodePromptService } from './services/prompt.js';

export { OpenCodePromptConfirmationGate } from './services/prompt.js';

export interface CreateOpenCodeTuiSessionOptions extends AgentTuiSessionOptions {
  /** OpenCode executable (default `PUPPETEER_OPENCODE_BIN`, then `opencode`). */
  executable?: string | undefined;
  /** Opt into OpenCode 2.5.1 with a dedicated absolute data directory. Its separate database never opens the 1.x store. */
  experimentalV2DataHome?: string | undefined;
  /**
   * Extra environment shared by the private backend and attached native TUI. The backend takes it over
   * the host's helper environment when the host composes one (`AgentHost.helperEnvironment`).
   */
  env?: Record<string, string> | undefined;
  title?: string | undefined;
  agent?: string | undefined;
  model?: OpenCodeModelSelection | undefined;
  permission?: unknown[] | undefined;
  contextWindowCapacityTokens?: number | undefined;
  promptConfirmationTimeoutMs?: number | undefined;
  backendStartupTimeoutMs?: number | undefined;
  backendShutdownTimeoutMs?: number | undefined;
  reconnectDelayMs?: number | undefined;
}

export interface OpenCodeTuiSession extends AgentAdapterBinding {
  backendOrigin(): string;
  backendPid(): number | undefined;
  backendRunning(): boolean;
  reconcile(): Promise<void>;
  abort(): Promise<boolean>;
  replyPermission(requestID: string, reply: 'once' | 'always' | 'reject'): Promise<boolean>;
  replyQuestion(requestID: string, answers: string[][]): Promise<boolean>;
  rejectQuestion(requestID: string): Promise<boolean>;
  trackedDiff(): Promise<unknown[]>;
}

export interface PreparedOpenCodeTuiSession {
  readonly sessionId: string;
  readonly launch: TerminalSpec;
  adopt(runtimeSessionId: string): Promise<OpenCodeTuiSession>;
  dispose(): Promise<void>;
}

function toPromptModel(model: OpenCodeSessionInfo['model']): OpenCodeModelSelection | undefined {
  if (!model) return undefined;
  return {
    providerID: model.providerID,
    modelID: model.id,
    ...(model.variant ? { variant: model.variant } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function userMessageID(record: OpenCodeSseRecord): string | undefined {
  if (record.type !== 'message.updated') return undefined;
  const info = isRecord(record.properties.info) ? record.properties.info : undefined;
  return info?.role === 'user' && typeof info.id === 'string' ? info.id : undefined;
}

function recordSessionID(record: OpenCodeSseRecord): string | undefined {
  const info = isRecord(record.properties.info) ? record.properties.info : undefined;
  const direct =
    typeof record.properties.sessionID === 'string'
      ? record.properties.sessionID
      : typeof info?.sessionID === 'string'
        ? info.sessionID
        : undefined;
  if (direct) return direct;
  if (
    typeof info?.id === 'string' &&
    (record.type === 'session.created' || record.type === 'session.updated' || record.type === 'session.deleted')
  ) {
    return info.id;
  }
  return undefined;
}

function sessionModelFromRecord(record: OpenCodeSseRecord): OpenCodeModelSelection | undefined {
  if (record.type !== 'session.updated' && record.type !== 'session.created') return undefined;
  const info = isRecord(record.properties.info) ? record.properties.info : undefined;
  const model = isRecord(info?.model) ? info.model : undefined;
  if (typeof model?.providerID !== 'string' || typeof model.id !== 'string') return undefined;
  return {
    providerID: model.providerID,
    modelID: model.id,
    ...(typeof model.variant === 'string' ? { variant: model.variant } : {}),
  };
}

/** Prepare the private service, exact native session, observer, and attach recipe. */
export async function prepareOpenCodeTuiSession(
  options: CreateOpenCodeTuiSessionOptions,
): Promise<PreparedOpenCodeTuiSession> {
  if (options.experimentalV2DataHome !== undefined) return prepareV2(options, options.experimentalV2DataHome);
  const executable = resolveOpenCodeExecutable(options.executable);
  let backend: OpenCodeBackend | undefined;
  let stream: OpenCodeEventStream | undefined;
  let disposed = false;

  // `serve` runs the agent's turns and tools: under a host that composes a helper environment
  // it gets the agent's, never this process's own.
  const helperEnvironment = options.host.helperEnvironment?.(options.env ?? {});
  try {
    backend = await startOpenCodeBackend({
      executable,
      ...(helperEnvironment ? { env: helperEnvironment, inheritEnvironment: false } : { env: options.env }),
      startupTimeoutMs: options.backendStartupTimeoutMs,
      shutdownTimeoutMs: options.backendShutdownTimeoutMs,
    });
    const client = new OpenCodeClient({
      origin: backend.origin,
      directory: options.cwd,
      username: backend.username,
      password: backend.password,
    });
    const provisionalSessionID = `opencode-pending-${randomUUID()}`;
    let sessionInfo: OpenCodeSessionInfo | undefined;
    let normalizer: OpenCodeNormalizer | undefined;
    let liveReady = false;
    let promptModel = options.model;
    let promptAgent = options.agent ?? 'build';
    const events = new OpenCodeEventSource({
      sessionId: () => sessionInfo?.id ?? provisionalSessionID,
      nativeSessionId: () => sessionInfo?.id,
    });
    const prompts = new OpenCodePromptService({
      client,
      sessionId: () => sessionInfo?.id ?? provisionalSessionID,
      agent: () => promptAgent,
      model: () => promptModel,
      confirmationTimeoutMs: options.promptConfirmationTimeoutMs,
      isDisposed: () => disposed,
    });
    const confirmationGate = prompts.confirmations;
    let droppedBufferedRecords = 0;
    const bufferedRecords: OpenCodeSseRecord[] = [];
    const MAX_BUFFERED_RECORDS = 4096;
    const monitorEvidence = new OpenCodeMonitorEvidence({
      nativeSessionId: () => sessionInfo?.id,
      contextWindowCapacityTokens: options.contextWindowCapacityTokens,
    });

    const emitMonitorBatch = (batch: AdapterMonitorObservationBatch | null): void => {
      if (!batch || disposed) return;
      events.publish({
        event: { type: 'monitor:batch', batch },
        timestamp: batch.observedAt,
        source: 'native-protocol',
        confidence: 'authoritative',
        nativeEvent: batch,
      });
    };

    const capabilitiesBatch = monitorEvidence.capabilitiesBatch(new Date().toISOString());
    emitMonitorBatch(capabilitiesBatch);
    emitMonitorBatch(
      monitorEvidence.configuredBatch(
        { cwd: options.cwd, agent: options.agent ?? 'build', ...(options.model ? { model: options.model } : {}) },
        new Date().toISOString(),
      ),
    );

    const publishNormalized = (normalized: OpenCodeNormalizedEvent): void => {
      if (disposed) return;
      if (normalized.event.type === 'turn:started' && normalized.promptId) {
        confirmationGate.confirm(normalized.promptId, normalized.turnId ?? normalized.promptId);
      }
      events.publish(normalized);
    };

    const publishRuntime = (event: AgentEvent, nativeEvent: unknown): void => {
      if (!disposed) events.publish(runtimeOpenCodeEvent(event, nativeEvent));
    };

    const ingest = (
      record: OpenCodeSseRecord,
      normalizeOptions: NormalizeOpenCodeOptions = {},
      monitorPhase: 'bootstrap' | 'live' | 'resync' = normalizeOptions.replay ? 'bootstrap' : 'live',
    ): void => {
      const exactPromptID = userMessageID(record);
      if (exactPromptID) confirmationGate.confirm(exactPromptID);
      const rootRecord = recordSessionID(record) === sessionInfo?.id;
      const changedModel = rootRecord ? sessionModelFromRecord(record) : undefined;
      if (changedModel) promptModel = changedModel;
      const info = isRecord(record.properties.info) ? record.properties.info : undefined;
      if (rootRecord && typeof info?.agent === 'string') promptAgent = info.agent;
      emitMonitorBatch(monitorEvidence.recordBatch(record, new Date().toISOString(), monitorPhase));
      for (const normalized of normalizer?.normalize(record, normalizeOptions) ?? []) publishNormalized(normalized);
    };

    const reconcile = async (phase: 'bootstrap' | 'resync' = liveReady ? 'resync' : 'bootstrap'): Promise<void> => {
      if (!normalizer || !sessionInfo || disposed) return;
      const [info, messages, statuses, permissions, questions, children] = await Promise.all([
        client.getSession(sessionInfo.id),
        client.listMessages(sessionInfo.id),
        client.getStatuses(),
        client.listPermissions(),
        client.listQuestions(),
        client.listChildren(sessionInfo.id),
      ]);
      if (info.id !== sessionInfo.id) throw new Error(`OpenCode hydration returned unexpected session ${info.id}`);
      const currentChildren = children.filter((child) => child.parentID === info.id);
      const childMessages = await Promise.all(currentChildren.map((child) => client.listMessages(child.id)));
      sessionInfo = info;
      promptModel = options.model ?? toPromptModel(info.model) ?? promptModel;
      if (info.agent) promptAgent = info.agent;
      emitMonitorBatch(monitorEvidence.sessionBatch(info, new Date().toISOString(), phase));
      for (const normalized of normalizer.normalizeSession(info, {
        replay: true,
        nativeEvent: { type: 'http/session.get', body: info },
      })) {
        publishNormalized(normalized);
      }
      for (const child of currentChildren) {
        const projection = projectOpenCodeChild(child);
        ingest(projection.record, { replay: true, nativeEvent: projection.nativeEvent }, phase);
      }
      for (const projection of projectOpenCodeHistory(messages)) {
        ingest(projection.record, { replay: true, nativeEvent: projection.nativeEvent }, phase);
      }
      for (let index = 0; index < currentChildren.length; index++) {
        const child = currentChildren[index]!;
        for (const projection of projectOpenCodeHistory(childMessages[index] ?? [])) {
          ingest(projection.record, { replay: true, nativeEvent: projection.nativeEvent }, phase);
        }
        const childStatus = projectOpenCodeStatus(child.id, statuses[child.id]);
        ingest(childStatus.record, { replay: true, nativeEvent: childStatus.nativeEvent }, phase);
      }
      const observedSessions = new Set([info.id, ...currentChildren.map((child) => child.id)]);
      for (const request of permissions.filter((entry: OpenCodePermissionRequest) =>
        observedSessions.has(entry.sessionID),
      )) {
        const projection = projectOpenCodePermission(request);
        ingest(projection.record, { replay: true, nativeEvent: projection.nativeEvent }, phase);
      }
      for (const request of questions.filter((entry: OpenCodeQuestionRequest) =>
        observedSessions.has(entry.sessionID),
      )) {
        const projection = projectOpenCodeQuestion(request);
        ingest(projection.record, { replay: true, nativeEvent: projection.nativeEvent }, phase);
      }
      const status = projectOpenCodeStatus(info.id, statuses[info.id]);
      ingest(status.record, { replay: true, nativeEvent: status.nativeEvent }, phase);
      emitMonitorBatch(
        monitorEvidence.childrenSnapshotBatch(currentChildren, statuses, new Date().toISOString(), phase),
      );
    };

    const resynchronize = async (): Promise<void> => {
      emitMonitorBatch(monitorEvidence.railRecoveringBatch(new Date().toISOString()));
      try {
        await reconcile('resync');
        emitMonitorBatch(monitorEvidence.railReadyBatch(new Date().toISOString()));
      } catch (error) {
        emitMonitorBatch(
          monitorEvidence.railUnavailableBatch(
            new Date().toISOString(),
            `OpenCode durable resync failed: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
        throw error;
      }
    };

    stream = new OpenCodeEventStream({
      client,
      reconnectDelayMs: options.reconnectDelayMs,
      async onOpen({ reconnect }) {
        if (reconnect && normalizer) await resynchronize();
      },
      onRecord(record) {
        if (!liveReady) {
          if (bufferedRecords.length >= MAX_BUFFERED_RECORDS) {
            bufferedRecords.shift();
            droppedBufferedRecords += 1;
          }
          bufferedRecords.push(record);
          return;
        }
        ingest(record);
      },
      onMalformed(data, error) {
        publishRuntime(
          { type: 'adapter:native-event', adapter: 'opencode', nativeType: 'malformed-sse-record' },
          { data, error: error.message },
        );
      },
      onError(error) {
        emitMonitorBatch(monitorEvidence.railUnavailableBatch(new Date().toISOString(), error.message));
        publishRuntime(
          { type: 'adapter:native-event', adapter: 'opencode', nativeType: 'sse-disconnected' },
          { message: error.message },
        );
      },
    });
    await stream.start();

    if (options.resume) {
      sessionInfo = await client.getSession(options.resume);
      if (!(await sameOpenCodeDirectory(sessionInfo.directory, options.cwd))) {
        throw new Error(`OpenCode session ${options.resume} belongs to ${sessionInfo.directory}, not ${options.cwd}`);
      }
    } else {
      sessionInfo = await client.createSession({
        ...(options.title ? { title: options.title } : {}),
        ...(options.model
          ? {
              model: {
                providerID: options.model.providerID,
                id: options.model.modelID,
                ...(options.model.variant ? { variant: options.model.variant } : {}),
              },
            }
          : {}),
        ...(options.permission ? { permission: options.permission } : {}),
      });
    }
    normalizer = new OpenCodeNormalizer({
      sessionID: sessionInfo.id,
      contextWindowCapacityTokens: options.contextWindowCapacityTokens,
    });
    promptModel = options.model ?? toPromptModel(sessionInfo.model);
    if (sessionInfo.agent) promptAgent = sessionInfo.agent;
    emitMonitorBatch(monitorEvidence.sessionBatch(sessionInfo, new Date().toISOString(), 'bootstrap'));
    for (const normalized of normalizer.normalizeSession(sessionInfo, {
      replay: options.resume !== undefined,
      nativeEvent: {
        type: options.resume ? 'http/session.get' : 'http/session.create',
        body: sessionInfo,
      },
    })) {
      publishNormalized(normalized);
    }
    await reconcile('bootstrap');
    liveReady = true;
    for (const record of bufferedRecords.splice(0)) ingest(record, {}, 'bootstrap');
    if (droppedBufferedRecords > 0) {
      publishRuntime(
        { type: 'adapter:native-event', adapter: 'opencode', nativeType: 'initial-sse-buffer-overflow' },
        { droppedRecords: droppedBufferedRecords },
      );
    }
    publishRuntime({ type: 'session:ready' }, { type: 'opencode-adapter-ready', origin: backend.origin });

    const sessionID = sessionInfo.id;
    // The TUI carries this backend's password alone: a password in the caller's env is not Puppeteer's to forward.
    const launchEnvironment: Record<string, string> = {
      ...withoutOpenCodeServerPasswords(options.env),
      OPENCODE_SERVER_USERNAME: backend.username,
      OPENCODE_SERVER_PASSWORD: backend.password,
    };
    const launch: TerminalSpec = {
      command: executable,
      args: [
        OPENCODE_LAUNCH_FLAGS.attach,
        backend.origin,
        OPENCODE_LAUNCH_FLAGS.directory,
        options.cwd,
        OPENCODE_LAUNCH_FLAGS.session,
        sessionID,
        OPENCODE_LAUNCH_FLAGS.pure,
      ],
      cwd: options.cwd,
      env: launchEnvironment,
    };

    return prepareBinding({
      sessionID,
      launch,
      backend,
      events,
      prompts,
      stream,
      isDisposed: () => disposed,
      markDisposed: () => {
        disposed = true;
      },
      controls: {
        reconcile: resynchronize,
        abort: () => client.abort(sessionID),
        replyPermission: (requestID, reply) => client.replyPermission(requestID, reply),
        replyQuestion: (requestID, answers) => client.replyQuestion(requestID, answers),
        rejectQuestion: (requestID) => client.rejectQuestion(requestID),
        trackedDiff: () => client.getTrackedDiff(),
      },
    });
  } catch (error) {
    disposed = true;
    await stream?.stop().catch(() => undefined);
    await backend?.dispose().catch(() => undefined);
    throw error;
  }
}

export async function createOpenCodeTuiSession(options: CreateOpenCodeTuiSessionOptions): Promise<OpenCodeTuiSession> {
  const prepared = await prepareOpenCodeTuiSession(options);
  try {
    const { runtimeSessionId } = await options.host.spawnTerminal(prepared.launch);
    return await prepared.adopt(runtimeSessionId);
  } catch (error) {
    await prepared.dispose();
    throw error;
  }
}

function prepareBinding({
  sessionID,
  launch,
  backend,
  events,
  prompts,
  stream,
  isDisposed,
  markDisposed,
  controls,
}: {
  sessionID: string;
  launch: TerminalSpec;
  backend: OpenCodeBackend;
  events: OpenCodeEventSource;
  prompts: OpenCodePromptService;
  stream: OpenCodeEventStream;
  isDisposed: () => boolean;
  markDisposed: () => void;
  controls: Pick<
    OpenCodeTuiSession,
    'reconcile' | 'abort' | 'replyPermission' | 'replyQuestion' | 'rejectQuestion' | 'trackedDiff'
  >;
}): PreparedOpenCodeTuiSession {
  let adoptedRuntimeSessionId: string | undefined;
  let adoptedSession: OpenCodeTuiSession | undefined;

  const disposeOwned = async (): Promise<void> => {
    if (isDisposed()) return;
    markDisposed();
    prompts.dispose();
    await stream.stop();
    await backend.dispose();
    events.close();
  };

  return {
    sessionId: sessionID,
    launch,
    async adopt(runtimeSessionId): Promise<OpenCodeTuiSession> {
      if (isDisposed()) throw new Error('prepared OpenCode session is disposed');
      if (adoptedRuntimeSessionId && adoptedRuntimeSessionId !== runtimeSessionId) {
        throw new Error(`prepared OpenCode session is already adopted by ${adoptedRuntimeSessionId}`);
      }
      if (adoptedSession) return adoptedSession;
      adoptedRuntimeSessionId = runtimeSessionId;
      adoptedSession = {
        sessionId: sessionID,
        runtimeSessionId,
        observationLevel: () => 'structured',
        events: {
          onCandidate(listener) {
            if (isDisposed()) return () => undefined;
            return events.onCandidate(listener);
          },
        },
        services: {
          prompt: {
            submit(submission) {
              return prompts.submit(submission);
            },
          },
        },
        backendOrigin: () => backend.origin,
        backendPid: () => backend.pid,
        backendRunning: () => backend.running(),
        ...controls,
        dispose: disposeOwned,
      };
      return adoptedSession;
    },
    dispose: disposeOwned,
  };
}

async function prepareV2(
  options: CreateOpenCodeTuiSessionOptions,
  dataHome: string,
): Promise<PreparedOpenCodeTuiSession> {
  // A resumed session retains its existing rules. Refuse overrides before opening its database or starting a TUI.
  if (
    options.resume !== undefined &&
    (options.permission !== undefined || options.agent !== undefined || options.model !== undefined)
  ) {
    throw new AgentLaunchRefusedError(
      'UNSUPPORTED_RESUME_OPTIONS',
      'OpenCode 2 keeps saved permissions, agent and model on resume, so start a new session to choose different settings',
    );
  }
  const environment = { ...withoutOpenCodeServerPasswords(options.env), ...openCodeV2Environment(dataHome) };
  if (
    options.env?.PUPPETEER_IMPOSTER_HOME ||
    (options.env?.XDG_DATA_HOME && !(await sameOpenCodeDirectory(options.env.XDG_DATA_HOME, dataHome)))
  ) {
    throw new AgentLaunchRefusedError(
      'INVALID_DATA_HOME',
      'The selected OpenCode profile conflicts with the experimental data directory',
    );
  }
  const helper = options.host.helperEnvironment?.(environment);
  const backend = await startOpenCodeV2Backend(
    {
      executable: options.executable,
      cwd: options.cwd,
      env: helper ?? environment,
      inheritEnvironment: !helper,
      startupTimeoutMs: options.backendStartupTimeoutMs,
      shutdownTimeoutMs: options.backendShutdownTimeoutMs,
    },
    dataHome,
  );
  let stream: OpenCodeEventStream | undefined;
  let disposed = false;
  try {
    const client = new OpenCodeV2Client({
      origin: backend.origin,
      directory: options.cwd,
      username: backend.username,
      password: backend.password,
    });
    const session =
      options.resume !== undefined
        ? await client.getSession(options.resume)
        : await client.createSession({
            ...(options.title ? { title: options.title } : {}),
            ...(options.agent ? { agent: options.agent } : {}),
            ...(options.permission ? { permissions: options.permission } : {}),
            ...(options.model
              ? {
                  model: {
                    providerID: options.model.providerID,
                    id: options.model.modelID,
                    ...(options.model.variant ? { variant: options.model.variant } : {}),
                  },
                }
              : {}),
          });
    if (!(await sameOpenCodeDirectory(session.location.directory, options.cwd))) {
      throw new Error('OpenCode 2 session does not belong to the requested workspace');
    }
    const sessionID = session.id;
    const events = new OpenCodeEventSource({ sessionId: () => sessionID, nativeSessionId: () => sessionID });
    const prompts = new OpenCodePromptService({
      client,
      sessionId: () => sessionID,
      agent: () => options.agent ?? 'build',
      model: () => options.model,
      confirmationTimeoutMs: options.promptConfirmationTimeoutMs,
      isDisposed: () => disposed,
    });
    const normalizer = new OpenCodeV2Normalizer(sessionID, options.contextWindowCapacityTokens);
    const publish = (batch: OpenCodeNormalizedEvent[]) => {
      if (!disposed) for (const event of batch) events.publish(event);
    };
    const reconcile = async () => publish(normalizer.reconcile(await client.snapshot(sessionID)));
    publish(normalizer.start(session, options.resume !== undefined));
    stream = new OpenCodeEventStream({
      client,
      path: '/api/event',
      envelope: { payloadKey: 'data', encodedPayload: true, durableKey: 'durable' },
      reconnectDelayMs: options.reconnectDelayMs,
      // This volatile feed has no cursor. Read REST while the newly opened stream buffers live records.
      onOpen: reconcile,
      onSequenceGap: async (gap) => {
        if (gap.aggregateID === sessionID && !gap.acrossReconnect) await reconcile();
      },
      onRecord(native) {
        const data = native.properties;
        if (
          native.type === 'session.inbox.enqueued' &&
          data.sessionID === sessionID &&
          (!native.durable || native.durable.aggregateID === sessionID) &&
          isRecord(data.item) &&
          data.item.type === 'user' &&
          typeof data.inboxID === 'string'
        )
          prompts.confirmations.confirm(data.inboxID, null);
        publish(normalizer.normalize(native));
      },
      onMalformed(data, error) {
        events.publish(
          runtimeOpenCodeEvent(
            { type: 'adapter:native-event', adapter: 'opencode', nativeType: 'malformed-sse-record' },
            { data, error: error.message },
          ),
        );
      },
      onError(error) {
        events.publish(
          runtimeOpenCodeEvent(
            { type: 'adapter:native-event', adapter: 'opencode', nativeType: 'sse-disconnected' },
            { message: error.message },
          ),
        );
      },
    });
    await stream.start();
    events.publish(
      runtimeOpenCodeEvent({ type: 'session:ready' }, { type: 'opencode-adapter-ready', origin: backend.origin }),
    );
    return prepareBinding({
      sessionID,
      events,
      prompts,
      backend,
      stream,
      isDisposed: () => disposed,
      markDisposed: () => {
        disposed = true;
      },
      launch: {
        command: backend.executable,
        args: ['--server', backend.origin, '--session', sessionID, options.cwd],
        cwd: options.cwd,
        env: { ...environment, OPENCODE_PASSWORD: backend.password, OPENCODE_SERVER_PASSWORD: backend.password },
      },
      controls: {
        reconcile,
        abort: () => client.abort(sessionID),
        replyPermission: (id, reply) => client.replyPermission(sessionID, id, reply),
        replyQuestion: (id, answers) => client.replyQuestion(sessionID, id, answers),
        rejectQuestion: (id) => client.replyQuestion(sessionID, id),
        trackedDiff: () => client.trackedDiff(),
      },
    });
  } catch (error) {
    disposed = true;
    await stream?.stop().catch(() => undefined);
    await backend.dispose().catch(() => undefined);
    throw error;
  }
}
