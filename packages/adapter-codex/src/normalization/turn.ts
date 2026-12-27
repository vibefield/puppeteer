import type { TurnEvent } from '@vibefield/puppeteer-core';
import { type CategoryNormalization, type CodexNormalizationInput, itemText, rec, str } from './types.js';

export interface CodexTurnNormalization extends CategoryNormalization<TurnEvent> {
  turnId?: string | undefined;
  userMessageClientId?: string | null | undefined;
}

/**
 * A user message that Codex wrote for a call: what the voice passed on, and what was said around it. One with a
 * `source` is Codex's own note at the call's end, which nobody asked for (findings C16).
 */
const OF_A_CALL = /^<realtime_delegation>\s*(<source>[\s\S]*?<\/source>\s*)?<input>([\s\S]*?)<\/input>/u;
const XML_ENTITIES: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** What was asked, as Codex's own TUI shows it: of a call, the words that were passed on. */
function promptOf(text: string): string | undefined {
  const ofCall = OF_A_CALL.exec(text);
  if (!ofCall) return text;
  const [, source, input = ''] = ofCall;
  if (source) return undefined;
  return input.replace(/&(amp|lt|gt|quot|apos);/gu, (_, name: string) => XML_ENTITIES[name]!).trim();
}

/** Codex turn boundaries and deferred prompt correlation -> Core turn events. */
export class CodexTurnNormalizer {
  private pendingTurn: { turnId?: string | undefined; emitted: boolean } | undefined;

  currentTurnId(): string | undefined {
    return this.pendingTurn?.turnId;
  }

  /** The running turn's end, where Codex can say none any more. */
  serverGone(reason: string): TurnEvent[] {
    const running = this.pendingTurn;
    this.pendingTurn = undefined;
    if (!running) return [];
    const { turnId, emitted } = running;
    const failed: TurnEvent = { type: 'turn:failed', turnId, error: reason };
    return emitted ? [failed] : [{ type: 'turn:started', turnId }, failed];
  }

  normalize(input: CodexNormalizationInput): CodexTurnNormalization {
    const events: TurnEvent[] = [];
    const result: CodexTurnNormalization = { handled: false, events };
    const { method, params } = input;

    const flushStarted = (prompt?: string): void => {
      if (!this.pendingTurn || this.pendingTurn.emitted) return;
      events.push({ type: 'turn:started', turnId: this.pendingTurn.turnId, prompt });
      this.pendingTurn.emitted = true;
    };

    if (method === 'item/started' || method === 'item/completed') {
      const item = rec(params.item);
      if (!item || str(item.type) !== 'userMessage') return result;
      result.handled = true;
      if (method === 'item/completed') {
        result.userMessageClientId = str(item.clientId) ?? null;
        flushStarted(promptOf(itemText(item)));
      }
      return result;
    }

    if (method === 'turn/started') {
      result.handled = true;
      this.pendingTurn = { turnId: str(rec(params.turn)?.id), emitted: false };
      result.turnId = this.pendingTurn.turnId;
      return result;
    }

    if (method === 'turn/completed') {
      result.handled = true;
      const turn = rec(params.turn);
      const turnId = str(turn?.id) ?? this.pendingTurn?.turnId;
      flushStarted();
      const status = str(turn?.status);
      const nativeError = turn?.error;
      if (status === 'failed' || (nativeError !== null && nativeError !== undefined)) {
        const error = typeof nativeError === 'string' ? nativeError : str(rec(nativeError)?.message);
        events.push({ type: 'turn:failed', turnId, error });
      } else if (status === 'interrupted') {
        events.push({ type: 'turn:completed', turnId, outcome: 'interrupted' });
      } else {
        events.push({ type: 'turn:completed', turnId });
      }
      this.pendingTurn = undefined;
    }
    return result;
  }
}
