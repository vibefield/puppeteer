/** Grok native-store and ACP facts projected onto the monitor SPI. */

import { randomUUID } from 'node:crypto';
import type { ActorRunRef, AdapterEventCandidate, AgentEvent, MonitorMetricFamily } from '@vibefield/puppeteer-core';
import type {
  AdapterMonitorObservationBatch,
  EvidenceRef,
  MonitorFamilyUpdate,
  MonitorFamilyValueMap,
  ObservationCapability,
  ObservationCoverage,
} from '@vibefield/puppeteer-core/monitor-spi';
import type { GrokObservedEvent } from './types.js';
import { GROK_CONTRACT, GROK_MONITOR_CAPABILITIES } from './monitor-capabilities.js';
import { decodeGrokQueueChanged, GROK_QUEUE_CHANGED_METHOD } from './queue.js';
import { GrokUsageEvidence, type GrokResponseIdentity } from './usage.js';

export { GROK_MONITOR_CAPABILITIES } from './monitor-capabilities.js';

const rec = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
const str = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);
const finiteNonNegative = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;

function upsert<F extends MonitorMetricFamily>(
  family: F,
  key: string,
  value: MonitorFamilyValueMap[F],
): MonitorFamilyUpdate {
  return { family, operation: 'upsert', key, value } as MonitorFamilyUpdate;
}

function retract(family: MonitorMetricFamily, key: string): MonitorFamilyUpdate {
  return { family, operation: 'retract', key } as MonitorFamilyUpdate;
}

function nestedUpdate(
  value: unknown,
): { params: Record<string, unknown>; update: Record<string, unknown> } | undefined {
  const carrier = rec(value);
  if (!carrier) return undefined;
  const params = rec(carrier.params) ?? carrier;
  const update = rec(params.update);
  return update ? { params, update } : undefined;
}

/** A control candidate's ACP frame: an extension's `{ method, params }`, or bare `session/update` params. */
function controlFrame(value: unknown): { method?: string; params: Record<string, unknown> } | undefined {
  const carrier = rec(value);
  if (!carrier) return undefined;
  const method = str(carrier.method);
  const params = rec(carrier.params);
  return method && params ? { method, params } : { params: carrier };
}

function sessionUpdate(value: unknown): string | undefined {
  return str(nestedUpdate(value)?.update.sessionUpdate);
}

function safeMode(value: unknown): string | undefined {
  if (typeof value === 'string' && value) return value;
  const object = rec(value);
  return str(object?.id) ?? str(object?.value) ?? str(object?.type);
}

function interactionKind(value: string | undefined): 'permission' | 'choice' | 'mixed' {
  if (value === 'permission') return 'permission';
  if (value === 'plan_approval') return 'choice';
  return 'mixed';
}

export interface GrokConfiguredIntent {
  cwd?: string;
  model?: string;
  permissionMode?: string;
  sandbox?: string;
}

export interface GrokMonitorEvidenceOptions {
  nativeSessionId: () => string;
  epoch?: string;
}

/** Stateful projector; raw Grok payloads remain attached as candidate evidence. */
export class GrokMonitorEvidence {
  private readonly epoch: string;
  private sequence = 0;
  private contextCapacity: number | undefined;
  private activePromptId: string | undefined;
  private readonly usage = new GrokUsageEvidence();
  private readonly childTypes = new Map<string, string | undefined>();
  /** `child_session_id` → `subagent_id`, from `subagent_spawned`. */
  private readonly childSessions = new Map<string, string>();
  /** Per session (the bound one or a child): the native prompt it is running. */
  private readonly runningPrompts = new Map<string, string>();
  /** Per child session: the prompt whose turn is projected as the subagent's activity. */
  private readonly childTurns = new Map<string, string>();
  /** Open work only a replay showed, from either rail. Anything live takes its item off. */
  private readonly replayInteractions = new Set<string>();
  /** Subagent id → child session id. */
  private readonly replayActors = new Map<string, string | undefined>();
  private replayCompaction = false;

