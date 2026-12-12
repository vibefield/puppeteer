import type { AgentEvent } from '@vibefield/puppeteer-core';
import { isRetainedHermesEvent, normalizeHermesNative } from './adapter.js';
import { HermesConversationNormalizer } from './conversation.js';
import { normalizeHermesContextWindow } from './context-window.js';
import { normalizeHermesEnvironment } from './environment.js';
import { normalizeHermesModel } from './model.js';
import { HermesInteractionNormalizer } from './interaction.js';
import { HermesSessionNormalizer } from './session.js';
import { HermesToolNormalizer } from './tool.js';
import { HermesTurnNormalizer } from './turn.js';
import { normalizeHermesWorkspace } from './workspace.js';
import {
  hermesNativeEvent,
  parseHermesFrame,
  type HermesNormalizedRecord,
  type HermesNormalizationDisposition,
} from './types.js';

/** One session-scoped composition of category-focused Hermes normalizers. */
export class HermesGatewayNormalizer {
  private readonly session = new HermesSessionNormalizer();
  private readonly conversation = new HermesConversationNormalizer();
  private readonly turn = new HermesTurnNormalizer();
  private readonly tool = new HermesToolNormalizer();
  private readonly interaction = new HermesInteractionNormalizer();

  bindStoredSession(liveSessionId: string, storedSessionId: string): void {
    this.session.bindStoredSession(liveSessionId, storedSessionId);
  }

  acknowledgeSession(nativeSessionId: string): HermesNormalizedRecord {
    const events = this.session.acknowledge(nativeSessionId);
    return this.record(events, {
      nativeSessionId,
      nativeEvent: { reason: 'session.create/resume result' },
    });
  }

  normalize(frame: unknown): HermesNormalizedRecord {
    const parsed = parseHermesFrame(frame);
    const nativeSessionId = this.session.nativeSessionId(parsed.liveSessionId, parsed.payload);
    const currentTurnId = this.turn.currentTurnId();
    const base = {
      nativeSessionId,
      liveSessionId: parsed.liveSessionId,
      turnId: currentTurnId,
      nativeEvent: frame,
    };
    if (parsed.serverRequest) {
      const { id, method } = parsed.serverRequest;
      switch (method) {
        case 'approval':
          return this.record(this.interaction.requestPermission(id, parsed.payload), base);
        case 'clarify':
          return this.record(this.interaction.requestServerQuestion(id, parsed.payload), base);
        default:
          return this.record(normalizeHermesNative(method), base, 'retained-native');
      }
    }
    if (!parsed.type) {
      return this.record([hermesNativeEvent('untyped')], base, 'retained-native');
    }
    const type = parsed.type;
    if (isRetainedHermesEvent(type)) return this.record(normalizeHermesNative(type), base, 'retained-native');

    switch (type) {
      case 'session.info':
        return this.record(
          [
            ...this.session.acknowledge(nativeSessionId),
            ...normalizeHermesEnvironment(parsed.payload),
            ...normalizeHermesModel(parsed.payload),
            ...normalizeHermesContextWindow(parsed.payload),
          ],
          base,
        );
      case 'message.start': {
        const started = this.turn.start(parsed.payload);
        if (!started) return this.record([], base);
        this.conversation.start();
        return this.record(started.events, { ...base, turnId: started.turnId });
      }
      case 'message.delta':
        return this.record(this.conversation.delta(parsed.payload, currentTurnId), base);
      case 'message.complete': {
        const conversation = this.conversation.complete(parsed.payload, currentTurnId);
        const completed = this.turn.complete(parsed.payload, conversation.text);
        const settled = this.interaction.turnCompleted();
        return this.record([...conversation.events, ...settled, ...completed.events], {
          ...base,
          turnId: completed.turnId,
        });
      }
      case 'tool.start':
        this.interaction.toolStarted(parsed.payload);
        return this.record(this.tool.start(parsed.payload), base);
      case 'tool.complete': {
        const workspace = normalizeHermesWorkspace(parsed.payload);
        return this.record(
          [
            ...this.tool.complete(parsed.payload),
            ...this.interaction.toolCompleted(parsed.payload),
            ...(workspace ? [workspace] : []),
          ],
          base,
        );
      }
      case 'approval.request':
        return this.record(this.interaction.permission(parsed.payload, parsed.liveSessionId), base);
      case 'clarify.request':
        return this.record(this.interaction.requestQuestion(parsed.payload), base);
      case 'clarify.expire':
        return this.record(this.interaction.expireQuestion(parsed.payload), base);
      case 'request.cancel': {
        const events = this.interaction.cancelServerRequest(parsed.payload);
        return events.length > 0
          ? this.record(events, base)
          : this.record(normalizeHermesNative(type), base, 'retained-native');
      }
      default:
        return this.record(normalizeHermesNative(type), base, 'retained-native');
    }
  }

  private record(
    events: AgentEvent[],
    metadata: {
      nativeSessionId?: string | undefined;
      liveSessionId?: string | undefined;
      turnId?: string | undefined;
      nativeEvent: unknown;
    },
    disposition?: HermesNormalizationDisposition,
  ): HermesNormalizedRecord {
    return {
      ...metadata,
      events,
      source: 'native-protocol',
      confidence: 'authoritative',
      disposition: disposition ?? (events.length > 0 ? 'mapped' : 'no-output'),
    };
  }
}
