/** The SDK connection and its stdio subprocess both live for the full adapter binding. */

import { spawn } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { client, ndJsonStream, RequestError, type MaybePromise } from '@agentclientprotocol/sdk';
import type * as acp from '@agentclientprotocol/sdk';

interface AcpExtensions {
  extMethod?(method: string, params: Record<string, unknown>): MaybePromise<Record<string, unknown>>;
  extNotification?(method: string, params: Record<string, unknown>): MaybePromise<void>;
}

/** Custom transports may implement just the methods needed for a fresh session. */
export interface AcpAgent extends AcpExtensions {
  initialize(params: acp.InitializeRequest): MaybePromise<acp.InitializeResponse>;
  authenticate?(params: acp.AuthenticateRequest): MaybePromise<acp.AuthenticateResponse | void>;
  logout?(params: acp.LogoutRequest): MaybePromise<acp.LogoutResponse | void>;
  authStatus?(params: acp.AuthStatusRequest): MaybePromise<acp.AuthStatusResponse>;
  newSession(params: acp.NewSessionRequest): MaybePromise<acp.NewSessionResponse>;
  loadSession?(params: acp.LoadSessionRequest): MaybePromise<acp.LoadSessionResponse | void>;
  listSessions?(params: acp.ListSessionsRequest): MaybePromise<acp.ListSessionsResponse>;
  deleteSession?(params: acp.DeleteSessionRequest): MaybePromise<acp.DeleteSessionResponse | void>;
  setSessionTitle?(params: acp.SetSessionTitleRequest): MaybePromise<acp.SetSessionTitleResponse>;
  resumeSession?(params: acp.ResumeSessionRequest): MaybePromise<acp.ResumeSessionResponse>;
  closeSession?(params: acp.CloseSessionRequest): MaybePromise<acp.CloseSessionResponse | void>;
  setSessionMode?(params: acp.SetSessionModeRequest): MaybePromise<acp.SetSessionModeResponse | void>;
  setSessionConfigOption?(params: acp.SetSessionConfigOptionRequest): MaybePromise<acp.SetSessionConfigOptionResponse>;
  prompt(params: acp.PromptRequest): MaybePromise<acp.PromptResponse>;
  cancel(params: acp.CancelNotification): MaybePromise<void>;
}

export interface AcpClient extends AcpExtensions {
  sessionUpdate(params: acp.SessionNotification): MaybePromise<void>;
  requestPermission(params: acp.RequestPermissionRequest): MaybePromise<acp.RequestPermissionResponse>;
  readTextFile?(params: acp.ReadTextFileRequest): MaybePromise<acp.ReadTextFileResponse>;
  writeTextFile?(params: acp.WriteTextFileRequest): MaybePromise<acp.WriteTextFileResponse | void>;
  createTerminal?(params: acp.CreateTerminalRequest): MaybePromise<acp.CreateTerminalResponse>;
  terminalOutput?(params: acp.TerminalOutputRequest): MaybePromise<acp.TerminalOutputResponse>;
  waitForTerminalExit?(params: acp.WaitForTerminalExitRequest): MaybePromise<acp.WaitForTerminalExitResponse>;
  killTerminal?(params: acp.KillTerminalRequest): MaybePromise<acp.KillTerminalResponse | void>;
  releaseTerminal?(params: acp.ReleaseTerminalRequest): MaybePromise<acp.ReleaseTerminalResponse | void>;
  authStatusUpdate?(params: acp.AuthStatusUpdateNotification): MaybePromise<void>;
  unstable_createElicitation?(params: acp.CreateElicitationRequest): MaybePromise<acp.CreateElicitationResponse>;
  unstable_completeElicitation?(params: acp.CompleteElicitationNotification): MaybePromise<void>;
}

export interface AcpAgentConnection<Agent extends AcpAgent = AcpAgent> {
  /** The live agent connection (initialize / newSession / prompt / loadSession / …). */
  agent: Agent;
  /** Fires when the underlying transport closes (subprocess exit / disconnect). */
  onClose(handler: (info: { code: number | null; signal: NodeJS.Signals | null }) => void): void;
  /** Tear down the transport, waiting for any owned subprocess to exit. */
  close(): void | Promise<void>;
}

export type AcpConnector<Agent extends AcpAgent = AcpAgent> = (
  toClient: (agent: Agent) => AcpClient,
) => AcpAgentConnection<Agent>;

export interface StdioAcpConnectorOptions {
  /** Agent-specific executable. There is deliberately no protocol-level default. */
  executable: string;
  /** Agent-specific arguments. Defaults to none. */
  args?: readonly string[] | undefined;
  cwd?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
}

function extensionParams(params: unknown): Record<string, unknown> {
  return params && typeof params === 'object' && !Array.isArray(params) ? (params as Record<string, unknown>) : {};
}

