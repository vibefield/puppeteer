import { setTimeout as delay } from 'node:timers/promises';
import { defineModelService, type AgentModelChoice, type AgentModelService } from '@vibefield/puppeteer-core';
import {
  NativeProbeError,
  nativeArray,
  nativeRecord,
  nativeStrings,
  nativeProbeOptions,
  nativeModelEnvironment,
  readNativeJsonResponse,
  runNativeCommand,
  type NativeModelProbeOptions,
} from '@vibefield/puppeteer-native-observation';
import { startOpenCodeV2Backend } from '../launch/v2.js';
import {
  OPENCODE_V2_CANDIDATE_VERSION,
  OPENCODE_VERSION_FLAG,
  readOpenCodeVersion,
  resolveOpenCodeExecutable,
} from '../detection.js';
import { startOpenCodeBackend, type OpenCodeBackend } from '../launch/backend.js';
import { withoutOpenCodeServerPasswords } from '../launch/credentials.js';
import { loopbackFetch } from '../transport/loopback-fetch.js';
import { createOpenCodeProfileService, OPENCODE_PROFILE_ROOT_VARIABLE } from './profiles.js';

/** The global catalog contains disconnected providers; only connected choices may be launched immediately. */
export function decodeOpenCodeModels(value: unknown): AgentModelChoice[] {
  const response = nativeRecord(value);
  const connected = new Set(nativeStrings(response?.connected));
  return nativeArray(response?.all).flatMap((item) => {
    const provider = nativeRecord(item);
    if (typeof provider?.id !== 'string') throw new NativeProbeError('invalid-response');
    if (!connected.has(provider.id)) return [];
    const records = nativeRecord(provider.models);
    if (!records) throw new NativeProbeError('invalid-response');
    return Object.values(records).map((item) => {
      const row = nativeRecord(item);
      if (typeof row?.id !== 'string') throw new NativeProbeError('invalid-response');
      if (row.variants !== undefined && !nativeRecord(row.variants)) throw new NativeProbeError('invalid-response');
      const variants = Object.keys(nativeRecord(row.variants) ?? {});
      return {
        id: JSON.stringify([provider.id, row.id]),
        label: typeof row.name === 'string' && row.name ? row.name : row.id,
        group: typeof provider.name === 'string' && provider.name ? provider.name : (provider.id as string),
        controls: variants.length
          ? [
              {
                id: 'variant',
                label: 'Variant',
                role: 'variant' as const,
                values: variants.map((id) => ({ id, label: id })),
              },
            ]
          : [],
      };
    });
  });
}

/**
 * `GET /provider` on the probe's private backend. A `serve --port 0` backend usually reuses the origin a stopped
 * predecessor held, so the request goes through the loopback fetch that survives that predecessor's stale socket.
 */
export async function readOpenCodeProviders(
  backend: Pick<OpenCodeBackend, 'origin' | 'username' | 'password'>,
  directory: string,
  signal: AbortSignal | undefined,
  fetchImpl: typeof fetch = loopbackFetch,
): Promise<unknown> {
  return readCatalogResponse(backend, '/provider?directory=' + encodeURIComponent(directory), signal, fetchImpl);
}

async function readCatalogResponse(
  backend: Pick<OpenCodeBackend, 'origin' | 'username' | 'password'>,
  path: string,
  signal: AbortSignal | undefined,
  fetchImpl: typeof fetch = loopbackFetch,
) {
  const response = await fetchImpl(backend.origin + path, {
    headers: {
      Authorization: 'Basic ' + Buffer.from(backend.username + ':' + backend.password).toString('base64'),
    },
    ...(signal ? { signal } : {}),
  });
  return readNativeJsonResponse(response);
}

/** The same expression as `nativeVersion` in puppeteer-native-observation, which runs its own process. */
const NATIVE_VERSION_STAMP = /(?:^|[^\w.])v?(\d+\.\d+\.\d+(?:-[\w.-]+)?)(?!\w|\.\d)/u;

/**
 * The catalog's `nativeVersion` stamp from one `--version` output, or the 2.x refusal. 2.x is refused as
 * `unsupported`; any other output keeps the shared probe's loose stamp (`nativeVersion` in
 * puppeteer-native-observation), so a 1.x prerelease suffix or a notice line beside the version still stamps the
 * catalog as it did before the release-line check. The strict pattern only decides what a launch accepts.
 */
export function openCodeCatalogVersion(stdout: string): string | undefined {
  if (readOpenCodeVersion(stdout).status === 'unsupported-release-line') throw new NativeProbeError('unsupported');
  return NATIVE_VERSION_STAMP.exec(stdout)?.[1];
}

