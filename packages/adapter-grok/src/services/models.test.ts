import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { readAcpCapture } from '../test-support/acp-capture-replay.js';
import { STAND_IN_VERSION, standInGrok, type StandInReply } from '../test-support/stand-in-agent.js';
import { createGrokModelService } from './models.js';

/** One model as `x.ai/models/list` gives it (source 1.0.45, `to_acp_model_info`): its levels highest first. */
const GROK = {
  modelId: 'grok-4.7',
  name: 'Grok 4.7',
  description: null,
  _meta: {
    totalContextTokens: 256_000,
    agentType: 'grok-build-plan',
    supportsReasoningEffort: true,
    reasoningEffort: 'xhigh',
    reasoningEfforts: [
      { id: 'xhigh', value: 'xhigh', label: 'Extra High', description: 'For the hardest tasks.', default: false },
      { id: 'high', value: 'high', label: 'High', description: 'Thorough. Recommended.', default: true },
      { id: 'medium', value: 'medium', label: 'Medium', description: null, default: false },
      { id: 'low', value: 'low', label: 'Low', description: null, default: false },
    ],
  },
};

/** The model the pinned 1.0.106 capture lists in the same shape, at `initialize`. It takes no effort. */
const [CAPTURED] = readAcpCapture(
  join(
    dirname(fileURLToPath(import.meta.url)),
    '../../../surface/vendors/grok/captures/grok@1.0.106/viewer-session/acp-controller.jsonl',
  ),
).flatMap(({ message }) => {
  const result = message.result as { _meta?: { modelState?: { availableModels: { modelId: string }[] } } } | undefined;
  return result?._meta?.modelState?.availableModels ?? [];
});

const removals: (() => void)[] = [];
afterEach(() => removals.splice(0).forEach((remove) => remove()));

async function discover(list: StandInReply | undefined) {
  const grok = standInGrok({
    initialize: { result: { protocolVersion: 1, agentCapabilities: {} } },
    ...(list ? { '_x.ai/models/list': list } : {}),
  });
  removals.push(grok.remove);
  return createGrokModelService({ executable: grok.script }).discover({ cwd: process.cwd() });
}

async function models(...availableModels: unknown[]) {
  const found = await discover({ result: { result: { currentModelId: 'grok-4.7', availableModels } } });
  if (found.status !== 'available') throw new Error(`no catalog: ${JSON.stringify(found)}`);
  return found.catalog;
}

describe('createGrokModelService', () => {
  it('lists each model with the levels Grok gives it, lowest first', async () => {
    const catalog = await models(GROK);
    expect(catalog).toMatchObject({
      provider: 'grok',
      source: { kind: 'native-protocol', nativeVersion: STAND_IN_VERSION },
      completeness: 'complete',
    });
    expect(catalog.models).toEqual([
      {
        id: 'grok-4.7',
        label: 'Grok 4.7',
        controls: [
          {
            id: 'effort',
            label: 'Effort',
            role: 'effort',
            values: [
              { id: 'low', label: 'Low' },
              { id: 'medium', label: 'Medium' },
              { id: 'high', label: 'High', description: 'Thorough. Recommended.' },
              { id: 'xhigh', label: 'Extra High', description: 'For the hardest tasks.' },
            ],
            // what a new session starts at here: the person's own choice over the model's
            defaultValue: 'xhigh',
          },
        ],
      },
    ]);
  });

  it('names a level by its own id, orders it by what it means, and falls back on the model’s own default', async () => {
    const { models: listed } = await models({
      ...GROK,
      _meta: {
        ...GROK._meta,
        reasoningEffort: undefined,
        reasoningEfforts: [
          { id: 'deep', value: 'max', label: 'Deep', description: null, default: true },
          { id: 'quick', value: 'minimal', label: 'Quick', description: null, default: false },
        ],
      },
    });
    expect(listed[0]?.controls).toEqual([
      expect.objectContaining({
        values: [
          { id: 'quick', label: 'Quick' },
          { id: 'deep', label: 'Deep' },
        ],
        defaultValue: 'deep',
      }),
    ]);
  });

  it('gives a model no levels where Grok lists none', async () => {
    const { models: listed } = await models(CAPTURED, {
      modelId: 'grok-hint',
      name: '',
      _meta: { supportsReasoningEffort: true },
    });
    expect(listed).toEqual([
      { id: CAPTURED?.modelId, label: 'Puppeteer Loopback', controls: [] },
      { id: 'grok-hint', label: 'grok-hint', controls: [] },
    ]);
  });

  it('is an error, never an empty list, when Grok gives no list', async () => {
    await expect(discover({ result: { result: null, error: 'settings fetch failed' } })).resolves.toMatchObject({
      status: 'error',
      code: 'invalid-response',
    });
    await expect(discover(undefined)).resolves.toMatchObject({ status: 'unsupported' });
  });

  it('hands a chosen level on to the launch, beside its model', async () => {
    const catalog = await models(GROK);
    const { toAgentOptions } = createGrokModelService();
    expect(toAgentOptions({ modelId: 'grok-4.7', controls: { effort: 'low' } }, catalog)).toEqual({
      model: 'grok-4.7',
      effort: 'low',
    });
    expect(toAgentOptions({ modelId: 'grok-4.7' }, catalog)).toEqual({ model: 'grok-4.7' });
  });
});