  constructor(private readonly options: GrokMonitorEvidenceOptions) {
    this.epoch = options.epoch ?? `grok:${randomUUID()}`;
  }

  private actor(subagentId: string, childSessionId?: string): ActorRunRef {
    const root = this.options.nativeSessionId();
    return {
      rootSessionKey: root,
      runKey: `${root}:actor:${subagentId}`,
      role: 'child',
      parentRunKey: `${root}:root`,
      nativeAgentId: subagentId,
      ...(childSessionId ? { nativeSessionId: childSessionId } : {}),
      ...(this.childTypes.get(subagentId) ? { nativeAgentType: this.childTypes.get(subagentId) } : {}),
    };
  }

  private evidence(id: string): EvidenceRef[] {
    return [{ namespace: 'grok:native-observation', id }];
  }

  private batch(
    label: string,
    observedAt: string,
    updates: MonitorFamilyUpdate[],
    options: {
      phase?: AdapterMonitorObservationBatch['phase'];
      quality?: AdapterMonitorObservationBatch['quality'];
      completeness?: AdapterMonitorObservationBatch['completeness'];
      provisional?: boolean;
      readiness?: AdapterMonitorObservationBatch['readiness'];
      evidence?: EvidenceRef[];
      capabilities?: ObservationCapability[];
      coverage?: ObservationCoverage[];
    } = {},
  ): AdapterMonitorObservationBatch {
    this.sequence += 1;
    return {
      schemaVersion: 1,
      batchId: `${label}:${this.sequence}`,
      producer: {
        id: 'grok:native-monitor',
        epoch: this.epoch,
        sequence: this.sequence,
        contractVersion: GROK_CONTRACT,
      },
      phase: options.phase ?? 'live',
      observedAt,
      quality: options.quality ?? 'exact',
      completeness: options.completeness ?? 'partial',
      provisional: options.provisional ?? false,
      readiness: options.readiness ?? 'ready',
      scope: { nativeSessionId: this.options.nativeSessionId() },
      updates,
      sourceWatermarks: [],
      evidence: options.evidence ?? [],
      ...(options.capabilities ? { capabilities: options.capabilities } : {}),
      ...(options.coverage ? { coverage: options.coverage } : {}),
    };
  }

  capabilitiesBatch(observedAt: string): AdapterMonitorObservationBatch {
    return this.batch('capabilities', observedAt, [], {
      phase: 'bootstrap',
      completeness: 'complete',
      capabilities: [...GROK_MONITOR_CAPABILITIES],
    });
  }

  configuredBatch(configured: GrokConfiguredIntent, observedAt: string): AdapterMonitorObservationBatch | null {
    const updates: MonitorFamilyUpdate[] = [];
    if (configured.cwd) updates.push(upsert('environment', 'root', { kind: 'environment', cwd: configured.cwd }));
    if (configured.model) {
      updates.push(
        upsert('model', 'configured', {
          kind: 'model',
          providerModelId: configured.model,
          intent: 'configured',
        }),
      );
    }
    const permission = [
      configured.permissionMode ? `permission:${configured.permissionMode}` : undefined,
      configured.sandbox ? `sandbox:${configured.sandbox}` : undefined,
    ]
      .filter((value): value is string => value !== undefined)
      .join('; ');
    if (permission) {
      updates.push(
        upsert('mode', 'provider-permission-configured', {
          kind: 'mode',
          modeKind: 'provider-permission',
          raw: permission,
          intent: 'configured',
        }),
      );
    }
    if (updates.length === 0) return null;
    return this.batch('configured', observedAt, updates, {
      phase: 'bootstrap',
      completeness: 'complete',
      evidence: this.evidence('launch-intent'),
    });
  }