export function decodeOpenCodeV2Models(value: unknown): AgentModelChoice[] {
  return nativeArray(nativeRecord(value)?.data).flatMap((item) => {
    const model = nativeRecord(item);
    if (
      !model ||
      typeof model.enabled !== 'boolean' ||
      typeof model.id !== 'string' ||
      typeof model.providerID !== 'string'
    )
      throw new NativeProbeError('invalid-response');
    if (!model.enabled || (model.type !== undefined && model.type !== 'chat')) return [];
    const values = nativeArray(model.variants).map((variant) => {
      const id = nativeRecord(variant)?.id;
      if (typeof id !== 'string') throw new NativeProbeError('invalid-response');
      return { id, label: id };
    });
    return [
      {
        id: JSON.stringify([model.providerID, model.id]),
        label: typeof model.name === 'string' && model.name ? model.name : model.id,
        group: model.providerID,
        controls: values.length ? [{ id: 'variant', label: 'Variant', role: 'variant' as const, values }] : [],
      },
    ];
  });
}

// 2.5.1 documents that GET /api/model can precede initial plugin settlement. In a fresh home
// it returned an empty catalog, then built-ins, then configured models. Bound polling and honor cancellation.
async function readOpenCodeV2Models(backend: OpenCodeBackend, cwd: string, signal: AbortSignal | undefined) {
  const path = '/api/model?location[directory]=' + encodeURIComponent(cwd);
  let choices: AgentModelChoice[] = [];
  let previous = '';
  let stable = 0;
  for (let attempt = 0; attempt < 12; attempt++) {
    if (attempt) await delay(250, undefined, { signal });
    choices = decodeOpenCodeV2Models(await readCatalogResponse(backend, path, signal));
    const identity = JSON.stringify(choices);
    stable = identity === previous ? stable + 1 : 0;
    if (choices.length && stable >= 2) break;
    previous = identity;
  }
  return choices;
}

export function createOpenCodeModelService(
  options: NativeModelProbeOptions & { experimentalV2DataHome?: string } = {},
): AgentModelService {
  const profiles = createOpenCodeProfileService(options);
  return defineModelService({
    // The private server sets a session's model only when it creates one (POST /session); session.update carries
    // title, metadata, permission and time (openapi 1.18.16 and 1.19.5), and the managed TUI's `attach` takes no --model
    // (1.18.34, draft/artifacts/resume-selection-2026-10-12), so a resumed session keeps its own model.
    provider: { id: 'opencode', label: 'OpenCode', discovery: 'prelaunch', resumeSelection: false },
    async discover(context) {
      const env = nativeModelEnvironment(
        { ...(options.env ?? process.env), ...(options.home ? { HOME: options.home } : {}) },
        context.profile ? profiles.bindingEnvironment(context.profile) : undefined,
        OPENCODE_PROFILE_ROOT_VARIABLE,
      );
      if (context.profile) delete env.OPENCODE_AUTH_CONTENT;
      const probe = nativeProbeOptions(resolveOpenCodeExecutable(options.executable), context, env);
      const v2 = options.experimentalV2DataHome;
      if (v2 !== undefined && context.profile) throw new NativeProbeError('unsupported');
      // Each path checks its release before launching a server. The 2.x launcher owns its exact check.
      let version: string | undefined = OPENCODE_V2_CANDIDATE_VERSION;
      if (v2 === undefined) {
        const { stdout } = await runNativeCommand({
          ...probe,
          env: withoutOpenCodeServerPasswords(probe.env),
          args: [OPENCODE_VERSION_FLAG],
          maxOutputBytes: 64 * 1024,
        });
        version = openCodeCatalogVersion(stdout);
      }
      const backendOptions = {
        checkReleaseLine: false,
        executable: probe.executable,
        cwd: context.cwd,
        signal: probe.signal,
        startupTimeoutMs: probe.timeoutMs,
        inheritEnvironment: false,
        env: Object.fromEntries(Object.entries(env).filter((pair): pair is [string, string] => pair[1] !== undefined)),
      };
      const backend =
        v2 !== undefined
          ? await startOpenCodeV2Backend(backendOptions, v2)
          : await startOpenCodeBackend(backendOptions);
      try {
        const models =
          v2 !== undefined
            ? await readOpenCodeV2Models(backend, context.cwd, probe.signal)
            : decodeOpenCodeModels(await readOpenCodeProviders(backend, context.cwd, probe.signal));
        return {
          status: 'available',
          catalog: {
            provider: 'opencode',
            cwd: context.cwd,
            ...(context.profile ? { profileId: context.profile.id } : {}),
            observedAt: new Date().toISOString(),
            source: { kind: 'native-protocol', freshness: 'unknown', ...(version ? { nativeVersion: version } : {}) },
            completeness: 'partial',
            customModels: false,
            models,
          },
        };
      } finally {
        await backend.dispose();
      }
    },
    toAgentOptions(selection) {
      const [providerID, modelID] = JSON.parse(selection.modelId) as [string, string];
      return {
        ...(options.experimentalV2DataHome !== undefined
          ? { experimentalV2DataHome: options.experimentalV2DataHome }
          : {}),
        model: { providerID, modelID, ...(selection.controls?.variant ? { variant: selection.controls.variant } : {}) },
      };
    },
  });
}
