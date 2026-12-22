/** Claude-local status and hook evidence for the correction-aware monitor SPI. */

import type { ActorRunRef } from '@vibefield/puppeteer-core';
import type {
  AdapterMonitorObservationBatch,
  EvidenceRef,
  MonitorFamilyUpdate,
  MonitorFamilyValueMap,
  ObservationCapability,
  ObservationCoverage,
} from '@vibefield/puppeteer-core/monitor-spi';
import type { MonitorMetricFamily } from '@vibefield/puppeteer-core';
import {
  claudeContextWindowEvent,
  claudeEnvironmentEvents,
  claudeSubagentStatusTasks,
  claudeStatusChannelMetadata,
} from '../observation/status-channel.js';
import { claudeModel } from './model.js';
import { claudeMonitorCapabilities } from './monitor-capabilities.js';

export { CLAUDE_MONITOR_CAPABILITIES, claudeMonitorCapabilities } from './monitor-capabilities.js';

const STATUS_CONTRACT = 'claude-status-channel@1';

function nativeAgentActor(nativeSessionId: string, agentId: string, agentType?: string): ActorRunRef {
  return {
    rootSessionKey: nativeSessionId,
    runKey: `${nativeSessionId}:actor:${agentId}`,
    role: 'child',
    parentRunKey: `${nativeSessionId}:root`,
    nativeSessionId,
    nativeAgentId: agentId,
    ...(agentType ? { nativeAgentType: agentType } : {}),
  };
}

function unverifiedStatusTaskActor(nativeSessionId: string, taskId: string, agentType?: string): ActorRunRef {
  return {
    rootSessionKey: nativeSessionId,
    runKey: `${nativeSessionId}:status-task:${taskId}`,
    role: 'child',
    parentRunKey: `${nativeSessionId}:root`,
    nativeSessionId,
    ...(agentType ? { nativeAgentType: agentType } : {}),
  };
}

const TERMINAL_CHILD_STATUSES = new Set(['cancelled', 'completed', 'done', 'failed', 'stopped']);

function childActivityLine(task: ReturnType<typeof claudeSubagentStatusTasks>[number]): string {
  return task.label ?? task.description ?? task.status ?? task.name ?? task.type ?? 'Subagent active';
}

function upsert<F extends MonitorMetricFamily>(
  family: F,
  key: string,
  value: MonitorFamilyValueMap[F],
): MonitorFamilyUpdate {
  return { family, operation: 'upsert', key, value } as MonitorFamilyUpdate;
}

function replace<F extends MonitorMetricFamily>(
  family: F,
  values: Array<{ key: string; value: MonitorFamilyValueMap[F] }>,
): MonitorFamilyUpdate {
  return { family, operation: 'replace', coverage: 'complete', values } as MonitorFamilyUpdate;
}

function statusEvidence(id: string): EvidenceRef[] {
  return [{ namespace: 'claude-status-channel', id }];
}

function hookEvidence(id: string): EvidenceRef[] {
  return [{ namespace: 'claude-native-hook', id }];
}

export interface ClaudeMonitorEvidenceOptions {
  nativeSessionId: () => string;
  epoch?: string | undefined;
  otelUsageEnabled?: boolean | undefined;
  otelUsageUnavailableReason?: string | undefined;
  otelUsageVerified?: boolean | undefined;
}

/** Stateful root/child status batch builder; the original payload stays on the native envelope. */
export class ClaudeMonitorEvidence {
  private readonly baseEpoch: string;
  private statusEpoch: string;
  private currentNativeSessionId: string;
  private statusGeneration = 1;
  private rootNeedsResync = false;
  private childNeedsResync = false;
  private capabilitySequence = 0;
  private rootSequence = 0;
  private childSequence = 0;
  private readonly nativeAgentTypes = new Map<string, string | undefined>();
  private readonly stoppedNativeAgents = new Set<string>();
  private readonly capabilities: readonly ObservationCapability[];

  constructor(private readonly options: ClaudeMonitorEvidenceOptions) {
    this.currentNativeSessionId = options.nativeSessionId();
    this.baseEpoch = options.epoch ?? `status:${this.currentNativeSessionId}`;
    this.statusEpoch = `${this.baseEpoch}:${this.statusGeneration}`;
    this.capabilities = claudeMonitorCapabilities(
      options.otelUsageEnabled !== false,
      options.otelUsageUnavailableReason,
      options.otelUsageVerified,
    );
  }

  capabilitiesBatch(observedAt: string): AdapterMonitorObservationBatch {
    this.capabilitySequence += 1;
    const batch: AdapterMonitorObservationBatch = {
      schemaVersion: 1,
      batchId: `capabilities:${this.capabilitySequence}`,
      producer: {
        id: 'claude:adapter-capabilities',
        epoch: this.baseEpoch,
        sequence: this.capabilitySequence,
        contractVersion: STATUS_CONTRACT,
      },
      phase: 'bootstrap',
      observedAt,
      quality: 'exact',
      completeness: 'complete',
      provisional: false,
      readiness: 'ready',
      scope: { nativeSessionId: this.options.nativeSessionId() },
      updates: [],
      sourceWatermarks: [],
      evidence: [],
      capabilities: [...this.capabilities],
    };
    return batch;
  }

