import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AcpConnector, StdioAcpConnectorOptions } from '@vibefield/puppeteer-adapter-acp';
import { projectAgentEvents } from '@vibefield/puppeteer-testing';
import { heardBy, standInGrok, type StandInReplies } from '../test-support/stand-in-agent.js';

const mocks = vi.hoisted(() => ({
  connector: undefined as ((options: StdioAcpConnectorOptions) => unknown) | undefined,
}));
vi.mock('@vibefield/puppeteer-adapter-acp', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@vibefield/puppeteer-adapter-acp')>();
  return {
    ...actual,
    // The stand-in runs in place of the executable a control names, on the same connection: the one it makes itself,
    // by this same function, so it takes that place once.
    createStdioAcpConnector: (options: StdioAcpConnectorOptions) => {
      const connector = mocks.connector;
      mocks.connector = undefined;
      return (connector?.(options) as AcpConnector | undefined) ?? actual.createStdioAcpConnector(options);
    },
  };
});

import { openGrokControl } from './acp-control.js';
import { createPendingControlSession } from './control-session.js';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** The control a managed Grok is prepared with, its leader's client played by a stand-in. */
async function control(replies: StandInReplies) {
  const grok = standInGrok({
    initialize: { result: { protocolVersion: 1, agentCapabilities: {} } },
    'session/new': { result: { sessionId: 'grok-session' } },
    ...replies,
  });
  mocks.connector = grok.connector;
  const opened = await openGrokControl('/real/grok', '/repo', '/tmp/leader.sock', undefined, {});
  const binding = createPendingControlSession(opened.sessionId, 'rt', () => opened);
  cleanups.push(grok.remove, () => binding.dispose());
  return { opened, binding };
}

describe('openGrokControl', () => {
  it('lends the pane’s own leader to the session’s model switch, on the connection it already holds', async () => {
    const { opened, binding } = await control({
      'session/set_config_option': {
        notify: [
          {
            method: '_x.ai/session_notification',
            params: {
              sessionId: 'grok-session',
              update: { sessionUpdate: 'model_changed', model_id: 'grok-4.7', reasoning_effort: 'low' },
            },
          },
        ],
        result: {
          configOptions: [
            {
              id: 'reasoning_effort',
              name: 'Reasoning Effort',
              category: 'thought_level',
              type: 'select',
              currentValue: 'low',
              options: [{ value: 'low', name: 'Low' }],
            },
          ],
        },
      },
    });
    const projection = projectAgentEvents(binding);
    cleanups.push(() => projection.dispose());

    await expect(
      binding.services.modelSwitch?.submit({ kind: 'control', controlId: 'effort', value: 'low' }),
    ).resolves.toEqual({ status: 'sent' });

    const { argv, heard } = await heardBy(opened.agent!);
    expect(argv).toEqual(['agent', '--leader', '--leader-socket', '/tmp/leader.sock', 'stdio']);
    expect(heard.map(({ method }) => method)).toEqual(['initialize', 'session/new', 'session/set_config_option']);
    expect(heard.at(-1)?.params).toEqual({ sessionId: 'grok-session', configId: 'reasoning_effort', value: 'low' });
    // What it serves next is Grok's own word, which the leader tells every client of the session.
    expect(projection.monitorBatches.flatMap(({ updates }) => updates)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ family: 'model', value: expect.objectContaining({ providerModelId: 'grok-4.7' }) }),
        expect.objectContaining({ family: 'effort', value: expect.objectContaining({ value: 'low' }) }),
      ]),
    );
  });
});
