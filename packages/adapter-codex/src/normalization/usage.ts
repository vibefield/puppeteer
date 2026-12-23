import type { UsagePricing } from '@vibefield/puppeteer-core';

export interface CodexUsageCounter {
  total: number;
  input?: number | undefined;
  cached?: number | undefined;
  written?: number | undefined;
  output?: number | undefined;
  reasoning?: number | undefined;
}

export function codexUsageCounter(value: Record<string, unknown> | undefined): CodexUsageCounter | undefined {
  const count = (key: string): number | undefined => {
    const candidate = value?.[key];
    return typeof candidate === 'number' && Number.isSafeInteger(candidate) && candidate >= 0 ? candidate : undefined;
  };
  const total = count('totalTokens');
  // Older app-servers omit cache writes. The 0.177.3 TokenUsageBreakdown schema defaults them to zero.
  const written = value?.cacheWriteInputTokens === undefined ? 0 : count('cacheWriteInputTokens');
  if (total === undefined || written === undefined) return undefined;
  return {
    total,
    input: count('inputTokens'),
    cached: count('cachedInputTokens'),
    written,
    output: count('outputTokens'),
    reasoning: count('reasoningOutputTokens'),
  };
}

/**
 * Cache reads and writes are disjoint subsets of input, as in Codex's Counts::reported (findings C10).
 * `sameModel` is whether one model did all of the work since `previous`, or `last-request` when it is known for the last
 * request alone: a counter that grew by more than that has a mix in it.
 */
export function codexUsagePricing(
  current: CodexUsageCounter,
  previous: CodexUsageCounter | undefined,
  model: Pick<UsagePricing, 'providerId' | 'modelId' | 'serviceTier'>,
  sameModel: boolean | 'last-request',
  last: CodexUsageCounter | undefined,
): UsagePricing {
  if (!previous) return { ...model, gap: 'baseline' };
  if (current.total < previous.total) return { ...model, gap: 'counter-reset' };
  if (!sameModel) return { ...model, gap: 'model-change' };
  const delta = (field: 'input' | 'cached' | 'output') => {
    const a = current[field];
    const b = previous[field];
    return a !== undefined && b !== undefined && a >= b ? a - b : undefined;
  };
  const input = delta('input');
  const cached = delta('cached');
  const written = (current.written ?? 0) - (previous.written ?? 0);
  const output = delta('output');
  if (
    input === undefined ||
    cached === undefined ||
    output === undefined ||
    written < 0 ||
    cached + written > input ||
    input + output !== current.total - previous.total
  )
    return { ...model, gap: 'incomplete-buckets' };
  // Only a delta equal to the last request proves the prompt size for context tiers.
  const singleRequest =
    last?.input === input && last.cached === cached && (last.written ?? 0) === written && last.output === output;
  if (sameModel === 'last-request' && !singleRequest) return { ...model, gap: 'model-change' };
  return {
    ...model,
    inputTokens: input - cached - written,
    cacheReadTokens: cached,
    cacheCreationTokens: written,
    outputTokens: output,
    ...(singleRequest ? { contextTokens: input } : {}),
  };
}
