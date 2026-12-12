import { describe, expect, it } from 'vitest';
import { OpenCodeV2Client } from './client-v2.js';

function clientWith(responses: unknown[]) {
  const calls: Array<{ path: string; method: string | undefined; body: unknown }> = [];
  const client = new OpenCodeV2Client({
    origin: 'http://127.0.0.1:1234',
    directory: '/workspace',
    username: 'opencode',
    password: 'test-only',
    async fetchImpl(input, init) {
      const url = new URL(String(input));
      expect(url.origin).toBe('http://127.0.0.1:1234');
      expect(new Headers(init?.headers).has('authorization')).toBe(true);
      calls.push({
        path: url.pathname,
        method: init?.method,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      const body = responses.shift();
      return body === undefined ? new Response(null, { status: 204 }) : Response.json(body);
    },
  });
  return { client, calls };
}

describe('OpenCode 2.5.1 HttpApi', () => {
  const session = { id: 'ses_one', location: { directory: '/workspace' } };
  it('uses the native location, unwraps data, and requires the exact session and user message receipt', async () => {
    const receipt = { sessionID: session.id, id: 'msg_one' };
    const { client, calls } = clientWith([
      { data: session },
      { data: receipt },
      { data: { ...receipt, sessionID: 'ses_other' } },
      { data: session },
    ]);
    expect(await client.createSession({ agent: 'build' })).toEqual(session);
    const prompt = { messageID: 'msg_one', parts: [{ type: 'text' as const, text: 'Hello' }] };
    await client.submitPrompt(session.id, prompt);
    expect(calls).toEqual([
      { method: 'POST', path: '/api/session', body: { location: session.location, agent: 'build' } },
      { method: 'POST', path: '/api/session/ses_one/prompt', body: { id: receipt.id, text: 'Hello' } },
    ]);
    await expect(client.submitPrompt(session.id, prompt)).rejects.toThrow('receipt');
    await expect(client.getSession('ses_other')).rejects.toThrow('identity');
    await expect(client.getSession('..')).rejects.toThrow('ID');
    expect(calls).toHaveLength(4);
  });

  it('resumes with a read only and applies explicit rules only to a new session', async () => {
    const { client, calls } = clientWith([{ data: session }, { data: session }]);
    const permissions = [{ action: '*', resource: '*', effect: 'deny' }];
    await client.createSession({ permissions });
    await client.getSession(session.id);
    expect(calls).toEqual([
      { method: 'POST', path: '/api/session', body: { location: session.location, permissions } },
      { method: 'GET', path: '/api/session/ses_one', body: undefined },
    ]);
  });

  it('sends scoped permission decisions, keyed form answers, and interruption requests', async () => {
    const form = {
      id: 'frm_form',
      sessionID: session.id,
      fields: [
        { type: 'string', key: 'name' },
        { type: 'multiselect', key: 'choices', options: [{ value: 'abc', label: 'A' }] },
      ],
    };
    const { client, calls } = clientWith([undefined, { data: [form] }, undefined, undefined, { interrupted: true }]);
    expect(await client.replyPermission(session.id, 'per_one', 'once')).toBe(true);
    expect(await client.replyQuestion(session.id, 'frm_form', [['test'], ['A']])).toBe(true);
    expect(await client.replyQuestion(session.id, 'frm_form')).toBe(true);
    expect(await client.abort(session.id)).toBe(true);
    expect(calls).toEqual([
      { method: 'POST', path: '/api/session/ses_one/permission/per_one/reply', body: { decision: 'once' } },
      { method: 'GET', path: '/api/session/ses_one/form', body: undefined },
      {
        method: 'POST',
        path: '/api/session/ses_one/form/frm_form/reply',
        body: { answer: { name: 'test', choices: ['abc'] } },
      },
      { method: 'DELETE', path: '/api/session/ses_one/form/frm_form', body: undefined },
      { method: 'POST', path: '/api/session/ses_one/interrupt', body: undefined },
    ]);
  });
});
