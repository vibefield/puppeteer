import type { ConversationEvent } from '@vibefield/puppeteer-core';
import { hermesString } from './types.js';

function isStreamIndex(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Owns only Hermes streamed assistant conversation text. */
export class HermesConversationNormalizer {
  private assistantText = '';
  private cursor: { segment: number; end: number } | undefined;

  start(): void {
    this.cursor = undefined;
    this.assistantText = '';
  }

  delta(payload: Record<string, unknown>, turnId?: string): ConversationEvent[] {
    let chunk = hermesString(payload.text);
    if (!chunk) return [];
    // stream_segments.TurnSegments stamps deltas by segment and UTF-16 offset.
    // A reconnect can resend the same chunks under different frame sequences.
    const stamp = hermesString(payload.turn_id);
    if (stamp && stamp !== turnId) return [];
    const { segment, offset } = payload;
    if (stamp && isStreamIndex(segment) && isStreamIndex(offset)) {
      if (this.cursor && segment < this.cursor.segment) return [];
      const end = offset + chunk.length;
      if (this.cursor?.segment === segment && offset < this.cursor.end) {
        // JavaScript string indices count UTF-16 code units, just like the wire offset.
        chunk = chunk.slice(this.cursor.end - offset);
        if (!chunk) return [];
      }
      this.cursor = { segment, end };
    }
    this.assistantText += chunk;
    return [{ type: 'conversation:assistant-message', turnId, text: this.assistantText, final: false }];
  }

  complete(
    payload: Record<string, unknown>,
    turnId?: string,
  ): { text?: string | undefined; events: ConversationEvent[] } {
    const finalText = hermesString(payload.text) ?? this.assistantText;
    this.assistantText = '';
    const events: ConversationEvent[] = [];
    if (finalText) events.push({ type: 'conversation:assistant-message', turnId, text: finalText, final: true });
    return { text: finalText || undefined, events };
  }
}