/** Stdio exposes the full stable API. Callers still negotiate capabilities with the selected agent. */
export function createStdioAcpConnector(opts: StdioAcpConnectorOptions): AcpConnector<Required<AcpAgent>> {
  return (toClient) => {
    const child = spawn(opts.executable, opts.args ?? [], {
      stdio: ['pipe', 'pipe', 'inherit'],
      cwd: opts.cwd,
      env: opts.env,
    });
    const stream = ndJsonStream(
      Writable.toWeb(child.stdin!) as unknown as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout!) as unknown as ReadableStream<Uint8Array>,
    );
    // Keep optional callbacks bound to their client. An unimplemented operation must
    // fail even if the client registered a catch-all extension handler.
    function dispatch<Args extends unknown[], Result>(
      method: string,
      callback: ((...args: Args) => Result) | undefined,
      ...args: Args
    ): Result {
      if (!callback) throw RequestError.methodNotFound(method);
      return callback.apply(handler, args);
    }
    const connection = client()
      .onNotification('session/update', ({ params }) => handler.sessionUpdate(params))
      .onRequest('session/request_permission', ({ params }) => handler.requestPermission(params))
      .onRequest('fs/read_text_file', ({ method, params }) => dispatch(method, handler.readTextFile, params))
      .onRequest('fs/write_text_file', ({ method, params }) => dispatch(method, handler.writeTextFile, params))
      .onRequest('terminal/create', ({ method, params }) => dispatch(method, handler.createTerminal, params))
      .onRequest('terminal/output', ({ method, params }) => dispatch(method, handler.terminalOutput, params))
      .onRequest('terminal/wait_for_exit', ({ method, params }) =>
        dispatch(method, handler.waitForTerminalExit, params),
      )
      .onRequest('terminal/kill', ({ method, params }) => dispatch(method, handler.killTerminal, params))
      .onRequest('terminal/release', ({ method, params }) => dispatch(method, handler.releaseTerminal, params))
      .onNotification('auth/status_update', ({ method, params }) =>
        handler.authStatusUpdate ? handler.authStatusUpdate(params) : handler.extNotification?.(method, params),
      )
      .onRequest(
        'elicitation/create',
        ({ params }) => handler.unstable_createElicitation?.(params) ?? { action: 'decline' },
      )
      .onNotification('elicitation/complete', ({ params }) => handler.unstable_completeElicitation?.(params))
      .onRequest('*', ({ method, params }) => dispatch(method, handler.extMethod, method, extensionParams(params)))
      .onNotification('*', ({ method, params }) => handler.extNotification?.(method, extensionParams(params)))
      .connect(stream);
    const agent: Required<AcpAgent> = {
      initialize: (params) => connection.agent.request('initialize', params),
      authenticate: (params) => connection.agent.request('authenticate', params),
      logout: (params) => connection.agent.request('logout', params),
      authStatus: (params) => connection.agent.request('auth/status', params),
      newSession: (params) => connection.agent.request('session/new', params),
      loadSession: (params) => connection.agent.request('session/load', params),
      listSessions: (params) => connection.agent.request('session/list', params),
      deleteSession: (params) => connection.agent.request('session/delete', params),
      setSessionTitle: (params) => connection.agent.request('session/set_title', params),
      resumeSession: (params) => connection.agent.request('session/resume', params),
      closeSession: (params) => connection.agent.request('session/close', params),
      setSessionMode: (params) => connection.agent.request('session/set_mode', params),
      setSessionConfigOption: (params) => connection.agent.request('session/set_config_option', params),
      prompt: (params) => connection.agent.request('session/prompt', params),
      cancel: (params) => connection.agent.notify('session/cancel', params),
      extMethod: (method, params) => connection.agent.request<Record<string, unknown>>(method, params),
      extNotification: (method, params) => connection.agent.notify(method, params),
    };
    const handler = toClient(agent);

    let onCls: ((info: { code: number | null; signal: NodeJS.Signals | null }) => void) | undefined;
    let closedInfo: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    const exited = new Promise<void>((resolve) => {
      child.once('close', (code, signal) => {
        closedInfo = { code, signal };
        resolve();
        onCls?.(closedInfo);
      });
    });
    // A failed spawn still emits close; handle error so cleanup can await it.
    child.once('error', () => undefined);
    let closing: Promise<void> | undefined;

    const exitedWithin = async (): Promise<boolean> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          exited.then(() => true),
          new Promise<false>((resolve) => {
            timer = setTimeout(() => resolve(false), 2_000);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };

    const stop = async (): Promise<void> => {
      connection.close();
      if (closedInfo) return;
      child.kill('SIGTERM');
      if (await exitedWithin()) return;
      child.kill('SIGKILL');
      if (!(await exitedWithin())) {
        throw new Error(`ACP process ${child.pid ?? '?'} survived SIGTERM and SIGKILL`);
      }
    };

    return {
      agent,
      onClose: (handler) => {
        onCls = handler;
        if (closedInfo) handler(closedInfo);
      },
      close: () => (closing ??= stop()),
    };
  };
}
