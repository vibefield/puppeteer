import type { AgentAdapterBinding, TerminalSpec } from '@vibefield/puppeteer-core';
import type { GrokConfiguredIntent } from '../normalization/monitor.js';
import type { GrokSessionObserver } from '../normalization/types.js';
import type { PreparedGrokSession } from '../types.js';
import type { GrokControl } from './acp-control.js';
import { createPendingControlSession } from './control-session.js';

/** Binds one prepared Grok launch recipe to exactly one caller-owned terminal. */
export function createPreparedGrokSession(
  sessionId: string,
  launch: TerminalSpec,
  attach: () => GrokControl | Promise<GrokControl>,
  disposeUnadopted?: () => void | Promise<void>,
  observe?: () => GrokSessionObserver,
  configured: GrokConfiguredIntent = {},
  /**
   * What the run owns beyond its control (a leader of its own), on either way out. Handed control's closing rather than
   * called after it, so a guard against this run's shutdown sees it begin at once; it goes after `closing` settles.
   */
  stopRunResources?: (closing: Promise<unknown>) => void | Promise<void>,
): PreparedGrokSession {
  let adoptedRuntimeSessionId: string | undefined;
  let adoptedSession: AgentAdapterBinding | undefined;
  let disposed = false;

  return {
    sessionId,
    launch,
    async adopt(runtimeSessionId): Promise<AgentAdapterBinding> {
      if (disposed) throw new Error('prepared Grok session is disposed');
      if (adoptedRuntimeSessionId && adoptedRuntimeSessionId !== runtimeSessionId) {
        throw new Error(`prepared Grok session is already adopted by ${adoptedRuntimeSessionId}`);
      }
      if (adoptedSession) return adoptedSession;
      adoptedRuntimeSessionId = runtimeSessionId;
      const binding = createPendingControlSession(sessionId, runtimeSessionId, attach, observe?.(), configured);
      adoptedSession = stopRunResources
        ? {
            ...binding,
            async dispose(options) {
              await stopRunResources(binding.dispose(options));
            },
          }
        : binding;
      return adoptedSession;
    },
    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      if (adoptedSession) await adoptedSession.dispose().catch(() => undefined);
      else {
        const closing = Promise.resolve(disposeUnadopted?.()).catch(() => undefined);
        await (stopRunResources ? stopRunResources(closing) : closing);
      }
    },
  };
}