  observedBatch(observed: GrokObservedEvent, observedAt: string): AdapterMonitorObservationBatch | null {
    return this.eventBatch(
      observed.event,
      observed.nativeEvent,
      observedAt,
      observed.phase ?? 'live',
      observed.promptId,
    );
  }

  controlCandidateBatch(candidate: AdapterEventCandidate): AdapterMonitorObservationBatch | null {
    const frame = controlFrame(candidate.nativeEvent);
    const replay = candidate.replay === true || rec(frame?.params._meta)?.isReplay === true;
    const frameSession = str(frame?.params.sessionId);
    if (!replay && frame && frameSession) this.observeRunningPrompt(frameSession, frame);
    // The leader forwards a subagent child's traffic under the child's sessionId.
    const batch =
      frameSession && frameSession !== this.options.nativeSessionId()
        ? replay || !frame
          ? null
          : this.childBatch(frameSession, candidate, frame)
        : this.eventBatch(
            candidate.event,
            candidate.nativeEvent,
            candidate.timestamp,
            replay ? 'bootstrap' : 'live',
            candidate.promptId ?? candidate.turnId,
            candidate.source === 'native-protocol' && !replay,
          );
    const update = rec(frame?.params.update);
    if (!replay && frameSession && update?.sessionUpdate === 'turn_completed') {
      const promptId = str(update.prompt_id);
      if (promptId && this.runningPrompts.get(frameSession) === promptId) this.runningPrompts.delete(frameSession);
    }
    return batch;
  }

  /**
   * The running native prompt of a session, from live evidence only: Grok
   * names it in `_x.ai/queue/changed` `runningPromptId` before the turn streams
   * and stamps it on every agent `session/update` as `_meta.promptId`.
   * `response_completed` carries neither, so this is its prompt correlation.
   */
  private observeRunningPrompt(sessionId: string, frame: { method?: string; params: Record<string, unknown> }): void {
    const running =
      frame.method === GROK_QUEUE_CHANGED_METHOD
        ? decodeGrokQueueChanged(frame.params)?.running?.promptId
        : frame.method === undefined || frame.method === 'session/update'
          ? str(rec(frame.params._meta)?.promptId)
          : undefined;
    if (running) this.runningPrompts.set(sessionId, running);
  }

  private responseIdentity(
    update: Record<string, unknown>,
    params: Record<string, unknown>,
    nativePromptId: string | undefined,
  ): GrokResponseIdentity | undefined {
    // A response is keyed under its turn, so it needs the native prompt that
    // turn's turn_completed names. Under an adapter-side turn id, signed or
    // not, the turn total would never subtract it and would count it twice.
    if (!nativePromptId) return undefined;
    const id = str(update.signature) ?? str(rec(params._meta)?.eventId);
    return id ? { kind: 'native', id } : { kind: 'ordinal' };
  }

