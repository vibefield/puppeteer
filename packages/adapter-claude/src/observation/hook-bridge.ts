/**
 * Hook bridge — loopback HTTP endpoint receiving Claude Code hook POSTs
 * (DESIGN §16.4/§16.6; transport verified live in Phase 0 run F).
 *
 * Rules enforced here, per §16.6:
 * - binds loopback only, ephemeral port by default
 * - authenticates every request (bearer token, constant-time compare)
 * - bounds what it retains; an authenticated hook or status body is reduced,
 *   never refused (past `maxBodyBytes`, bounded-json.ts); an OTLP batch keeps
 *   its refusal cap
 * - applies a hard request timeout
 * - acknowledges observational events IMMEDIATELY (Claude's hook timeout is
 *   seconds — nothing downstream of the 200 may block the agent); one route is
 *   no observation and is answered instead: the model-switch mod's request,
 *   which waits for no hook and may stay open (`serveModelSwitch`)
 * - parses JSON safely; malformed events are logged to the sink, never thrown
 * - rejects hook/status events for sessions this bridge does not own, and
 *   acknowledges without observing the ones the owner asks it to ignore (a
 *   native resume's throwaway boot session); batched OTLP records are
 *   exact-session filtered by the owning driver after decode
 *
 * Payloads carry no timestamps — `receivedAt` is stamped here and is the
 * ingestion clock retained on the adapter candidate upstream.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createBoundedJsonBody, parseJsonObject, type BodyReduction, type BoundedJsonResult } from './bounded-json.js';

export interface NativeHookEnvelope {
  requestId: string;
  receivedAt: string;
  body: Record<string, unknown>;
  /**
   * Set when the body arrived larger than the bridge keeps whole: `body` is the
   * reduced one (elided values read null) and this says what was lost.
   */
  reduced?: BodyReduction | undefined;
  /**
   * Set on the hook the owner's verdict rotated the observed session to (an
   * in-process `/clear` or `/resume`): the session starts over from it.
   */
  rotated?: boolean | undefined;
}

export type NativeStatusLineEnvelope = NativeHookEnvelope;
export type NativeSubagentStatusLineEnvelope = NativeHookEnvelope;
export type NativeOtelLogsEnvelope = NativeHookEnvelope;

export type HookBridgeRequestKind = 'hook' | 'statusline' | 'subagent-statusline' | 'otel-logs' | 'model-switch';

/**
 * Answers one request of the model-switch mod's (`launch/model-switch-mod.ts`) when there is something to say;
 * `closed` aborts when Claude let the connection go before that.
 */
export type HookBridgeModelSwitchResponder = (
  poll: Readonly<Record<string, unknown>>,
  closed: AbortSignal,
) => Promise<object>;

/**
 * The owner's verdict on one request: observe it, refuse it (403), acknowledge
 * it and drop it (200, no fan-out) when the session is real but not the one
 * being observed, or observe it as the hook the observed session rotated to
 * (its envelope says `rotated`).
 */
export type HookBridgeSessionVerdict = boolean | 'ignore' | 'rotate';

export interface HookBridgeOptions {
  /** Explicit hook/status session allow-list; events for other sessions get 403. */
  allowSession: (
    sessionId: string,
    kind: HookBridgeRequestKind,
    body: Readonly<Record<string, unknown>>,
  ) => HookBridgeSessionVerdict;
  port?: number | undefined;
  token?: string | undefined;
  /**
   * A hook or status body up to this many bytes is kept whole (default
   * 256 KiB); a larger one is reduced to about this many, never refused.
   */
  maxBodyBytes?: number | undefined;
  /** An OTLP batch past this many bytes is reset at the socket ('too-large'); defaults to 2 MiB. */
  maxOtlpBodyBytes?: number | undefined;
  onProtocolError?:
    ((kind: 'auth' | 'too-large' | 'malformed' | 'unknown-session', detail: string) => void) | undefined;
}

export interface HookBridge {
  readonly token: string;
  /** http://127.0.0.1:<port>/hooks — available after start(). */
  endpoint(): string;
  /** Authenticated status-line telemetry endpoint on the same loopback server. */
  statusLineEndpoint(): string;
  /** Authenticated child-status telemetry endpoint on the same loopback server. */
  subagentStatusLineEndpoint(): string;
  /** Authenticated OTLP/HTTP JSON logs endpoint on the same loopback server. */
  otelLogsEndpoint(): string;
  /** Where the model-switch mod asks, on the same loopback server; its version is the mod's protocol. */
  modelSwitchEndpoint?(): string;
  start(): Promise<void>;
  onEvent(listener: (envelope: NativeHookEnvelope) => void): () => void;
  onStatusLine(listener: (envelope: NativeStatusLineEnvelope) => void): () => void;
  onSubagentStatusLine(listener: (envelope: NativeSubagentStatusLineEnvelope) => void): () => void;
  onOtelLogs(listener: (envelope: NativeOtelLogsEnvelope) => void): () => void;
  /** Who answers the model-switch mod. Until one does, its requests are answered 404 and it asks again later. */
  serveModelSwitch?(responder: HookBridgeModelSwitchResponder): void;
  /** Unexpected listener/server failure; intentional dispose does not fire it. */
  onUnavailable(listener: (reason: string) => void): () => void;
  /**
   * Close the listener. With `drain` (a host releasing a live process) the
   * connections are not reset: a post in flight from the process completes,
   * and the close waits a bounded moment for it before forcing.
   */
  dispose(options?: { drain?: boolean | undefined }): Promise<void>;
}