  /** Hook-rail loss degrades evidence only; it does not imply that the native Claude process exited. */
  hookRailUnavailableBatch(
    observedAt: string,
    reason = 'Claude hook bridge unavailable',
    currentCapabilities: readonly ObservationCapability[] = this.capabilities,
  ): AdapterMonitorObservationBatch {
    this.capabilitySequence += 1;
    const capabilities = currentCapabilities.map((capability) =>
      capability.support === 'unsupported'
        ? capability
        : {
            ...capability,
            support: 'degraded' as const,
            limitations: [...capability.limitations, `${reason}; native TUI host liveness is unchanged.`],
          },
    );
    const coverage: ObservationCoverage[] = currentCapabilities
      .filter(({ support }) => support !== 'unsupported')
      .map(({ family }) => ({ family, completeness: 'unavailable', asOf: observedAt, reason }));
    return {
      schemaVersion: 1,
      batchId: `hook-rail-unavailable:${this.capabilitySequence}`,
      producer: {
        id: 'claude:adapter-capabilities',
        epoch: this.baseEpoch,
        sequence: this.capabilitySequence,
        contractVersion: STATUS_CONTRACT,
      },
      phase: 'live',
      observedAt,
      quality: 'unknown',
      completeness: 'unavailable',
      provisional: false,
      readiness: 'degraded',
      scope: { nativeSessionId: this.options.nativeSessionId() },
      updates: [],
      sourceWatermarks: [],
      evidence: [{ namespace: 'claude:hook-bridge-rail', id: `unavailable:${this.capabilitySequence}` }],
      capabilities,
      coverage,
    };
  }

  /** A `/clear`-style native identity rotation starts replacement epochs for both status producers. */
  observeNativeSession(nativeSessionId: string): void {
    if (nativeSessionId === this.currentNativeSessionId) return;
    this.currentNativeSessionId = nativeSessionId;
    this.statusGeneration += 1;
    this.statusEpoch = `${this.baseEpoch}:${this.statusGeneration}`;
    this.rootSequence = 0;
    this.childSequence = 0;
    this.rootNeedsResync = true;
    this.childNeedsResync = true;
    this.nativeAgentTypes.clear();
    this.stoppedNativeAgents.clear();
  }

  /** Hook `agent_id` is the join proof for otherwise task-scoped status rows. */
  observeNativeAgent(agentId: string, agentType?: string): void {
    this.nativeAgentTypes.set(agentId, agentType);
  }

  observeNativeAgentStarted(agentId: string, agentType?: string): void {
    this.observeNativeAgent(agentId, agentType);
    this.stoppedNativeAgents.delete(agentId);
  }

  observeNativeAgentStopped(agentId: string, agentType?: string): void {
    this.observeNativeAgent(agentId, agentType);
    this.stoppedNativeAgents.add(agentId);
  }

  /**
   * Hook-driven history changes invalidate the complete root status snapshot.
   * A generic runtime retraction cannot remove another producer's replacement
   * row, so clear the status producer explicitly as well.
   */
  rootContextInvalidationBatch(observedAt: string, evidenceId: string): AdapterMonitorObservationBatch {
    return this.rootBatch([replace('context', [])], observedAt, hookEvidence(evidenceId), this.currentNativeSessionId);
  }

  rootStatusBatch(
    payload: unknown,
    observedAt: string,
    evidenceId: string,
    window?: number,
  ): AdapterMonitorObservationBatch | null {
    const environmentEvents = claudeEnvironmentEvents(payload);
    const environment = environmentEvents.find((event) => event.type === 'environment:updated');
    const model = environmentEvents.find((event) => event.type === 'model:updated');
    const effort = environmentEvents.find((event) => event.type === 'effort:updated');
    const context = claudeContextWindowEvent(payload, window);
    if (environmentEvents.length === 0 && !context) return null;
    const metadata = claudeStatusChannelMetadata(payload);
    if (metadata.nativeSessionId) this.observeNativeSession(metadata.nativeSessionId);
    const nativeSessionId = metadata.nativeSessionId ?? this.options.nativeSessionId();
    const nextSequence = this.rootSequence + 1;
    const updates: MonitorFamilyUpdate[] = [];

    if (environment?.currentCwd !== undefined) {
      updates.push(
        upsert('environment', 'root', {
          kind: 'environment',
          cwd: environment.currentCwd,
        }),
      );
    }
    if (model?.model) {
      updates.push(
        replace('model', [
          {
            key: 'observed',
            value: {
              kind: 'model',
              providerModelId: model.model.id,
              ...(model.model.displayName ? { displayName: model.model.displayName } : {}),
              intent: 'observed',
            },
          },
        ]),
      );
    }
    if (effort?.effort !== undefined) {
      updates.push(
        replace(
          'effort',
          effort.effort
            ? [
                {
                  key: 'observed',
                  value: { kind: 'effort', value: effort.effort, intent: 'observed' },
                },
              ]
            : [],
        ),
      );
    }
    if (payload && typeof payload === 'object' && 'context_window' in payload) {
      updates.push(
        replace(
          'context',
          context?.type === 'context-window:updated'
            ? [
                {
                  key: 'root',
                  value: {
                    kind: 'context',
                    usedTokens: context.usedTokens,
                    capacityTokens: context.capacityTokens,
                    ...(context.usedPercentage !== undefined ? { usedPercentage: context.usedPercentage } : {}),
                    percentageSource:
                      context.usedPercentage !== undefined ? (context.percentageSource ?? 'provider') : 'derived',
                  },
                },
              ]
            : [],
        ),
      );
    }
    if (updates.length === 0) return null;

    return this.rootBatch(updates, observedAt, statusEvidence(evidenceId), nativeSessionId, nextSequence);
  }