  /**
   * Monitor evidence for a subagent child session, attributed to the actor
   * `subagent_spawned` named for it: the child's live response and turn usage,
   * and its running turn as the actor's activity. Nothing projects onto the
   * root, and a child no spawn announced yet has no actor to carry its evidence.
   */
  private childBatch(
    childSessionId: string,
    candidate: AdapterEventCandidate,
    frame: { method?: string; params: Record<string, unknown> },
  ): AdapterMonitorObservationBatch | null {
    const subagentId = this.childSessions.get(childSessionId);
    if (!subagentId || candidate.source !== 'native-protocol') return null;
    const actor = this.actor(subagentId, childSessionId);
    const activityKey = `turn:actor:${actor.runKey}`;
    const update = rec(frame.params.update);
    const kind = str(update?.sessionUpdate);
    const updates: MonitorFamilyUpdate[] = [];
    let promptId: string | undefined;
    if (frame.method === GROK_QUEUE_CHANGED_METHOD) {
      promptId = decodeGrokQueueChanged(frame.params)?.running?.promptId;
      if (promptId && this.childTurns.get(childSessionId) !== promptId) {
        this.childTurns.set(childSessionId, promptId);
        updates.push(
          upsert('status', activityKey, {
            kind: 'activity',
            activityKind: 'other',
            active: true,
            line: 'Working',
            since: candidate.timestamp,
            actor,
          }),
        );
      }
    } else if (
      update &&
      candidate.event.type === 'adapter:native-event' &&
      candidate.event.adapter === 'grok' &&
      (kind === 'response_completed' || kind === 'turn_completed')
    ) {
      promptId =
        str(update.prompt_id) ?? str(rec(frame.params._meta)?.promptId) ?? this.runningPrompts.get(childSessionId);
      updates.push(
        ...this.usage.normalize(
          childSessionId,
          promptId,
          update,
          this.responseIdentity(update, frame.params, promptId),
          actor,
        ),
      );
      if (kind === 'turn_completed' && promptId && this.childTurns.get(childSessionId) === promptId) {
        this.childTurns.delete(childSessionId);
        updates.push(retract('status', activityKey));
      }
    }
    if (updates.length === 0) return null;
    return this.batch(`child-${kind ?? 'queue-changed'}`, candidate.timestamp, updates, {
      evidence: this.evidence(
        ['child', childSessionId, kind ?? frame.method, promptId].filter((value) => value !== undefined).join(':'),
      ),
    });
  }

