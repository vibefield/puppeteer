import { PUPPETEER_VERSION } from '@vibefield/puppeteer-core';
import { AppServerClient, type AppServerError, NO_REPLY, type Transport } from './app-server-client.js';

/**
 * A service's own connection to the session's private app-server, opted in to the experimental API and subscribed to
 * the observed thread. The observer's connection does not opt in, so whatever is behind `experimentalApi` is asked,
 * and heard, on one of these.
 *
 * The app-server sends a thread's requests (an approval, a question) to every subscribed connection and acts on the
 * first reply (`NO_REPLY`). They are the person's, in the TUI: a rail answers none of them.
 */
export interface CodexThreadRailOptions {
  /** How the connection names itself to the app-server. */
  name: string;
  /** A new connection to the session's private app-server. */
  connect(): Transport;
  /** The thread a connection subscribes to as it opens, once one is observed. */
  threadId(): string | undefined;
  /** What the app-server tells the connection, whichever thread it is of. Nothing after `dispose`. */
  onNotification(method: string, params: Record<string, unknown>): void;
  /** The connection went, and not by `dispose`. */
  onClosed?(): void;
  /** Leave the thread the connection was on at each `follow` (`bringsToolServers`). */
  leavesThreads?: boolean | undefined;
  requestTimeoutMs?: number | undefined;
}

export interface CodexThreadRail {
  /** The connection, opened and subscribed on the first call. A failure is not kept: the next call opens it again. */
  open(): Promise<AppServerClient>;
  /**
   * The observed thread is now `threadId`: an open connection subscribes to it too. One not yet open subscribes to the
   * observed thread when it opens. Never awaited and never kept as a failure: the session is whole without it.
   */
  follow(threadId: string): void;
  /** Close the connection, one that is still opening too. */
  dispose(): Promise<void>;
}

/** An app-server that does not serve a request to an opted-in connection: a later one cannot land either. */
export function unserved({ body }: AppServerError): boolean {
  if (body.code === -32601) return true;
  return (
    body.code === -32600 && /requires experimentalApi capability|unknown variant|unknown method/iu.test(body.message)
  );
}

export function createCodexThreadRail(options: CodexThreadRailOptions): CodexThreadRail {
  let rail: { readonly client: AppServerClient; readonly opened: Promise<AppServerClient> } | undefined;
  // The thread the connection is subscribed to, or is being subscribed to.
  let subscribed: string | undefined;
  let closed = false;

  return {
    async open(): Promise<AppServerClient> {
      if (closed) throw new Error('the agent binding is disposed');
      if (rail) return rail.opened;
      const threadId = options.threadId();
      if (!threadId) throw new Error('no Codex thread is attached yet');
      const client = new AppServerClient(
        options.connect(),
        options.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: options.requestTimeoutMs },
      );
      client.onServerRequest(() => NO_REPLY);
      client.onNotification((method, params) => {
        if (params) options.onNotification(method, params);
      });
      const opened = (async () => {
        await client.request('initialize', {
          clientInfo: { name: options.name, version: PUPPETEER_VERSION },
          capabilities: { experimentalApi: true },
        });
        client.notify('initialized');
        // Subscribes this connection to the thread, with none of its turns: only then does it hear of it.
        await client.request('thread/resume', { threadId, excludeTurns: true });
        return client;
      })();
      const mine = { client, opened };
      rail = mine;
      subscribed = threadId;
      const forget = (): boolean => {
        if (rail !== mine) return false;
        rail = undefined;
        subscribed = undefined;
        return true;
      };
      client.onClose(() => {
        if (forget()) options.onClosed?.();
      });
      opened.catch(() => {
        forget();
        void client.close().catch(() => undefined);
      });
      return opened;
    },
    follow(threadId): void {
      const mine = rail;
      const left = subscribed;
      if (mine === undefined || left === threadId) return;
      subscribed = threadId;
      void mine.opened
        .then(async (client) => {
          if (rail !== mine) return;
          if (options.leavesThreads && left !== undefined) {
            client.request('thread/unsubscribe', { threadId: left }).catch(() => undefined);
          }
          if (subscribed !== threadId) return;
          await client.request('thread/resume', { threadId, excludeTurns: true });
        })
        .catch(() => undefined);
    },
    async dispose(): Promise<void> {
      closed = true;
      const mine = rail;
      rail = undefined;
      // It may be closed already: nothing is left to stop.
      await mine?.client.close().catch(() => undefined);
    },
  };
}
