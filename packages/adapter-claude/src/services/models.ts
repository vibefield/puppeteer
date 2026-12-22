import {
  defineModelService,
  type AgentModelChoice,
  type AgentModelControl,
  type AgentModelService,
} from '@vibefield/puppeteer-core';
import {
  createNativeRpc,
  nativeArray,
  nativeRecord,
  nativeStrings,
  nativeVersion,
  nativeProbeOptions,
  nativeModelEnvironment,
  type NativeModelProbeOptions,
} from '@vibefield/puppeteer-native-observation';
import { resolveClaudeExecutable } from '../detection.js';
import { supportsClaudeSessionMod } from '../launch/session-mod-staging.js';
import { createClaudeProfileService, CLAUDE_PROFILE_ROOT_VARIABLE } from './profiles.js';

/**
 * Claude Code's Ultracode: dynamic workflows on every task. It is no level but a mode beside it, and Claude Code's list
 * does not name it: every model that has the level `xhigh` has it, and no other (2.1.354).
 */
const ULTRACODE: AgentModelControl = {
  id: 'ultracode',
  label: 'Ultracode',
  role: 'mode',
  values: [
    { id: 'on', label: 'On' },
    { id: 'off', label: 'Off' },
  ],
};

/** Native initialization model choices, including aliases and their model-specific effort domains. */
export function decodeClaudeModels(value: unknown, version?: string): AgentModelChoice[] {
  // The versions whose running sessions can be asked for it. An older one may start without it and say nothing.
  const hasUltracode = supportsClaudeSessionMod(version);
  return nativeArray(value).map((item) => {
    const row = nativeRecord(item);
    const efforts =
      row?.supportsEffort === false || row?.supportedEffortLevels === undefined
        ? []
        : nativeStrings(row.supportedEffortLevels);
    return {
      id: row?.value as string,
      label: row?.displayName as string,
      ...(typeof row?.resolvedModel === 'string' && row.resolvedModel ? { resolvedModelId: row.resolvedModel } : {}),
      ...(typeof row?.description === 'string' && row.description ? { description: row.description } : {}),
      controls: [
        ...(efforts.length
          ? [
              {
                id: 'effort',
                label: 'Effort',
                role: 'effort' as const,
                values: efforts.map((id) => ({ id, label: id })),
              },
            ]
          : []),
        ...(hasUltracode && efforts.includes('xhigh') ? [ULTRACODE] : []),
      ],
    };
  });
}

export function createClaudeModelService(options: NativeModelProbeOptions = {}): AgentModelService {
  const profiles = createClaudeProfileService(options);
  return defineModelService({
    // A resume is `--resume <id>` with the launch's --model and --effort ("for the current session", 2.1.283 help).
    provider: { id: 'claude', label: 'Claude', discovery: 'prelaunch', resumeSelection: true },
    async discover(context) {
      const env = nativeModelEnvironment(
        { ...(options.env ?? process.env), ...(options.home ? { HOME: options.home } : {}) },
        context.profile ? profiles.bindingEnvironment(context.profile) : undefined,
        CLAUDE_PROFILE_ROOT_VARIABLE,
      );
      delete env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
      env.DISABLE_AUTOUPDATER = '1';
      env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
      const probe = nativeProbeOptions(resolveClaudeExecutable(options.executable, env), context, env);
      const version = await nativeVersion(probe);
      const client = createNativeRpc(
        {
          ...probe,
          args: [
            '--print',
            '--input-format',
            'stream-json',
            '--output-format',
            'stream-json',
            '--verbose',
            '--no-session-persistence',
            '--strict-mcp-config',
            '--settings',
            '{"disableAllHooks":true}',
            '--tools',
            '',
          ],
        },
        {
          request: (id, method, params) => ({
            type: 'control_request',
            request_id: id,
            request: { subtype: method, ...nativeRecord(params) },
          }),
          response: (message) => {
            const response = nativeRecord(message.response);
            return {
              id: response?.request_id,
              result: response?.response,
              ...(response?.subtype === 'error' ? { error: response.error } : {}),
            };
          },
        },
      );
      try {
        const initialized = nativeRecord(await client.request('initialize', { hooks: {} }));
        return {
          status: 'available',
          catalog: {
            provider: 'claude',
            cwd: context.cwd,
            ...(context.profile ? { profileId: context.profile.id } : {}),
            observedAt: new Date().toISOString(),
            source: { kind: 'native-protocol', freshness: 'unknown', ...(version ? { nativeVersion: version } : {}) },
            completeness: 'complete',
            customModels: true,
            models: decodeClaudeModels(initialized?.models, version),
          },
        };
      } finally {
        await client.close();
      }
    },
    toAgentOptions: ({ modelId, controls = {} }) => ({
      model: modelId,
      ...(controls.effort ? { effort: controls.effort } : {}),
      ...(controls.ultracode ? { ultracode: controls.ultracode === 'on' } : {}),
    }),
  });
}