  private rootBatch(
    updates: MonitorFamilyUpdate[],
    observedAt: string,
    evidence: EvidenceRef[],
    nativeSessionId: string,
    sequence = this.rootSequence + 1,
  ): AdapterMonitorObservationBatch {
    this.rootSequence = sequence;
    const batch: AdapterMonitorObservationBatch = {
      schemaVersion: 1,
      batchId: `root:${this.rootSequence}`,
      producer: {
        id: 'claude:status-root',
        epoch: this.statusEpoch,
        sequence: this.rootSequence,
        contractVersion: STATUS_CONTRACT,
      },
      phase: this.rootNeedsResync ? 'resync' : 'live',
      observedAt,
      quality: 'exact',
      completeness: 'complete',
      provisional: false,
      readiness: 'ready',
      scope: { nativeSessionId },
      updates,
      sourceWatermarks: [],
      evidence,
    };
    this.rootNeedsResync = false;
    return batch;
  }

  childStatusBatch(payload: unknown, observedAt: string, evidenceId: string): AdapterMonitorObservationBatch | null {
    if (!payload || typeof payload !== 'object' || !Array.isArray((payload as { tasks?: unknown }).tasks)) return null;
    const metadata = claudeStatusChannelMetadata(payload);
    if (metadata.nativeSessionId) this.observeNativeSession(metadata.nativeSessionId);
    const nativeSessionId = metadata.nativeSessionId ?? this.options.nativeSessionId();
    const tasks = claudeSubagentStatusTasks(payload);
    const statuses: MonitorFamilyUpdate[] = [];
    const models: Array<{ key: string; value: MonitorFamilyValueMap['model'] }> = [];
    const efforts: Array<{ key: string; value: MonitorFamilyValueMap['effort'] }> = [];
    for (const task of tasks) {
      const taskAgentType = task.agentType ?? task.type ?? task.name;
      const actor = this.nativeAgentTypes.has(task.id)
        ? nativeAgentActor(nativeSessionId, task.id, this.nativeAgentTypes.get(task.id) ?? taskAgentType)
        : unverifiedStatusTaskActor(nativeSessionId, task.id, taskAgentType);
      const status = task.status?.toLowerCase();
      const stoppedByHook = this.stoppedNativeAgents.has(task.id);
      if (actor.nativeAgentId) {
        statuses.push(
          upsert('delegation', `actor:${actor.runKey}`, {
            kind: 'actor',
            actor,
            state:
              stoppedByHook || (status !== undefined && TERMINAL_CHILD_STATUSES.has(status))
                ? 'stopped'
                : status === 'idle'
                  ? 'idle'
                  : 'active',
          }),
        );
      }
      statuses.push(
        upsert('status', `child-activity:${task.id}`, {
          kind: 'activity',
          activityKind: 'delegating',
          active: !stoppedByHook && status !== 'idle' && (status === undefined || !TERMINAL_CHILD_STATUSES.has(status)),
          line: childActivityLine(task),
          actor,
          leaseId: `claude-child-status:${nativeSessionId}:${task.id}`,
        }),
      );
      if (task.model) {
        const { displayName } = claudeModel(task.model);
        models.push({
          key: `actor:${actor.runKey}`,
          value: {
            kind: 'model',
            actor,
            providerModelId: task.model,
            ...(displayName ? { displayName } : {}),
            intent: 'observed',
          },
        });
      }
      if (task.effort) {
        efforts.push({
          key: `actor:${actor.runKey}`,
          value: {
            kind: 'effort',
            actor,
            value: task.effort,
            intent: 'configured',
          },
        });
      }
    }

    this.childSequence += 1;
    const batch: AdapterMonitorObservationBatch = {
      schemaVersion: 1,
      batchId: `child:${this.childSequence}`,
      producer: {
        id: 'claude:status-child',
        epoch: this.statusEpoch,
        sequence: this.childSequence,
        contractVersion: STATUS_CONTRACT,
      },
      phase: this.childNeedsResync ? 'resync' : 'live',
      observedAt,
      quality: 'exact',
      completeness: 'partial',
      provisional: false,
      readiness: 'ready',
      scope: { nativeSessionId },
      updates: [...statuses, replace('model', models), replace('effort', efforts)],
      sourceWatermarks: [],
      evidence: statusEvidence(evidenceId),
    };
    this.childNeedsResync = false;
    return batch;
  }
}
