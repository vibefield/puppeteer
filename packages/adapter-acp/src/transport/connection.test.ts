import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createStdioAcpConnector, type AcpAgentConnection, type AcpClient } from './connection.js';

const roots: string[] = [];
const connections: AcpAgentConnection[] = [];

afterEach(async () => {
  await Promise.all(connections.splice(0).map((connection) => connection.close()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function start(script: string): { connection: AcpAgentConnection; root: string } {
  const root = mkdtempSync(join(tmpdir(), 'puppeteer-acp-close-'));
  roots.push(root);
  const connection = createStdioAcpConnector({
    executable: process.execPath,
    args: ['-e', script],
    cwd: root,
  })(() => ({
    sessionUpdate: async () => undefined,
    requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
  }));
  connections.push(connection);
  return { connection, root };
}

describe('ACP subprocess ownership', () => {
  it('waits for exit before completing concurrent transport closes', async () => {
    const { connection, root } = start(`
      const { writeFileSync } = require('node:fs');
      process.on('SIGTERM', () => setTimeout(() => {
        writeFileSync('finished', 'flushed');
        process.exit(0);
      }, 100));
      setInterval(() => {}, 1000);
      writeFileSync('ready', 'yes');
    `);
    await vi.waitFor(() => expect(existsSync(join(root, 'ready'))).toBe(true), { timeout: 5_000 });
    const onClose = vi.fn();
    connection.onClose(onClose);
    await Promise.all([connection.close(), connection.close()]);
    expect(onClose).toHaveBeenCalledTimes(1);
    // Windows terminates the process directly instead of invoking its handler.
    if (process.platform !== 'win32') expect(readFileSync(join(root, 'finished'), 'utf8')).toBe('flushed');
    await connection.close();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it.skipIf(process.platform === 'win32')('reaps a process that ignores SIGTERM', async () => {
    const { connection, root } = start(`
      process.on('SIGTERM', () => {});
      setInterval(() => {}, 1000);
      require('node:fs').writeFileSync('ready', 'yes');
    `);
    await vi.waitFor(() => expect(existsSync(join(root, 'ready'))).toBe(true), { timeout: 5_000 });
    const onClose = vi.fn();
    connection.onClose(onClose);
    await connection.close();
    expect(onClose).toHaveBeenCalledWith({ code: null, signal: 'SIGKILL' });
  });
});

it('keeps the SDK connection alive across requests and dispatches ACP and extension frames in wire order', async () => {
  const script = String.raw`
    const send = message => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }));
    let prompt;
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method, result } = JSON.parse(line);
      if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
      if (method === 'session/new') send({ id, result: { sessionId: 's' } });
      if (method === 'session/prompt') {
        prompt = id;
        send({ method: '_x.ai/queue/changed', params: { runningPromptId: 'p' } });
        send({ method: 'session/update', params: { sessionId: 's', update: {
          sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' }
        } } });
        send({ id: 'permission', method: 'session/request_permission', params: {
          sessionId: 's', toolCall: { toolCallId: 't', title: 'Read' },
          options: [{ optionId: 'no', name: 'No', kind: 'reject_once' }]
        } });
      }
      if (id === 'permission' && result?.outcome?.outcome === 'cancelled') {
        send({ id: 'question', method: 'elicitation/create', params: {
          sessionId: 's', mode: 'form', message: 'Proceed?', requestedSchema: { type: 'object', properties: {} }
        } });
      }
      if (id === 'question' && result?.action === 'decline') send({ id: prompt, result: { stopReason: 'end_turn' } });
    });
  `;
  const frames: string[] = [];
  const connection = createStdioAcpConnector({ executable: process.execPath, args: ['-e', script] })(() => ({
    extNotification(method, params) {
      frames.push(method + '/' + params.runningPromptId);
    },
    sessionUpdate({ update }) {
      frames.push(update.sessionUpdate);
    },
    requestPermission({ toolCall }) {
      frames.push(toolCall.toolCallId);
      return { outcome: { outcome: 'cancelled' } };
    },
    unstable_createElicitation({ message }) {
      frames.push(message);
      return { action: 'decline' };
    },
  }));
  connections.push(connection);
  const { agent } = connection;
  await agent.initialize({ protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } } });
  const { sessionId } = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
  expect(await agent.prompt({ sessionId, prompt: [{ type: 'text', text: 'Hello' }] })).toMatchObject({
    stopReason: 'end_turn',
  });
  expect(frames).toEqual(['_x.ai/queue/changed/p', 'agent_message_chunk', 't', 'Proceed?']);
});

// Ask the subprocess to issue a client request and forward its actual JSON-RPC reply,
// including any error. This exercises SDK validation and dispatch in both directions.
function connectPeer(callbacks: Partial<AcpClient> = {}) {
  const script = String.raw`
    const send = message => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }));
    const calls = [];
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method, params, result, error } = JSON.parse(line);
      if (!method) return send({ id, result: { result, error } });
      if (method === '_test/request') return send({ id, method: params.method, params: params.params });
      if (method === '_test/calls') return send({ id, result: { calls } });
      calls.push({ method, params });
      if (id === undefined) return;
      if (method === 'initialize') return send({ id, result: {
        protocolVersion: 1, authMethods: [{ id: 'local', name: 'Local' }],
        agentCapabilities: { auth: { status: {}, logout: {} }, sessionCapabilities: {
          list: {}, delete: {}, resume: {}, close: {}, setTitle: {}
        } }
      } });
      if (method === 'authenticate') send({ method: 'auth/status_update', params: { state: 'authenticated' } });
      if (method === 'auth/status') return send({ id, result: { state: 'authenticated' } });
      if (method === 'session/new') return send({ id, result: { sessionId: 's' } });
      if (method === 'session/list') return send({ id, result: { sessions: [] } });
      if (method === 'session/set_title') return send({ id, result: { title: params.title } });
      if (method === 'session/set_config_option') return send({ id, result: { configOptions: [] } });
      send({ id, result: {} });
    });
  `;
  const connection = createStdioAcpConnector({ executable: process.execPath, args: ['-e', script] })(() => ({
    sessionUpdate() {},
    requestPermission: () => ({ outcome: { outcome: 'cancelled' } }),
    ...callbacks,
  }));
  connections.push(connection);
  return connection.agent;
}

it('exposes authentication, stable session operations and extension calls over stdio', async () => {
  const authStatusUpdate = vi.fn();
  const agent = connectPeer({ authStatusUpdate });
  const cwd = process.cwd();
  await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
  await agent.authenticate({ methodId: 'local' });
  expect(await agent.authStatus({})).toEqual({ state: 'authenticated' });
  expect(authStatusUpdate).toHaveBeenCalledWith({ state: 'authenticated' });
  const { sessionId } = await agent.newSession({ cwd, mcpServers: [] });
  expect(await agent.listSessions({ cwd })).toEqual({ sessions: [] });
  expect(await agent.setSessionTitle({ sessionId, title: 'Review' })).toEqual({ title: 'Review' });
  await agent.setSessionMode({ sessionId, modeId: 'plan' });
  await agent.setSessionConfigOption({ sessionId, configId: 'model', value: 'test' });
  await agent.closeSession({ sessionId });
  await agent.resumeSession({ sessionId, cwd });
  await agent.deleteSession({ sessionId });
  await agent.logout({});
  await agent.extNotification('_test/notify', { done: true });
  expect((await agent.extMethod('_test/calls', {})).calls).toMatchObject([
    { method: 'initialize' },
    { method: 'authenticate', params: { methodId: 'local' } },
    { method: 'auth/status' },
    { method: 'session/new' },
    { method: 'session/list', params: { cwd } },
    { method: 'session/set_title', params: { sessionId, title: 'Review' } },
    { method: 'session/set_mode', params: { sessionId, modeId: 'plan' } },
    { method: 'session/set_config_option', params: { sessionId, configId: 'model', value: 'test' } },
    { method: 'session/close', params: { sessionId } },
    { method: 'session/resume', params: { sessionId, cwd } },
    { method: 'session/delete', params: { sessionId } },
    { method: 'logout' },
    { method: '_test/notify', params: { done: true } },
  ]);
});

it('routes file, terminal and extension requests to the negotiated client callbacks', async () => {
  const writeTextFile = vi.fn();
  const killTerminal = vi.fn();
  const releaseTerminal = vi.fn();
  const agent = connectPeer({
    readTextFile: async ({ path }) => ({ content: 'read ' + path }),
    writeTextFile,
    createTerminal: ({ command }) => ({ terminalId: command }),
    terminalOutput: ({ terminalId }) => ({ output: terminalId, truncated: false }),
    waitForTerminalExit: async () => ({ exitCode: 0 }),
    killTerminal,
    releaseTerminal,
    extMethod: (method, params) => ({ method, params }),
  });
  await agent.initialize({
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
  });
  const { sessionId } = await agent.newSession({ cwd: process.cwd(), mcpServers: [] });
  const request = (method: string, params: object) => agent.extMethod('_test/request', { method, params });
  const file = { sessionId, path: join(process.cwd(), 'example.txt') };
  expect(await request('fs/read_text_file', file)).toEqual({ result: { content: 'read ' + file.path } });
  expect(await request('fs/write_text_file', { ...file, content: 'hello' })).toEqual({ result: {} });
  expect(writeTextFile).toHaveBeenCalledWith({ ...file, content: 'hello' });
  const terminal = { sessionId, terminalId: 'test' };
  expect(await request('terminal/create', { sessionId, command: 'test' })).toEqual({ result: { terminalId: 'test' } });
  expect(await request('terminal/output', terminal)).toEqual({ result: { output: 'test', truncated: false } });
  expect(await request('terminal/kill', terminal)).toEqual({ result: {} });
  expect(killTerminal).toHaveBeenCalledWith(terminal);
  expect(await request('terminal/wait_for_exit', terminal)).toEqual({ result: { exitCode: 0 } });
  expect(await request('terminal/release', terminal)).toEqual({ result: {} });
  expect(releaseTerminal).toHaveBeenCalledWith(terminal);
  expect(await request('_vendor/echo', { value: 7 })).toEqual({
    result: { method: '_vendor/echo', params: { value: 7 } },
  });
});

it('rejects unimplemented client operations without forwarding them to extension code', async () => {
  const extMethod = vi.fn();
  const agent = connectPeer({ extMethod });
  await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
  const reply = await agent.extMethod('_test/request', {
    method: 'terminal/release',
    params: { sessionId: 's', terminalId: 't' },
  });
  expect(reply).toMatchObject({ error: { code: -32601 } });
  expect(extMethod).not.toHaveBeenCalled();
});

it('keeps the legacy notification fallback and rejects extension requests without a handler', async () => {
  const extNotification = vi.fn();
  const agent = connectPeer({ extNotification });
  await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
  await agent.authenticate({ methodId: 'local' });
  expect(extNotification).toHaveBeenCalledWith('auth/status_update', { state: 'authenticated' });
  expect(await agent.extMethod('_test/request', { method: '_vendor/echo', params: {} })).toMatchObject({
    error: { code: -32601 },
  });
});