  private eventBatch(
    event: AgentEvent,
    nativeEvent: unknown,
    observedAt: string,
    phase: 'bootstrap' | 'live',
    promptId?: string,
    directUsage = false,
  ): AdapterMonitorObservationBatch | null {
    const nested = nestedUpdate(nativeEvent);
    const update = nested?.update;
    const kind = str(update?.sessionUpdate);
    const updates: MonitorFamilyUpdate[] = [];
    let quality: AdapterMonitorObservationBatch['quality'] = 'exact';
    let provisional = false;
    if (directUsage && event.type === 'turn:started') this.activePromptId = promptId ?? event.turnId;
    const frameSession = str(nested?.params.sessionId) ?? this.options.nativeSessionId();
    const nativePromptId =
      str(update?.prompt_id) ?? str(rec(nested?.params._meta)?.promptId) ?? this.runningPrompts.get(frameSession);
    const usagePromptId = nativePromptId ?? promptId ?? this.activePromptId;

    if (event.type === 'context-window:updated') {
      this.contextCapacity = event.capacityTokens;
      updates.push(
        upsert('context', 'root', {
          kind: 'context',
          usedTokens: event.usedTokens,
          capacityTokens: event.capacityTokens,
          ...(event.usedPercentage !== undefined ? { usedPercentage: event.usedPercentage } : {}),
          percentageSource: event.usedPercentage !== undefined ? (event.percentageSource ?? 'provider') : 'derived',
        }),
      );
      if (event.modelId) {
        updates.push(
          upsert('model', 'observed', {
            kind: 'model',
            providerModelId: event.modelId,
            intent: 'observed',
          }),
        );
      }
    } else if (event.type === 'context-window:invalidated') {
      updates.push(retract('context', 'root'));
      if (event.reason === 'compacted') {
        this.replayCompaction = false;
        updates.push(upsert('compaction', 'root', { kind: 'compaction', active: false, trigger: 'signals-counter' }));
        quality = 'strong';
      }
    } else if (event.type === 'environment:updated') {
      if (event.currentCwd !== undefined) {
        updates.push(upsert('environment', 'root', { kind: 'environment', cwd: event.currentCwd }));
      }
    } else if (event.type === 'model:updated' && event.model) {
      updates.push(
        upsert('model', event.intent ?? 'observed', {
          kind: 'model',
          providerModelId: event.model.id,
          ...(event.model.displayName ? { displayName: event.model.displayName } : {}),
          intent: event.intent ?? 'observed',
        }),
      );
    } else if (event.type === 'effort:updated') {
      // The summary's word takes the place of the last model_changed, which says nothing of a model that has no levels.
      updates.push(
        event.effort === null
          ? retract('effort', 'observed')
          : upsert('effort', 'observed', { kind: 'effort', value: event.effort, intent: 'observed' }),
      );
    }

    const isTurnCompletedEvent =
      event.type === 'turn:completed' ||
      (event.type === 'adapter:native-event' && event.adapter === 'grok' && event.nativeType === 'turn_completed');
    if (
      directUsage &&
      update &&
      ((isTurnCompletedEvent && kind === 'turn_completed') || kind === 'response_completed')
    ) {
      updates.push(
        ...this.usage.normalize(
          this.options.nativeSessionId(),
          usagePromptId,
          update,
          this.responseIdentity(update, nested?.params ?? {}, nativePromptId),
        ),
      );
      if (kind === 'turn_completed' && usagePromptId === this.activePromptId) this.activePromptId = undefined;
    }

    if (kind === 'current_mode_update' && update) {
      const mode = safeMode(update.currentModeId ?? update.current_mode_id);
      if (mode) {
        updates.push(
          upsert('mode', 'provider-session-observed', {
            kind: 'mode',
            modeKind: 'provider-session',
            raw: mode,
            intent: 'observed',
          }),
        );
      }
      quality = 'strong';
    }

    if (kind === 'model_changed' && update) {
      const modelId = str(update.model_id) ?? str(update.modelId);
      const effort = str(update.reasoning_effort) ?? str(update.reasoningEffort);
      if (modelId) {
        updates.push(upsert('model', 'observed', { kind: 'model', providerModelId: modelId, intent: 'observed' }));
      }
      if (effort) {
        updates.push(upsert('effort', 'observed', { kind: 'effort', value: effort, intent: 'observed' }));
      }
      quality = 'unknown';
      provisional = true;
    }

    if (kind === 'pending_interaction' && update) {
      const interactionId = str(update.tool_call_id) ?? str(update.toolCallId);
      const nativeKind = str(update.kind);
      if (interactionId) {
        if (phase === 'bootstrap') this.replayInteractions.add(interactionId);
        else this.replayInteractions.delete(interactionId);
        updates.push(
          upsert('status', `interaction:${interactionId}`, {
            kind: 'interaction',
            interactionId,
            interactionKind: interactionKind(nativeKind),
            state: 'pending',
            detail: nativeKind ? `Grok ${nativeKind.replaceAll('_', ' ')}` : 'Grok needs input',
          }),
        );
      }
      quality = 'unknown';
      provisional = true;
    } else if (kind === 'interaction_resolved' && update) {
      const interactionId = str(update.tool_call_id) ?? str(update.toolCallId);
      if (interactionId) {
        this.replayInteractions.delete(interactionId);
        updates.push(
          upsert('status', `interaction:${interactionId}`, {
            kind: 'interaction',
            interactionId,
            interactionKind: 'mixed',
            state: 'resolved',
          }),
        );
      }
      quality = 'unknown';
      provisional = true;
    }

    if (kind === 'subagent_spawned' && update) {
      const childId = str(update.subagent_id) ?? str(update.child_session_id);
      if (childId) {
        this.childTypes.set(childId, str(update.subagent_type));
        const childSessionId = str(update.child_session_id);
        if (childSessionId) this.childSessions.set(childSessionId, childId);
        this.noteActor(childId, childSessionId, phase);
        const actor = this.actor(childId, childSessionId);
        updates.push(upsert('delegation', `actor:${actor.runKey}`, { kind: 'actor', actor, state: 'active' }));
        const modelId = str(update.model);
        if (modelId) {
          updates.push(
            upsert('model', `actor:${actor.runKey}`, {
              kind: 'model',
              actor,
              providerModelId: modelId,
              intent: 'configured',
            }),
          );
        }
      }
      quality = 'unknown';
      provisional = true;
    } else if (kind === 'subagent_progress' && update) {
      const childId = str(update.subagent_id) ?? str(update.child_session_id);
      if (childId) {
        this.noteActor(childId, str(update.child_session_id), phase);
        const actor = this.actor(childId, str(update.child_session_id));
        updates.push(
          upsert('delegation', `actor:${actor.runKey}`, {
            kind: 'actor',
            actor,
            state: 'active',
            activity: 'Subagent active',
          }),
        );
      }
      quality = 'unknown';
      provisional = true;
    } else if (kind === 'subagent_finished' && update) {
      const childId = str(update.subagent_id) ?? str(update.child_session_id);
      if (childId) {
        this.replayActors.delete(childId);
        const actor = this.actor(childId, str(update.child_session_id));
        updates.push(upsert('delegation', `actor:${actor.runKey}`, { kind: 'actor', actor, state: 'stopped' }));
      }
      quality = 'unknown';
      provisional = true;
    }

    if (kind === 'auto_compact_started' && update) {
      this.replayCompaction = phase === 'bootstrap';
      updates.push(upsert('compaction', 'root', { kind: 'compaction', active: true, trigger: 'auto' }));
      const usedTokens = finiteNonNegative(update.tokens_used ?? update.tokensUsed);
      const capacityTokens = finiteNonNegative(update.context_window ?? update.contextWindow);
      if (usedTokens !== undefined && capacityTokens !== undefined && capacityTokens > 0) {
        this.contextCapacity = capacityTokens;
        updates.push(
          upsert('context', 'root', {
            kind: 'context',
            usedTokens,
            capacityTokens,
            percentageSource: 'derived',
          }),
        );
      }
      quality = 'unknown';
      provisional = true;
    } else if (kind === 'auto_compact_completed' && update) {
      this.replayCompaction = false;
      updates.push(upsert('compaction', 'root', { kind: 'compaction', active: false, trigger: 'auto' }));
      const usedTokens = finiteNonNegative(update.tokens_after ?? update.tokensAfter);
      if (usedTokens !== undefined && this.contextCapacity !== undefined) {
        updates.push(
          upsert('context', 'root', {
            kind: 'context',
            usedTokens,
            capacityTokens: this.contextCapacity,
            percentageSource: 'derived',
          }),
        );
      } else {
        updates.push(retract('context', 'root'));
      }
      quality = 'unknown';
      provisional = true;
    } else if (kind === 'auto_compact_failed' || kind === 'auto_compact_cancelled') {
      this.replayCompaction = false;
      updates.push(
        upsert('compaction', 'root', {
          kind: 'compaction',
          active: false,
          trigger: kind === 'auto_compact_failed' ? 'failed' : 'cancelled',
        }),
      );
      quality = 'unknown';
      provisional = true;
    } else if (kind === 'compaction_checkpoint') {
      this.replayCompaction = false;
      updates.push(upsert('compaction', 'root', { kind: 'compaction', active: false, trigger: 'checkpoint' }));
      quality = 'unknown';
      provisional = true;
    }

    // workflow_updated and goal_updated deliberately remain raw. Their current
    // source contains plausible IDs, but the RFC requires replacement and
    // artifact semantics to be proven by pinned fixtures before projection.
    if (updates.length === 0) return null;
    const evidenceId =
      [
        kind ?? event.type,
        str(update?.prompt_id) ?? promptId,
        str(update?.subagent_id),
        str(update?.run_id),
        str(update?.tool_call_id),
      ]
        .filter((value): value is string => value !== undefined)
        .join(':') || `${event.type}:${this.sequence + 1}`;
    return this.batch(kind ?? event.type.replaceAll('.', '-'), observedAt, updates, {
      phase,
      quality,
      provisional,
      evidence: this.evidence(evidenceId),
    });
  }

