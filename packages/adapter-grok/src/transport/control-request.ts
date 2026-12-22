/** One request over the control rail's ACP connection, and every way it can end. */

import { JSONRPC_METHOD_NOT_FOUND } from './agent-client.js';

export type GrokAnswer<T> =
  | { outcome: 'answered'; result: T }
  | {
      outcome: 'refused';
      /** Grok's own words. */
      reason: string;
      /** This Grok has no such request at all. */
      unsupported: boolean;
    }
  /** None came in time, or the rail closed first. Grok may have taken the request all the same. */
  | { outcome: 'unanswered' };

const MAX_REASON_CHARS = 200;

/**
 * The connection sets no time limit of its own, and throws Grok's refusal as the SDK's error, which this package knows
 * by its JSON-RPC code alone. Grok says what was wrong in the error's `data`, or, when `data` holds details, in its
 * message (public source 1.0.45, `agent/handlers/model_switch.rs`).
 */
export async function askGrok<T>(request: () => T | PromiseLike<T>, timeoutMs: number): Promise<GrokAnswer<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<GrokAnswer<T>>((resolve) => {
    timer = setTimeout(() => resolve({ outcome: 'unanswered' }), timeoutMs);
  });
  const answer = (async () => await request())().then(
    (result): GrokAnswer<T> => ({ outcome: 'answered', result }),
    (error: { code?: unknown; message?: unknown; data?: unknown } | undefined): GrokAnswer<T> => {
      if (typeof error?.code !== 'number') return { outcome: 'unanswered' };
      const reason = String(typeof error.data === 'string' ? error.data : error.message).slice(0, MAX_REASON_CHARS);
      return { outcome: 'refused', reason, unsupported: error.code === JSONRPC_METHOD_NOT_FOUND };
    },
  );
  try {
    return await Promise.race([answer, late]);
  } finally {
    clearTimeout(timer);
  }
}
