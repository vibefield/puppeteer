import { afterEach, describe, expect, it } from 'vitest';
import type { AcpAgent, AcpAgentConnection } from '@vibefield/puppeteer-adapter-acp';
import { heardBy, standInGrok, type StandInReplies, type StandInReply } from '../test-support/stand-in-agent.js';
import { createGrokModelSwitch } from './model-switch.js';

const SET = 'session/set_config_option';
const HIGH = { kind: 'control', controlId: 'effort', value: 'high' } as const;

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** What Grok answers a change with: the session's options as they now stand (source 1.0.45, `build_acp_config_options`). */
function standing(model: string, effort?: string): StandInReply {
  const select = (id: string, category: string, currentValue: string) => ({
    id,
    name: id,
    category,
    type: 'select',
    currentValue,
    options: [{ value: currentValue, name: currentValue }],
  });
  return {
    result: {
      configOptions: [
        select('model', 'model', model),
        ...(effort === undefined ? [] : [select('reasoning_effort', 'thought_level', effort)]),
      ],
    },
  };
}

function grok(reply: StandInReplies[string], answerMs?: number) {
  const standIn = standInGrok({ [SET]: reply });
  const connection: AcpAgentConnection<Required<AcpAgent>> = standIn.connector()(() => ({
    sessionUpdate: () => undefined,
    requestPermission: () => ({ outcome: { outcome: 'cancelled' } }),
  }));
  cleanups.push(standIn.remove, () => connection.close());
  return {
    connection,
    service: createGrokModelSwitch(connection.agent, 'session-1', ...(answerMs === undefined ? [] : [answerMs])),
    asked: async () => (await heardBy(connection.agent)).heard,
  };
}

describe('createGrokModelSwitch', () => {
  it('offers the model and the effort, and says a switch stays with the session', () => {
    expect(grok(null).service.offer).toEqual({ model: true, controls: ['effort'], persistence: 'session' });
  });

  it('asks for the model and for the effort as the options of the session Grok names them', async () => {
    const { service, asked } = grok([standing('grok-4.6', 'high'), standing('grok-4.6', 'low')]);
    await expect(service.submit({ kind: 'model', modelId: 'grok-4.6' })).resolves.toEqual({ status: 'sent' });
    await expect(service.submit({ kind: 'control', controlId: 'effort', value: 'low' })).resolves.toEqual({
      status: 'sent',
    });
    expect(await asked()).toEqual([
      { method: SET, params: { sessionId: 'session-1', configId: 'model', value: 'grok-4.6' } },
      { method: SET, params: { sessionId: 'session-1', configId: 'reasoning_effort', value: 'low' } },
    ]);
  });

  it('lets an effort go in the middle of a turn, and never a model', () => {
    const { service } = grok(null);
    expect(service.takesWhileBusy?.(HIGH)).toBe(true);
    expect(service.takesWhileBusy?.({ kind: 'model', modelId: 'grok-4.6' })).toBe(false);
  });

  it('refuses a control Grok has none of, and asks nothing', async () => {
    const { service, asked } = grok(standing('grok-4.7', 'high'));
    await expect(service.submit({ kind: 'control', controlId: 'thinking', value: 'high' })).resolves.toEqual({
      status: 'rejected',
      reason: 'Grok has no such control',
      retryable: false,
    });
    expect(await asked()).toEqual([]);
  });

  // The guide (15-agent-mode.md, 1.0.116): an effort is dropped with a warning when the model takes none. The answer
  // is no error, so its own list has to show the level.
  it('holds an effort to the options Grok answers with', async () => {
    const { service } = grok([standing('grok-code'), standing('grok-4.7', 'medium')]);
    await expect(service.submit(HIGH)).resolves.toEqual({
      status: 'rejected',
      reason: 'the model Grok runs takes no effort level',
    });
    await expect(service.submit(HIGH)).resolves.toEqual({
      status: 'rejected',
      reason: 'Grok still runs effort medium',
    });
  });

  it('says a refusal in Grok’s own words, wherever its error keeps them', async () => {
    const sentence = "Cannot switch to model 'grok-code': it requires agent 'other'. Start a new session to use it.";
    const { service } = grok([
      { error: { code: -32602, message: 'Invalid params', data: 'unknown model id' } },
      { error: { code: -32600, message: sentence, data: { modelId: 'grok-code' } } },
    ]);
    const model = { kind: 'model', modelId: 'grok-code' } as const;
    await expect(service.submit(model)).resolves.toEqual({
      status: 'rejected',
      reason: 'Grok refused the change: unknown model id',
    });
    await expect(service.submit(model)).resolves.toEqual({
      status: 'rejected',
      reason: `Grok refused the change: ${sentence}`,
    });
  });

  it('says a Grok without the request takes no later one either', async () => {
    const { service } = grok({ error: { code: -32601, message: 'Method not found' } });
    await expect(service.submit(HIGH)).resolves.toEqual({
      status: 'rejected',
      reason: 'this Grok does not take a change of its options',
      retryable: false,
    });
  });

  it('asks one change at a time, and says a change with no answer may still be made', async () => {
    const { service, asked } = grok(null, 300);
    const silent = service.submit(HIGH);
    await expect(service.submit({ kind: 'model', modelId: 'grok-4.6' })).resolves.toEqual({
      status: 'rejected',
      reason: 'another model switch is active',
    });
    await expect(silent).resolves.toEqual({
      status: 'rejected',
      reason: 'Grok did not answer, and may still make the change',
    });
    expect(await asked()).toHaveLength(1);
  });

  it('says the same of a rail that closes with the change on its way', async () => {
    const { service, connection } = grok(null);
    const waiting = service.submit(HIGH);
    await connection.close();
    await expect(waiting).resolves.toEqual({
      status: 'rejected',
      reason: 'Grok did not answer, and may still make the change',
    });
  });
});
