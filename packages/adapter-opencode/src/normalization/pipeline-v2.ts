import type { AgentEvent } from '@vibefield/puppeteer-core';
import type { OpenCodeV2Client, OpenCodeV2Session } from '../transport/client-v2.js';
import type { OpenCodeSseRecord } from '../transport/event-stream.js';
import { normalizeOpenCodeNativeEvent } from './adapter.js';
import { normalizeOpenCodeAssistantMessage } from './conversation.js';
import { OpenCodeContextWindowNormalizer } from './context-window.js';
import { OpenCodeInteractionNormalizer } from './interaction.js';
import { tokenUsage } from './monitor.js';
import { OpenCodeModelNormalizer } from './model.js';
import { normalizeOpenCodeSessionExited, normalizeOpenCodeSessionStarted } from './session.js';
import { OpenCodeToolNormalizer } from './tool.js';
import { normalizeOpenCodeTurnStarted, normalizeOpenCodeTurnCompleted, normalizeOpenCodeTurnFailed } from './turn.js';
import type { OpenCodeNormalizedEvent } from './types.js';
import {
  boundedOpenCodeAdd,
  boundedOpenCodeMapSet,
  isOpenCodeRecord as record,
  openCodeText as text,
  openCodeError,
} from './wire.js';

type Snapshot = Awaited<ReturnType<OpenCodeV2Client['snapshot']>>;

/**
 * 2.5.1 execution spans multiple model steps. The inbox echo proves acceptance,
 * while execution.succeeded/failed/interrupted alone ends a live turn.
 */
export class OpenCodeV2Normalizer {
  private readonly seen = new Set<string>();
  private readonly completed = new Set<string>();
  private readonly tools = new OpenCodeToolNormalizer(1024);
  private readonly toolNames = new Map<string, string>();
  private readonly interactions = new OpenCodeInteractionNormalizer(1024);
  private readonly model = new OpenCodeModelNormalizer();
  private readonly context: OpenCodeContextWindowNormalizer;
  private starting: OpenCodeSseRecord | undefined;
  private active: string | undefined;
  private lastText: string | undefined;
  private readonly parts = new Map<string, string>();

  constructor(
    private readonly sessionID: string,
    capacity?: number,
  ) {
    this.context = new OpenCodeContextWindowNormalizer(capacity);
  }

  private output(event: AgentEvent, nativeEvent: unknown, replay = false, turnId?: string): OpenCodeNormalizedEvent {
    return {
      event,
      source: 'native-protocol',
      confidence: 'authoritative',
      timestamp: new Date().toISOString(),
      replay,
      nativeEvent,
      ...(turnId ? { turnId, promptId: turnId } : {}),
    };
  }

  start(session: OpenCodeV2Session, resume: boolean) {
    return [
      this.output(normalizeOpenCodeSessionStarted({ ...session }, session.id), session, resume),
      this.output({ type: 'environment:updated', currentCwd: session.location.directory }, session, resume),
    ];
  }

  private begin(id: string, native: unknown, replay: boolean) {
    this.starting = undefined;
    if (this.active || this.completed.has(id)) return [];
    this.active = id;
    this.lastText = undefined;
    this.parts.clear();
    return [this.output(normalizeOpenCodeTurnStarted(id), native, replay, id)];
  }

  private finish(outcome: string, native: unknown, replay: boolean, error?: string) {
    const id = this.active;
    if (!id) return [];
    this.active = undefined;
    boundedOpenCodeAdd(this.completed, id, 1024);
    const event: AgentEvent =
      outcome === 'failed'
        ? normalizeOpenCodeTurnFailed(id, error)
        : outcome === 'interrupted'
          ? { type: 'turn:completed', turnId: id, outcome: 'interrupted', stopReason: outcome }
          : normalizeOpenCodeTurnCompleted(id, outcome, this.lastText);
    return [this.output(event, native, replay, id)];
  }

  /** Use the same per-call state machine for live records and HTTP snapshots. */
  private reconcileTool(part: Record<string, unknown>, item: unknown) {
    const callID = text(part.id);
    const tool = text(part.name);
    if (!callID || !tool || !record(part.state)) return [];
    boundedOpenCodeMapSet(this.toolNames, callID, tool, 1024);
    const { event } = this.tools.normalize(
      { callID, tool, state: { ...part.state, output: part.state.content } },
      this.sessionID,
    );
    return event ? [this.output(event, item, true, this.active)] : [];
  }

