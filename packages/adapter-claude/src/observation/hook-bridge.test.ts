import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeClaudeHookPayload } from '../test-support/claude-fixtures.js';
import { createHookBridge, type HookBridge, type NativeHookEnvelope } from './hook-bridge.js';

const OWNED_SESSION = '00000000-0000-4000-8000-00000000cafe';

let bridge: HookBridge | null = null;
afterEach(async () => {
  await bridge?.dispose();
  bridge = null;
});

async function startBridge(options?: { maxBodyBytes?: number }) {
  const errors: Array<{ kind: string; detail: string }> = [];
  const events: NativeHookEnvelope[] = [];
  bridge = createHookBridge({
    allowSession: (id) => id === OWNED_SESSION,
    maxBodyBytes: options?.maxBodyBytes,
    onProtocolError: (kind, detail) => errors.push({ kind, detail }),
  });
  bridge.onEvent((e) => events.push(e));
  await bridge.start();
  return { bridge: bridge!, errors, events };
}

function post(url: string, token: string | null, body: string) {
  return fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body,
  });
}

describe('createHookBridge', () => {
  it('accepts an authenticated hook POST and emits the envelope', async () => {
    const { bridge: b, events } = await startBridge();
    const payload = fakeClaudeHookPayload('UserPromptSubmit', { session_id: OWNED_SESSION, prompt: 'hi' });
    const res = await post(b.endpoint(), b.token, JSON.stringify(payload));
    expect(res.status).toBe(200);
    expect(events).toHaveLength(1);
    expect(events[0]!.body).toEqual(payload);
    expect(Date.parse(events[0]!.receivedAt)).toBeGreaterThan(0);
  });

  it('routes authenticated status-line payloads separately from hooks', async () => {
    const { bridge: b } = await startBridge();
    const hooks: NativeHookEnvelope[] = [];
    const statuses: NativeHookEnvelope[] = [];
    b.onEvent((event) => hooks.push(event));
    b.onStatusLine((event) => statuses.push(event));
    const payload = { session_id: OWNED_SESSION, context_window: { context_window_size: 200_000 } };

    const res = await post(b.statusLineEndpoint(), b.token, JSON.stringify(payload));
    expect(res.status).toBe(200);
    expect(hooks).toEqual([]);
    expect(statuses).toHaveLength(1);
    expect(statuses[0]!.body).toEqual(payload);
  });

  it('routes the full child-status snapshot on its own authenticated channel', async () => {
    const { bridge: b } = await startBridge();
    const hooks: NativeHookEnvelope[] = [];
    const roots: NativeHookEnvelope[] = [];
    const children: NativeHookEnvelope[] = [];
    b.onEvent((event) => hooks.push(event));
    b.onStatusLine((event) => roots.push(event));
    b.onSubagentStatusLine((event) => children.push(event));
    const payload = {
      session_id: OWNED_SESSION,
      columns: 80,
      tasks: [{ id: 'child-task', tokenCount: 120 }],
    };

    const res = await post(b.subagentStatusLineEndpoint(), b.token, JSON.stringify(payload));
    expect(res.status).toBe(200);
    expect(hooks).toEqual([]);
    expect(roots).toEqual([]);
    expect(children).toHaveLength(1);
    expect(children[0]!.body).toEqual(payload);
  });

  it('routes authenticated OTLP log batches without requiring a hook-shaped session field', async () => {
    const { bridge: b } = await startBridge();
    const logs: NativeHookEnvelope[] = [];
    b.onOtelLogs((event) => logs.push(event));
    const payload = {
      resourceLogs: [{ scopeLogs: [{ logRecords: [{ body: { stringValue: 'claude_code.api_request' } }] }] }],
    };

    const res = await post(b.otelLogsEndpoint(), b.token, JSON.stringify(payload));
    expect(res.status).toBe(200);
    expect(logs).toHaveLength(1);
    expect(logs[0]!.body).toEqual(payload);
  });

  it('rejects a missing or wrong bearer token with 401 and emits nothing', async () => {
    const { bridge: b, events, errors } = await startBridge();
    const payload = JSON.stringify(fakeClaudeHookPayload('Stop', { session_id: OWNED_SESSION }));
    expect((await post(b.endpoint(), null, payload)).status).toBe(401);
    expect((await post(b.endpoint(), 'wrong-token', payload)).status).toBe(401);
    expect(events).toHaveLength(0);
    expect(errors.filter((e) => e.kind === 'auth')).toHaveLength(2);
  });

  it('rejects events for sessions it does not own with 403 (DESIGN §16.6)', async () => {
    const { bridge: b, events, errors } = await startBridge();
    const foreign = fakeClaudeHookPayload('Stop', { session_id: 'someone-elses-session' });
    expect((await post(b.endpoint(), b.token, JSON.stringify(foreign))).status).toBe(403);
    expect(events).toHaveLength(0);
    expect(errors[0]!.kind).toBe('unknown-session');
  });

  it('acknowledges and drops events its owner asks it to ignore', async () => {
    const bootSession = '00000000-0000-4000-8000-0000000000b0';
    const errors: Array<{ kind: string; detail: string }> = [];
    const events: NativeHookEnvelope[] = [];
    bridge = createHookBridge({
      allowSession: (id) => (id === OWNED_SESSION ? true : id === bootSession ? 'ignore' : false),
      onProtocolError: (kind, detail) => errors.push({ kind, detail }),
    });
    bridge.onEvent((e) => events.push(e));
    await bridge.start();
    const boot = fakeClaudeHookPayload('Stop', { session_id: bootSession });
    expect((await post(bridge.endpoint(), bridge.token, JSON.stringify(boot))).status).toBe(200);
    expect(events).toHaveLength(0);
    expect(errors).toEqual([]);
    const owned = fakeClaudeHookPayload('Stop', { session_id: OWNED_SESSION });
    expect((await post(bridge.endpoint(), bridge.token, JSON.stringify(owned))).status).toBe(200);
    expect(events).toHaveLength(1);
    const foreign = fakeClaudeHookPayload('Stop', { session_id: 'someone-elses-session' });
    expect((await post(bridge.endpoint(), bridge.token, JSON.stringify(foreign))).status).toBe(403);
    expect(errors.map((e) => e.kind)).toEqual(['unknown-session']);
  });

  it('stamps the hook its owner rotated to, so the observed session starts over there', async () => {
    const rotatedTo = '00000000-0000-4000-8000-0000000000d0';
    const events: NativeHookEnvelope[] = [];
    bridge = createHookBridge({
      allowSession: (id) => (id === OWNED_SESSION ? true : id === rotatedTo ? 'rotate' : false),
    });
    bridge.onEvent((e) => events.push(e));
    await bridge.start();
    const owned = fakeClaudeHookPayload('SessionEnd', { session_id: OWNED_SESSION, reason: 'clear' });
    expect((await post(bridge.endpoint(), bridge.token, JSON.stringify(owned))).status).toBe(200);
    const start = fakeClaudeHookPayload('SessionStart', { session_id: rotatedTo, source: 'clear' });
    expect((await post(bridge.endpoint(), bridge.token, JSON.stringify(start))).status).toBe(200);
    expect(events.map((e) => [e.body.hook_event_name, e.rotated])).toEqual([
      ['SessionEnd', undefined],
      ['SessionStart', true],
    ]);
  });

  it('rejects malformed JSON with 400 without crashing', async () => {
    const { bridge: b, events, errors } = await startBridge();
    expect((await post(b.endpoint(), b.token, '{nope')).status).toBe(400);
    expect((await post(b.endpoint(), b.token, '"a string"')).status).toBe(400);
    expect(events).toHaveLength(0);
    expect(errors.every((e) => e.kind === 'malformed')).toBe(true);
    // Still serving afterwards.
    const ok = await post(
      b.endpoint(),
      b.token,
      JSON.stringify(fakeClaudeHookPayload('Stop', { session_id: OWNED_SESSION })),
    );
    expect(ok.status).toBe(200);
  });

  it('keeps the OTLP route its refusal cap: a batch past 2 MiB is reset at the socket and reported', async () => {
    let reportTooLarge!: (detail: string) => void;
    const tooLarge = new Promise<string>((resolve) => (reportTooLarge = resolve));
    const logs: NativeHookEnvelope[] = [];
    bridge = createHookBridge({
      allowSession: (id) => id === OWNED_SESSION,
      onProtocolError: (kind, detail) => {
        if (kind === 'too-large') reportTooLarge(detail);
      },
    });
    bridge.onOtelLogs((event) => logs.push(event));
    await bridge.start();
    const batch = JSON.stringify({
      resourceLogs: [{ scopeLogs: [{ logRecords: [{ body: { stringValue: 'x'.repeat(2 * 1024 * 1024) } }] }] }],
    });

    await post(bridge.otelLogsEndpoint(), bridge.token, batch).catch(() => undefined); // reset mid-request
    expect(await tooLarge).toBe(`body exceeded ${2 * 1024 * 1024} bytes`);
    expect(logs).toEqual([]);
  });

  it('answers a hook body past the budget 200 and fans it out reduced, the ids after the bulk intact', async () => {
    const { bridge: b, events, errors } = await startBridge();
    // an image Read: Claude posts the whole tool_response, base64 and all, before tool_use_id
    const payload = fakeClaudeHookPayload('PostToolUse', {
      session_id: OWNED_SESSION,
      tool_name: 'Read',
      tool_input: { file_path: '/tmp/fake-agent/screenshot.png' },
      tool_response: { type: 'image', file: { base64: 'A'.repeat(300 * 1024), type: 'image/png' } },
      tool_use_id: 'toolu_image',
    });
    const text = JSON.stringify(payload);

    const res = await post(b.endpoint(), b.token, text);
    expect(res.status).toBe(200);
    expect(events).toHaveLength(1);
    expect(events[0]!.body).toEqual({
      ...payload,
      tool_response: { type: 'image', file: { base64: null, type: 'image/png' } },
    });
    expect(events[0]!.reduced).toEqual({
      receivedBytes: Buffer.byteLength(text),
      elided: 1,
      paths: ['tool_response.file.base64'],
    });
    expect(errors).toEqual([]);
  });

  it('reduces a status-line body past maxBodyBytes the same way', async () => {
    const { bridge: b, errors } = await startBridge({ maxBodyBytes: 1024 });
    const statuses: NativeHookEnvelope[] = [];
    b.onStatusLine((event) => statuses.push(event));
    const payload = {
      session_id: OWNED_SESSION,
      context_window: { context_window_size: 200_000 },
      blob: 'x'.repeat(64 * 1024),
    };

    const res = await post(b.statusLineEndpoint(), b.token, JSON.stringify(payload));
    expect(res.status).toBe(200);
    expect(statuses).toHaveLength(1);
    expect(statuses[0]!.body).toEqual({ ...payload, blob: null });
    expect(statuses[0]!.reduced).toMatchObject({ elided: 1, paths: ['blob'] });
    expect(errors).toEqual([]);
  });

  it('a throwing consumer does not break the agent-facing endpoint', async () => {
    const { bridge: b, events } = await startBridge();
    b.onEvent(() => {
      throw new Error('bad consumer');
    });
    const res = await post(
      b.endpoint(),
      b.token,
      JSON.stringify(fakeClaudeHookPayload('Stop', { session_id: OWNED_SESSION })),
    );
    expect(res.status).toBe(200);
    expect(events).toHaveLength(1);
  });

  it('does not report intentional disposal as observation-rail failure', async () => {
    const { bridge: b } = await startBridge();
    const reasons: string[] = [];
    b.onUnavailable((reason) => reasons.push(reason));
    await b.dispose();
    bridge = null;
    expect(reasons).toEqual([]);
  });
});