  private noteActor(subagentId: string, childSessionId: string | undefined, phase: 'bootstrap' | 'live'): void {
    if (phase === 'bootstrap') this.replayActors.set(subagentId, childSessionId ?? this.replayActors.get(subagentId));
    else this.replayActors.delete(subagentId);
  }

  /**
   * The replay is over: what only it showed open belongs to a process that is gone. Nobody can answer its interactions,
   * and its actors and compaction stopped with it. Null when it left nothing open.
   */
  settleReplayBatch(observedAt: string): AdapterMonitorObservationBatch | null {
    const updates: MonitorFamilyUpdate[] = [];
    for (const interactionId of this.replayInteractions) {
      updates.push(retract('status', `interaction:${interactionId}`));
    }
    for (const [subagentId, childSessionId] of this.replayActors) {
      const actor = this.actor(subagentId, childSessionId);
      updates.push(upsert('delegation', `actor:${actor.runKey}`, { kind: 'actor', actor, state: 'stopped' }));
    }
    if (this.replayCompaction) {
      updates.push(upsert('compaction', 'root', { kind: 'compaction', active: false, trigger: 'cancelled' }));
    }
    this.replayInteractions.clear();
    this.replayActors.clear();
    this.replayCompaction = false;
    if (updates.length === 0) return null;
    return this.batch('replay-settled', observedAt, updates, {
      phase: 'bootstrap',
      quality: 'derived',
      evidence: this.evidence('replay-settled'),
    });
  }