const HOST = '127.0.0.1';
const DEFAULT_MAX_BODY = 256 * 1024;
const DEFAULT_MAX_OTLP_BODY = 2 * 1024 * 1024;
const MODEL_SWITCH_PATH = '/model-switch/v1';

function tokenMatches(header: string | undefined, token: string): boolean {
  if (!header?.startsWith('Bearer ')) return false;
  const presented = Buffer.from(header.slice(7));
  const expected = Buffer.from(token);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

/** How long a releasing close lets an in-flight post finish before forcing. */
const DRAIN_MS = 500;

export function createHookBridge(options: HookBridgeOptions): HookBridge {
  const token = options.token ?? randomUUID();
  const maxBody = options.maxBodyBytes ?? DEFAULT_MAX_BODY;
  const maxOtlpBody = options.maxOtlpBodyBytes ?? DEFAULT_MAX_OTLP_BODY;
  const listeners = new Set<(e: NativeHookEnvelope) => void>();
  const statusLineListeners = new Set<(e: NativeStatusLineEnvelope) => void>();
  const subagentStatusLineListeners = new Set<(e: NativeSubagentStatusLineEnvelope) => void>();
  const otelLogsListeners = new Set<(e: NativeOtelLogsEnvelope) => void>();
  const unavailableListeners = new Set<(reason: string) => void>();
  let modelSwitchResponder: HookBridgeModelSwitchResponder | undefined;
  let server: Server | null = null;
  let port = 0;
  let listening = false;
  let intentionalClose = false;
  let unavailableReported = false;
  let unavailableReason: string | undefined;

  function reportUnavailable(reason: string): void {
    if (intentionalClose || unavailableReported) return;
    unavailableReported = true;
    unavailableReason = reason;
    for (const listener of unavailableListeners) {
      try {
        listener(reason);
      } catch {
        // Observation diagnostics cannot destabilize the bridge.
      }
    }
  }

  function reject(
    res: ServerResponse,
    status: number,
    kind: 'auth' | 'too-large' | 'malformed' | 'unknown-session',
    detail: string,
  ): void {
    options.onProtocolError?.(kind, detail);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end('{}');
  }

  /** The one answer that waits: held until the responder has something to say, or Claude has let go. */
  function answerModelSwitch(poll: Readonly<Record<string, unknown>>, res: ServerResponse): void {
    const closed = new AbortController();
    res.once('close', () => closed.abort());
    const send = (status: number, answer: object): void => {
      if (closed.signal.aborted) return;
      // Its connection ends with it: kept alive, it would hold a releasing close open for nothing.
      res.writeHead(status, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify(answer));
    };
    if (modelSwitchResponder === undefined) {
      send(404, {});
      return;
    }
    modelSwitchResponder(poll, closed.signal).then(
      (answer) => send(200, answer),
      () => send(500, {}),
    );
  }

  function handle(req: IncomingMessage, res: ServerResponse): void {
    const path = req.url?.split('?', 1)[0];
    const requestKind: HookBridgeRequestKind | undefined =
      path === '/v1/logs'
        ? 'otel-logs'
        : path === '/subagent-statusline'
          ? 'subagent-statusline'
          : path === '/statusline'
            ? 'statusline'
            : path === '/hooks'
              ? 'hook'
              : path === MODEL_SWITCH_PATH
                ? 'model-switch'
                : undefined;
    const targetListeners =
      requestKind === 'otel-logs'
        ? otelLogsListeners
        : requestKind === 'subagent-statusline'
          ? subagentStatusLineListeners
          : requestKind === 'statusline'
            ? statusLineListeners
            : listeners;
    if (!requestKind) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{}');
      return;
    }
    if (!tokenMatches(req.headers.authorization, token)) {
      reject(res, 401, 'auth', 'bad or missing bearer token');
      return;
    }

    const answer = (read: BoundedJsonResult): void => {
      if (read.kind === 'malformed') {
        reject(res, 400, 'malformed', read.message);
        return;
      }
      const body = read.body;

      let rotated = false;
      if (requestKind !== 'otel-logs') {
        const sessionId = body.session_id;
        const verdict = typeof sessionId === 'string' ? options.allowSession(sessionId, requestKind, body) : false;
        if (verdict === false) {
          reject(res, 403, 'unknown-session', String(sessionId ?? 'missing session_id'));
          return;
        }
        if (verdict === 'ignore') {
          // Claude delivered a legitimate hook for a session nobody observes;
          // a refusal would only make Claude record a failure against it.
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{}');
          return;
        }
        rotated = verdict === 'rotate';
      }

      if (requestKind === 'model-switch') {
        answerModelSwitch(body, res);
        return;
      }

      // Ack before fan-out: listeners must never hold Claude's hook open.
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');

      const envelope: NativeHookEnvelope = {
        requestId: randomUUID(),
        receivedAt: new Date().toISOString(),
        body,
        ...(read.kind === 'reduced' ? { reduced: read.reduced } : {}),
        ...(rotated ? { rotated } : {}),
      };
      for (const listener of targetListeners) {
        try {
          listener(envelope);
        } catch {
          // A misbehaving consumer must not affect the agent-facing endpoint.
        }
      }
    };

    if (requestKind === 'otel-logs') {
      // An OTLP batch keeps its refusal cap: past it the socket is reset.
      const chunks: Buffer[] = [];
      let size = 0;
      let overflowed = false;
      req.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxOtlpBody) {
          overflowed = true;
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('close', () => {
        if (overflowed) options.onProtocolError?.('too-large', `body exceeded ${maxOtlpBody} bytes`);
      });
      req.on('end', () => answer(parseJsonObject(Buffer.concat(chunks))));
      return;
    }

    // Authentication was read from the headers before any body byte, so only a
    // token holder (the run's own process tree) streams this far; the body is
    // never refused for its size, only reduced.
    const collector = createBoundedJsonBody({ retainBytes: maxBody });
    req.on('data', (chunk: Buffer) => collector.push(chunk));
    req.on('end', () => answer(collector.end()));
  }

  return {
    token,
    endpoint: () => `http://${HOST}:${port}/hooks`,
    statusLineEndpoint: () => `http://${HOST}:${port}/statusline`,
    subagentStatusLineEndpoint: () => `http://${HOST}:${port}/subagent-statusline`,
    otelLogsEndpoint: () => `http://${HOST}:${port}/v1/logs`,
    modelSwitchEndpoint: () => `http://${HOST}:${port}${MODEL_SWITCH_PATH}`,

    start(): Promise<void> {
      if (server) return Promise.resolve();
      return new Promise((resolve, reject_) => {
        server = createServer(handle);
        server.on('error', (error) => {
          if (!listening) reject_(error);
          else reportUnavailable(error.message);
        });
        server.on('close', () => {
          const wasListening = listening;
          listening = false;
          if (wasListening) reportUnavailable('hook bridge listener closed unexpectedly');
        });
        // A post must arrive whole within this: the one bound on how long a
        // token holder may stream, and a stuck client's end.
        server.requestTimeout = 10_000;
        server.listen(options.port ?? 0, HOST, () => {
          const address = server!.address();
          port = typeof address === 'object' && address ? address.port : 0;
          listening = true;
          resolve();
        });
      });
    },

    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onStatusLine(listener) {
      statusLineListeners.add(listener);
      return () => statusLineListeners.delete(listener);
    },
    onSubagentStatusLine(listener) {
      subagentStatusLineListeners.add(listener);
      return () => subagentStatusLineListeners.delete(listener);
    },
    onOtelLogs(listener) {
      otelLogsListeners.add(listener);
      return () => otelLogsListeners.delete(listener);
    },
    serveModelSwitch(responder) {
      modelSwitchResponder = responder;
    },
    onUnavailable(listener) {
      unavailableListeners.add(listener);
      if (unavailableReason) {
        try {
          listener(unavailableReason);
        } catch {
          // Same isolation guarantee as live unavailable fan-out.
        }
      }
      return () => unavailableListeners.delete(listener);
    },

    dispose(options): Promise<void> {
      intentionalClose = true;
      listeners.clear();
      statusLineListeners.clear();
      subagentStatusLineListeners.clear();
      otelLogsListeners.clear();
      modelSwitchResponder = undefined;
      unavailableListeners.clear();
      const s = server;
      server = null;
      if (!s) return Promise.resolve();
      return new Promise((resolve) => {
        if (options?.drain) {
          // idle keep-alive connections would hold the close open; in-flight
          // posts get a bounded moment, then everything is forced
          s.closeIdleConnections?.();
          const force = setTimeout(() => s.closeAllConnections?.(), DRAIN_MS);
          force.unref();
          s.close(() => {
            clearTimeout(force);
            resolve();
          });
          return;
        }
        s.closeAllConnections?.();
        s.close(() => resolve());
      });
    },
  };
}
