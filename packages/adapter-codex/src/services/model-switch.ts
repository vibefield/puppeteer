import type {
  AgentModelSwitchReceipt,
  AgentModelSwitchRequest,
  AgentModelSwitchService,
} from '@vibefield/puppeteer-core';
import { AppServerError, AppServerRequestTimeoutError, type Transport } from '../transport/app-server-client.js';
import { createCodexThreadRail, unserved } from '../transport/thread-rail.js';

/**
 * A running Codex thread's model and reasoning effort, changed through the app-server the session already owns.
 *
 * Codex's TUI changes them in a picker (`/model`), which nothing here drives. The app-server takes the same change
 * as a request, `thread/settings/update {threadId, model}` or `{threadId, effort}`, "for subsequent turns", and tells
 * the thread's clients with `thread/settings/updated`. Read against codex-cli 0.171.0 in the isolated live rig
 * (`model-switch.live.test.ts`, 2026-11-22):
 *
 * - The request is behind `experimentalApi` (-32600 "thread/settings/update requires experimentalApi capability"
 *   without it), and the notification reaches only a subscribed connection that opted in: a second subscribed
 *   connection without it heard nothing. The observer's connection does not opt in, so this service holds one of
 *   its own that does (`transport/thread-rail.ts`), and hands what it hears to the observer
 *   (`CodexObserver.settingsUpdated`). That is also how a change the person makes in the TUI's own picker is observed.
 * - The TUI that joined the thread redraws its model and effort, and the next turn it starts is served by them.
 * - The profile's `config.toml` is not written, so the offer says `session`.
 * - The app-server checks neither word: an effort no model has was answered `{}`. So a word is held to a shape
 *   here, and a host offers only what the agent's own catalog lists (`services/models.ts`).
 *
 * What Codex serves afterwards is its own `thread/settings/updated`, never this receipt.
 */

/** The id of the one control Codex's catalog gives a model (`services/models.ts`). */
const EFFORT_CONTROL = 'effort';
/** A model as Codex's catalog writes one: `gpt-5.1-codex-max`, or a provider's own name. */
const MODEL_WORD = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,255}$/;
/** A reasoning effort as the catalog writes one: `low`, `xhigh`. */
const EFFORT_WORD = /^[a-z][a-z0-9-]{0,31}$/;

export interface CodexModelSwitchOptions {
  /** A new connection to the session's private app-server. */
  connect(): Transport;
  /** The observed thread, once one is. */
  threadId(): string | undefined;
  isDisposed(): boolean;
  /** The app-server's `thread/settings/updated` for the observed thread, as this connection heard it. */
  onSettings(params: Record<string, unknown>): void;
  /** Leave the thread the connection was on at each `follow` (`bringsToolServers`). */
  leavesThreads?: boolean | undefined;
  requestTimeoutMs?: number | undefined;
}

export interface CodexModelSwitch extends AgentModelSwitchService {
  /**
   * Open the connection and subscribe to the thread now, so a change made in the TUI is heard before any is asked
   * for here. A failure is not kept: the next call, or the next `submit`, opens it again.
   */
  listen(): Promise<void>;
  /**
   * The observed thread is now `threadId` (the TUI moved to another one): an open connection subscribes to it too, so
   * its settings are heard. A connection not yet open subscribes to the observed thread when it opens. Never awaited
   * and never kept as a failure: the session is whole without it.
   */
  follow(threadId: string): void;
  dispose(): Promise<void>;
}

function changeFor(request: AgentModelSwitchRequest): { model: string } | { effort: string } | undefined {
  if (request.kind === 'model') return MODEL_WORD.test(request.modelId) ? { model: request.modelId } : undefined;
  if (request.controlId !== EFFORT_CONTROL) return undefined;
  return EFFORT_WORD.test(request.value) ? { effort: request.value } : undefined;
}

function refusal(cause: unknown): AgentModelSwitchReceipt {
  if (cause instanceof AppServerError) {
    if (unserved(cause)) {
      return { status: 'rejected', reason: 'this Codex does not take a settings change', retryable: false };
    }
    return { status: 'rejected', reason: `Codex refused the change: ${cause.body.message.slice(0, 200)}` };
  }
  if (cause instanceof AppServerRequestTimeoutError) {
    return { status: 'rejected', reason: 'Codex did not answer the change' };
  }
  return { status: 'rejected', reason: cause instanceof Error ? cause.message : String(cause) };
}

export function createCodexModelSwitch(options: CodexModelSwitchOptions): CodexModelSwitch {
  let active = false;
  let closed = false;
  const gone = (): boolean => closed || options.isDisposed();
  const rail = createCodexThreadRail({
    name: 'puppeteer-settings',
    connect: () => options.connect(),
    threadId: () => options.threadId(),
    onNotification: (method, params) => {
      if (method !== 'thread/settings/updated' || gone() || params.threadId !== options.threadId()) return;
      options.onSettings(params);
    },
    leavesThreads: options.leavesThreads,
    requestTimeoutMs: options.requestTimeoutMs,
  });

  return {
    offer: { model: true, controls: [EFFORT_CONTROL], persistence: 'session' },
    async listen(): Promise<void> {
      if (gone()) throw new Error('the agent binding is disposed');
      await rail.open();
    },
    follow(threadId): void {
      if (!gone()) rail.follow(threadId);
    },
    async submit(request): Promise<AgentModelSwitchReceipt> {
      if (gone()) return { status: 'rejected', reason: 'the agent binding is disposed', retryable: false };
      const change = changeFor(request);
      if (change === undefined) {
        return {
          status: 'rejected',
          reason: 'not a model or an effort level Codex can be asked for',
          retryable: false,
        };
      }
      const threadId = options.threadId();
      if (!threadId) return { status: 'rejected', reason: 'no Codex thread is attached yet' };
      if (active) return { status: 'rejected', reason: 'another model switch is active' };
      active = true;
      try {
        const client = await rail.open();
        await client.request('thread/settings/update', { threadId, ...change });
        return { status: 'sent' };
      } catch (cause) {
        if (gone()) return { status: 'rejected', reason: 'the agent binding is disposed', retryable: false };
        return refusal(cause);
      } finally {
        active = false;
      }
    },
    async dispose(): Promise<void> {
      closed = true;
      await rail.dispose();
    },
  };
}