  /**
   * A turn the replay's settle ended runs on: live work reopened it, and no second start says so. The settle's end
   * retracted the root's `turn` activity, so this one holds the root working while the turn stays the open one, and
   * is retracted when it no longer is. Its key is its own, on this plane: a runtime end retracts `turn`, never it.
   */
  reopenedTurnBatch(promptId: string, open: boolean, observedAt: string): AdapterMonitorObservationBatch {
    const key = 'turn:reopened';
    const update = open
      ? upsert('status', key, {
          kind: 'activity',
          activityKind: 'other',
          active: true,
          line: 'Working',
          since: observedAt,
        })
      : retract('status', key);
    return this.batch('turn-reopened', observedAt, [update], {
      quality: 'derived',
      evidence: this.evidence(`turn-reopened:${promptId}`),
    });
  }

  /** ACP/control loss degrades readiness but never claims that the native TUI died. */
  controlUnavailableBatch(observedAt: string, nativeObserverAvailable: boolean): AdapterMonitorObservationBatch {
    const affectedFamilies: MonitorMetricFamily[] = nativeObserverAvailable
      ? ['status']
      : GROK_MONITOR_CAPABILITIES.filter(({ support }) => support !== 'unsupported').map(({ family }) => family);
    const affected = new Set(affectedFamilies);
    const capabilities = GROK_MONITOR_CAPABILITIES.map((capability) =>
      affected.has(capability.family)
        ? {
            ...capability,
            support: 'degraded' as const,
            limitations: [
              ...capability.limitations,
              'ACP control rail unavailable; native host liveness is unchanged.',
            ],
          }
        : capability,
    );
    const coverage: ObservationCoverage[] = affectedFamilies.map((family) => ({
      family,
      completeness: nativeObserverAvailable ? 'partial' : 'unavailable',
      asOf: observedAt,
      reason: nativeObserverAvailable
        ? 'structured control and interaction observation unavailable'
        : 'Grok control observation rail unavailable',
    }));
    return this.batch('control-unavailable', observedAt, [], {
      quality: 'unknown',
      completeness: nativeObserverAvailable ? 'partial' : 'unavailable',
      readiness: 'degraded',
      evidence: this.evidence(`control-unavailable:${this.sequence + 1}`),
      capabilities,
      coverage,
    });
  }
}

/** Narrow helper used by tests and callers retaining raw extension events. */
export function grokNativeSessionUpdate(value: unknown): string | undefined {
  return sessionUpdate(value);
}
