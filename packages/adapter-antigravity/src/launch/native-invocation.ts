import { resolve } from 'node:path';
import { readInvocation } from './invocation-grammar.js';
import { z } from 'zod';
import type { AgentNativeInvocation, AgentNativeInvocationResolution } from '@vibefield/puppeteer-core';
const SAFE_ID = /^[A-Za-z0-9._-]+$/u;
const REJECTED = 'custom arguments are not compatible with the managed Antigravity launch';
const StateSchema = z
  .strictObject({
    version: z.literal(1),
    home: z.string().optional(),
    dataRoot: z.string().optional(),
    imposterRoot: z.string().optional(),
  })
  .refine((value) => value.home || value.dataRoot)
  .refine((value) => !value.imposterRoot || value.dataRoot, {
    message: 'imposter continuation state requires dataRoot',
    path: ['dataRoot'],
  });
const EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
const MODES = ['default', 'accept-edits', 'auto', 'plan'] as const;
export interface AntigravityNativeInvocationOptions {
  executable?: string | undefined;
  env?: Record<string, string> | undefined;
  antigravityHome?: string | undefined;
  dataRoot?: string | undefined;
  model?: string | undefined;
  effort?: (typeof EFFORTS)[number] | undefined;
  mode?: (typeof MODES)[number] | undefined;
  skipPermissions?: boolean | undefined;
  sandbox?: boolean | undefined;
  agent?: string | undefined;
  project?: string | undefined;
  addDirs?: string[] | undefined;
}
export function normalizeAntigravityNativeInvocation(
  invocation: AgentNativeInvocation,
): AgentNativeInvocationResolution<AntigravityNativeInvocationOptions> {
  if (invocation.providerId !== 'antigravity') return { status: 'rejected', reason: 'provider mismatch' };
  const reading = readInvocation(invocation.argv);
  if (reading.status !== 'accepted') return reading;
  const argv = reading.argv;
  let resume: string | undefined;
  const options: AntigravityNativeInvocationOptions = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    const separator = argument.indexOf('=');
    const flag = separator < 0 ? argument : argument.slice(0, separator);
    const inlineValue = separator < 0 ? undefined : argument.slice(separator + 1);
    if (flag === '--conversation') {
      const value = inlineValue ?? argv[++index];
      if (resume || !value || value === '.' || value === '..' || value.startsWith('-') || !SAFE_ID.test(value))
        return { status: 'rejected', reason: REJECTED, argument };
      resume = value;
      continue;
    }
    if (flag === '--dangerously-skip-permissions') {
      if (inlineValue !== undefined || options.skipPermissions)
        return { status: 'rejected', reason: REJECTED, argument };
      options.skipPermissions = true;
      continue;
    }
    if (flag === '--sandbox') {
      if (inlineValue !== undefined || options.sandbox) return { status: 'rejected', reason: REJECTED, argument };
      options.sandbox = true;
      continue;
    }
    if (flag === '--add-dir') {
      const value = inlineValue ?? argv[++index];
      if (!value || value.startsWith('-')) return { status: 'rejected', reason: REJECTED, argument };
      (options.addDirs ??= []).push(resolve(invocation.cwd, value));
      continue;
    }
    const field =
      flag === '--model'
        ? 'model'
        : flag === '--effort'
          ? 'effort'
          : flag === '--mode'
            ? 'mode'
            : flag === '--agent'
              ? 'agent'
              : flag === '--project'
                ? 'project'
                : undefined;
    const value = field ? (inlineValue ?? argv[++index]) : undefined;
    if (!field || !value || value.startsWith('-') || options[field] !== undefined)
      return { status: 'rejected', reason: REJECTED, argument };
    if (field === 'effort' && !EFFORTS.some((effort) => effort === value))
      return { status: 'rejected', reason: REJECTED, argument };
    if (field === 'mode' && !MODES.some((mode) => mode === value))
      return { status: 'rejected', reason: REJECTED, argument };
    (options as Record<string, unknown>)[field] = value;
  }
  const home = invocation.environment.PUPPETEER_ANTIGRAVITY_HOME;
  if (home) options.antigravityHome = resolve(invocation.cwd, home);
  if (invocation.implementation.kind === 'imposter') {
    const root = invocation.implementation.stateRoot;
    if (!root) return { status: 'rejected', reason: 'Antigravity imposter requires an isolated state root' };
    options.executable = invocation.implementation.executable;
    options.dataRoot = root;
    options.env = { AI_PERSONA: 'antigravity', PUPPETEER_ANTIGRAVITY_DATA_ROOT: root, PUPPETEER_IMPOSTER_HOME: root };
  }
  return { status: 'accepted', ...(resume ? { resume } : {}), ...(Object.keys(options).length ? { options } : {}) };
}
export function captureAntigravityContinuationState(
  options: AntigravityNativeInvocationOptions | undefined,
  cwd: string,
): string | undefined {
  const home = options?.antigravityHome ?? options?.env?.PUPPETEER_ANTIGRAVITY_HOME;
  const dataRoot = options?.dataRoot ?? options?.env?.PUPPETEER_ANTIGRAVITY_DATA_ROOT;
  const imposterRoot = options?.env?.PUPPETEER_IMPOSTER_HOME;
  if (!home && !dataRoot) return undefined;
  return JSON.stringify({
    version: 1,
    ...(home ? { home: resolve(cwd, home) } : {}),
    ...(dataRoot ? { dataRoot: resolve(cwd, dataRoot) } : {}),
    ...(imposterRoot ? { imposterRoot: resolve(cwd, imposterRoot) } : {}),
  });
}
export function restoreAntigravityContinuationState(
  state: string | undefined,
  options: { imposterExecutable?: string | undefined } = {},
): AntigravityNativeInvocationOptions | undefined {
  if (!state) return undefined;
  let decoded: unknown;
  try {
    decoded = JSON.parse(state);
  } catch (cause) {
    throw new Error('invalid Antigravity continuation state', { cause });
  }
  const parsed = StateSchema.safeParse(decoded);
  if (!parsed.success) throw new Error('invalid Antigravity continuation state', { cause: parsed.error });
  if (parsed.data.imposterRoot && !options.imposterExecutable)
    throw new Error('Antigravity continuation requires the configured imposter executable');
  return {
    ...(parsed.data.imposterRoot
      ? {
          executable: options.imposterExecutable,
          env: {
            AI_PERSONA: 'antigravity',
            PUPPETEER_ANTIGRAVITY_DATA_ROOT: parsed.data.dataRoot!,
            PUPPETEER_IMPOSTER_HOME: parsed.data.imposterRoot,
          },
        }
      : {}),
    ...(parsed.data.home ? { antigravityHome: parsed.data.home } : {}),
    ...(parsed.data.dataRoot ? { dataRoot: parsed.data.dataRoot } : {}),
  };
}
