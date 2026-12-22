import {
  defineModelService,
  PUPPETEER_VERSION,
  type AgentModelChoice,
  type AgentModelService,
} from '@vibefield/puppeteer-core';
import {
  createNativeRpc,
  nativeArray,
  nativeRecord,
  nativeString,
  nativeVersion,
  nativeProbeOptions,
  nativeModelEnvironment,
  type NativeModelProbeOptions,
} from '@vibefield/puppeteer-native-observation';
import { resolveGrokExecutable } from '../detection.js';
import { GROK_AGENT_ARGS, GROK_MODELS_ACP_METHOD } from '../transport/agent-client.js';
import { createGrokProfileService, GROK_PROFILE_ROOT_VARIABLE } from './profiles.js';

/** What a level can mean to Grok, lowest first (public source 1.0.45, `ReasoningEffort`). */
const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/** Where a level stands. Grok lists a model's levels highest first, and a catalog's reader draws them as listed. */
function rank(level: Record<string, unknown> | undefined): number {
  const known = EFFORTS.indexOf(String(level?.value));
  return known < 0 ? EFFORTS.length : known;
}

/** The `availableModels` of Grok's model state. A model that only says it takes an effort gets no levels made up. */
export function decodeGrokModels(value: unknown): AgentModelChoice[] {
  return nativeArray(value).map((item) => {
    const model = nativeRecord(item);
    const meta = nativeRecord(model?._meta);
    const levels = meta?.reasoningEfforts === undefined ? [] : nativeArray(meta.reasoningEfforts).map(nativeRecord);
    levels.sort((a, b) => rank(a) - rank(b));
    // The level a new session starts at (the person's own default, over the model's), else the one Grok marks.
    const start =
      levels.find((level) => level?.value === meta?.reasoningEffort) ?? levels.find((level) => level?.default === true);
    const description = nativeString(model?.description);
    return {
      id: model?.modelId as string,
      label: nativeString(model?.name) ?? (model?.modelId as string),
      ...(description ? { description } : {}),
      controls: levels.length
        ? [
            {
              id: 'effort',
              label: 'Effort',
              role: 'effort',
              values: levels.map((level) => {
                const line = nativeString(level?.description);
                return {
                  id: level?.id as string,
                  label: nativeString(level?.label) ?? (level?.id as string),
                  ...(line ? { description: line } : {}),
                };
              }),
              ...(start ? { defaultValue: start.id as string } : {}),
            },
          ]
        : [],
    };
  });
}

export function createGrokModelService(options: NativeModelProbeOptions = {}): AgentModelService {
  const profiles = createGrokProfileService(options);
  return defineModelService({
    // Every managed TUI, fresh or resumed, joins its session through --resume with the launch's --model and
    // --reasoning-effort, which it applies to the session it joined.
    provider: { id: 'grok', label: 'Grok', discovery: 'prelaunch', resumeSelection: true },
    async discover(context) {
      const env = nativeModelEnvironment(
        { ...(options.env ?? process.env), ...(options.home ? { HOME: options.home } : {}) },
        context.profile ? profiles.bindingEnvironment(context.profile) : undefined,
        GROK_PROFILE_ROOT_VARIABLE,
      );
      const probe = nativeProbeOptions(resolveGrokExecutable(options.executable, env), context, env);
      const version = await nativeVersion(probe);
      const client = createNativeRpc({ ...probe, args: GROK_AGENT_ARGS });
      try {
        await client.request('initialize', {
          protocolVersion: 1,
          clientInfo: { name: 'puppeteer-models', version: PUPPETEER_VERSION },
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
        });
        // The list `grok models` prints, asked as that command asks it: with each model's levels.
        const answer = nativeRecord(await client.request(GROK_MODELS_ACP_METHOD));
        return {
          status: 'available',
          catalog: {
            provider: 'grok',
            cwd: context.cwd,
            ...(context.profile ? { profileId: context.profile.id } : {}),
            observedAt: new Date().toISOString(),
            source: { kind: 'native-protocol', freshness: 'unknown', ...(version ? { nativeVersion: version } : {}) },
            completeness: 'complete',
            customModels: true,
            models: decodeGrokModels(nativeRecord(answer?.result)?.availableModels),
          },
        };
      } finally {
        await client.close();
      }
    },
    toAgentOptions: (selection) => ({
      model: selection.modelId,
      ...(selection.controls?.effort ? { effort: selection.controls.effort } : {}),
    }),
  });
}
