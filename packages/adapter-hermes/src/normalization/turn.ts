import type { TurnEvent } from '@vibefield/puppeteer-core';
import { boundedHermesMapSet, hermesString } from './types.js';

/** Owns Hermes turn identity and lifecycle independently from message text. */
export class HermesTurnNormalizer {
  private readonly started = new Map<string, true>();
  private turnCount = 0;
  private turnId: string | undefined;

  currentTurnId(): string | undefined {
    return this.turnId;
  }

  start(payload: Record<string, unknown>): { turnId: string; events: TurnEvent[] } | undefined {
    const stamp = hermesString(payload.turn_id);
    if (stamp && this.started.has(stamp)) return undefined;
    if (stamp) boundedHermesMapSet(this.started, stamp, true);
    const turnId = stamp ?? `hermes-turn-${++this.turnCount}`;
    this.turnId = turnId;
    return { turnId, events: [{ type: 'turn:started', turnId }] };
  }

  complete(
    payload: Record<string, unknown>,
    lastAssistantMessage?: string,
  ): { turnId?: string | undefined; events: TurnEvent[] } {
    const status = hermesString(payload.status) ?? 'complete';
    const turnId = this.turnId;
    this.turnId = undefined;
    if (status === 'error') {
      return { turnId, events: [{ type: 'turn:failed', turnId, error: status }] };
    }
    return {
      turnId,
      events: [
        {
          type: 'turn:completed',
          turnId,
          stopReason: status,
          // The person's interrupt ends the turn; it is not a provider failure.
          ...(status === 'interrupted' ? { outcome: 'interrupted' as const } : {}),
          ...(lastAssistantMessage ? { lastAssistantMessage } : {}),
        },
      ],
    };
  }
}