  /** Reconcile the most recent execution and outstanding interactions after a gap or restart. */
  reconcile({ context, permissions, forms }: Snapshot) {
    const events: OpenCodeNormalizedEvent[] = [];
    const permissionIds = new Set(
      permissions.flatMap((p) => (p.sessionID === this.sessionID && typeof p.id === 'string' ? [p.id] : [])),
    );
    const formIds = new Set(forms.filter((form) => form.sessionID === this.sessionID).map((form) => form.id));
    for (const event of this.interactions.reconcilePending(permissionIds, formIds)) {
      events.push(
        this.output(
          event,
          { type: 'http/session.pending', permissionIds: [...permissionIds], formIds: [...formIds] },
          true,
        ),
      );
    }
    // Steering and queued inputs can all be delivered in one execution. Its first
    // user row names it, and only an idle row separates it from the next execution.
    let latest = context.length - 1;
    while (latest >= 0 && context[latest]?.type !== 'user') latest--;
    const previous = this.active ? context.findIndex((item) => item.type === 'user' && item.id === this.active) : -1;
    if (latest >= 0) {
      let first = previous >= 0 ? previous : latest;
      while (first > 0 && context[first - 1]?.type !== 'idle') first--;
      if (previous < 0 && this.active) this.active = undefined;
      let inExecution = false;
      for (const item of context.slice(first)) {
        if (item.type === 'user' && !inExecution && text(item.id)) {
          inExecution = true;
          events.push(...this.begin(String(item.id), item, true));
        }
        if (item.type === 'idle') {
          if (typeof item.outcome === 'string')
            events.push(...this.finish(item.outcome, item, true, openCodeError(item.error)));
          inExecution = false;
        }
        if (!this.active) continue;
        if (item.type === 'assistant' && Array.isArray(item.content) && text(item.id)) {
          const content = item.content.filter(record);
          for (const part of content) {
            if (part.type === 'tool') events.push(...this.reconcileTool(part, item));
          }
          const body = content
            .filter((p) => p.type === 'text')
            .map((p) => text(p.text) ?? '')
            .join('');
          if (body && body !== this.lastText) {
            this.lastText = body;
            events.push(
              this.output(
                normalizeOpenCodeAssistantMessage(
                  String(item.id),
                  this.active,
                  body,
                  Boolean(record(item.time) && item.time.completed),
                ),
                item,
                true,
                this.active,
              ),
            );
          }
        }
      }
    }
    for (const entry of permissions)
      events.push(
        ...this.normalize({ id: 'history:permission:' + entry.id, type: 'permission.asked', properties: entry }, true),
      );
    for (const form of forms)
      events.push(
        ...this.normalize({ id: 'history:form:' + form.id, type: 'form.created', properties: { form } }, true),
      );
    return events;
  }