describe('the model-switch route', () => {
  const poll = { session_id: OWNED_SESSION, nonce: 'a-nonce' };

  it('holds a request until its responder answers, and hands it to no observer', async () => {
    const { bridge: b, events } = await startBridge();
    let answer!: (value: object) => void;
    const polls: unknown[] = [];
    b.serveModelSwitch!((body) => {
      polls.push(body);
      return new Promise((resolve) => (answer = resolve));
    });
    expect(b.modelSwitchEndpoint!()).toBe(b.endpoint().replace('/hooks', '/model-switch/v1'));
    const response = post(b.modelSwitchEndpoint!(), b.token, JSON.stringify(poll));
    await vi.waitFor(() => expect(polls).toEqual([poll]));
    // Hooks are answered meanwhile, as ever.
    const hook = JSON.stringify(fakeClaudeHookPayload('Stop', { session_id: OWNED_SESSION }));
    expect((await post(b.endpoint(), b.token, hook)).status).toBe(200);
    expect(await Promise.race([response, Promise.resolve('held')])).toBe('held');

    answer({ ask: { model: 'opus' } });
    expect((await response).status).toBe(200);
    expect(await (await response).json()).toEqual({ ask: { model: 'opus' } });
    expect(events.map(({ body }) => body.hook_event_name)).toEqual(['Stop']);
  });

  it('keeps the other routes’ doors: the bearer first, then the session', async () => {
    const { bridge: b, errors } = await startBridge();
    const responder = vi.fn(() => Promise.resolve({}));
    b.serveModelSwitch!(responder);
    const foreign = JSON.stringify({ ...poll, session_id: 'someone-elses-session' });
    expect((await post(b.modelSwitchEndpoint!(), 'wrong-token', JSON.stringify(poll))).status).toBe(401);
    expect((await post(b.modelSwitchEndpoint!(), b.token, foreign)).status).toBe(403);
    expect((await post(b.modelSwitchEndpoint!(), b.token, '{nope')).status).toBe(400);
    expect(errors.map(({ kind }) => kind)).toEqual(['auth', 'unknown-session', 'malformed']);
    expect(responder).not.toHaveBeenCalled();
  });

  it('answers 404 while nothing serves it, and 500 when what serves it fails', async () => {
    const { bridge: b } = await startBridge();
    expect((await post(b.modelSwitchEndpoint!(), b.token, JSON.stringify(poll))).status).toBe(404);
    b.serveModelSwitch!(() => Promise.reject(new Error('gone')));
    expect((await post(b.modelSwitchEndpoint!(), b.token, JSON.stringify(poll))).status).toBe(500);
  });

  it('tells its responder when Claude lets the connection go', async () => {
    const { bridge: b } = await startBridge();
    let connection: AbortSignal | undefined;
    b.serveModelSwitch!((_body, closed) => {
      connection = closed;
      return new Promise(() => undefined);
    });
    const claude = new AbortController();
    const response = fetch(b.modelSwitchEndpoint!(), {
      method: 'POST',
      headers: { authorization: `Bearer ${b.token}` },
      body: JSON.stringify(poll),
      signal: claude.signal,
    }).catch(() => 'aborted');
    await vi.waitFor(() => expect(connection?.aborted).toBe(false));
    claude.abort();
    await vi.waitFor(() => expect(connection?.aborted).toBe(true));
    await expect(response).resolves.toBe('aborted');
  });

  it('leaves a releasing close nothing to wait out once the request is answered', async () => {
    const { bridge: b } = await startBridge();
    let answer!: (value: object) => void;
    b.serveModelSwitch!(() => new Promise((resolve) => (answer = resolve)));
    const response = post(b.modelSwitchEndpoint!(), b.token, JSON.stringify(poll));
    await vi.waitFor(() => expect(answer).toBeDefined());
    const started = performance.now();
    answer({});
    await b.dispose({ drain: true });
    bridge = null;
    expect(performance.now() - started).toBeLessThan(250);
    expect(await (await response).json()).toEqual({});
  });
});