  normalize(native: OpenCodeSseRecord, replay = false): OpenCodeNormalizedEvent[] {
    const { type, properties: data } = native;
    const form = type === 'form.created' && record(data.form) ? data.form : undefined;
    if (
      (form ?? data).sessionID !== this.sessionID ||
      (native.durable && native.durable.aggregateID !== this.sessionID) ||
      this.seen.has(native.id)
    )
      return [];
    boundedOpenCodeAdd(this.seen, native.id, 4096);
    const emit = (event: AgentEvent) => this.output(event, native, replay, this.active);
    const id = text(data.id);
    const message = text(data.assistantMessageID);
    switch (type) {
      case 'session.execution.started':
        // The first delivery identifies this execution in REST context. Enqueues
        // can be reordered, cancelled, or consumed within an existing execution.
        if (!this.active) this.starting = native;
        return [];
      case 'session.inbox.delivered':
        if (this.starting && text(data.inboxID)) return this.begin(String(data.inboxID), this.starting, replay);
        break;
      case 'session.execution.succeeded':
      case 'session.execution.interrupted':
      case 'session.execution.failed': {
        // A resumed or failed execution may have no inbox delivery at all.
        const started = this.starting ? this.begin(this.starting.id, this.starting, replay) : [];
        return [
          ...started,
          ...this.finish(type.slice('session.execution.'.length), native, replay, openCodeError(data.error)),
        ];
      }
      case 'session.deleted':
        return [emit(normalizeOpenCodeSessionExited())];
      case 'session.renamed':
        if (text(data.title)) return [emit({ type: 'session:title-updated', title: String(data.title) })];
        break;
      case 'session.step.started': {
        const started = this.starting ? this.begin(this.starting.id, this.starting, replay) : [];
        this.parts.clear();
        this.lastText = undefined;
        return [...started, ...this.model.normalize(data).map(emit)];
      }
      case 'session.step.ended': {
        // session.usage.updated is cumulative. Each assistant step supplies one disjoint usage record.
        const usage = tokenUsage(data.tokens);
        if (!usage || !message || !Number.isSafeInteger(usage.deltaTokens)) break;
        const { deltaTokens, ...breakdown } = usage;
        return [
          emit({
            type: 'usage:tokens-used',
            usageId: `opencode-response:${this.sessionID}:${message}`,
            origin: 'protocol',
            boundary: 'response',
            canonical: true,
            deltaTokens,
            ...(Object.keys(breakdown).length ? { breakdown } : {}),
          }),
          ...this.context.normalize(data, this.model.modelId()).map(emit),
        ];
      }
      case 'session.reasoning.started':
      case 'session.reasoning.delta':
      case 'session.reasoning.ended': {
        if (!message || typeof data.ordinal !== 'number') break;
        const reasoningId = message + ':' + data.ordinal;
        if (type === 'session.reasoning.started') return [emit({ type: 'reasoning:started', reasoningId })];
        if (type === 'session.reasoning.ended') return [emit({ type: 'reasoning:completed', reasoningId })];
        return [emit({ type: 'reasoning:progress', reasoningId })];
      }
      case 'session.text.delta':
      case 'session.text.ended': {
        if (!message || !this.active || typeof data.ordinal !== 'number') break;
        const key = message + ':' + data.ordinal;
        const fragment = type === 'session.text.ended' ? data.text : data.delta;
        if (typeof fragment !== 'string') break;
        boundedOpenCodeMapSet(
          this.parts,
          key,
          (type === 'session.text.ended' ? '' : (this.parts.get(key) ?? '')) + fragment,
          1024,
        );
        this.lastText = [...this.parts.values()].join('');
        return [
          emit(normalizeOpenCodeAssistantMessage(message, this.active, this.lastText, type === 'session.text.ended')),
        ];
      }
      case 'session.tool.input.started':
        if (id && typeof data.name === 'string') boundedOpenCodeMapSet(this.toolNames, id, data.name, 1024);
        break;
      case 'session.tool.called':
      case 'session.tool.success':
      case 'session.tool.failed': {
        if (!id) break;
        const status =
          type === 'session.tool.called' ? 'running' : type === 'session.tool.success' ? 'completed' : 'error';
        const result = this.tools.normalize(
          {
            callID: id,
            tool: this.toolNames.get(id),
            state: { status, input: data.input, output: data.content, error: data.error },
          },
          this.sessionID,
        );
        if (result.retainNative) break;
        return result.event ? [emit(result.event)] : [];
      }
      case 'permission.asked':
      case 'permission.replied': {
        const result =
          type === 'permission.asked'
            ? this.interactions.permissionAsked({
                ...native,
                properties: { ...data, permission: data.action, patterns: data.resources, always: data.save },
              })
            : this.interactions.permissionReplied(native);
        return result ? [emit(result.event)] : [];
      }
      case 'form.created': {
        if (!form || !Array.isArray(form.fields)) break;
        const questions = form.fields.filter(record).map((f) => ({
          question: f.title ?? f.key,
          options: f.options,
          multiple: f.type === 'multiselect',
          custom: f.custom ?? !f.options,
        }));
        const result = this.interactions.questionAsked({ ...native, properties: { id: form.id, questions } });
        return result ? [emit(result.event)] : [];
      }
      case 'form.replied':
      case 'form.cancelled': {
        const result = this.interactions.questionResolved({
          ...native,
          type: type === 'form.replied' ? 'question.replied' : 'question.rejected',
          properties: { requestID: id },
        });
        return result ? [emit(result.event)] : [];
      }
    }
    return [emit(normalizeOpenCodeNativeEvent(type))];
  }
}
