import type { ObservationCapability } from '@vibefield/puppeteer-core/monitor-spi';

export const KIMI_CONTRACT = 'kimi-wire@1.5+surface@2.10.0';

/** Claims are bounded by the pinned 2.10.0 Surface and its exact release source. */
export const KIMI_MONITOR_CAPABILITIES: readonly ObservationCapability[] = [
  {
    family: 'status',
    support: 'supported',
    actorScope: 'current-actors',
    latency: 'file-flush',
    source: 'kimi-wire-journals',
    contractVersion: KIMI_CONTRACT,
    limitations: ['The native TUI survey covers a single question with one selected choice.'],
  },
  {
    family: 'usage',
    support: 'unsupported',
    actorScope: 'current-actors',
    latency: 'file-flush',
    source: 'kimi-usage-record',
    contractVersion: KIMI_CONTRACT,
    limitations: ['Wire journal usage is excluded. No independent live usage rail is integrated.'],
  },
  {
    family: 'context',
    support: 'degraded',
    actorScope: 'root',
    latency: 'response',
    source: 'kimi-usage-record',
    contractVersion: KIMI_CONTRACT,
    limitations: [
      'Input occupancy requires an explicit cache-read count, which can be absent. Capacity is unavailable.',
      // Source still declares llm.request.maxTokens, but no 2.10.0 capture persists it.
      'llm.request.maxTokens, when persisted, is a completion limit and is never treated as context capacity.',
      'Real-time context-window percentage is unavailable.',
    ],
  },
  {
    family: 'model',
    support: 'supported',
    actorScope: 'current-actors',
    latency: 'file-flush',
    source: 'kimi-profile-bind-llm-request-and-turn-ended',
    contractVersion: KIMI_CONTRACT,
    limitations: [
      'profile.bind gives the configured alias. turn.ended.replyModel identifies the reply when llm.request is absent.',
    ],
  },
  {
    family: 'effort',
    support: 'degraded',
    actorScope: 'current-actors',
    latency: 'file-flush',
    source: 'kimi-profile-bind-and-llm-request',
    contractVersion: KIMI_CONTRACT,
    limitations: ['Applied effort is available only when llm.request persists the field.'],
  },
  {
    family: 'mode',
    support: 'degraded',
    actorScope: 'session',
    latency: 'file-flush',
    source: 'kimi-permission-and-plan-mode-records',
    contractVersion: KIMI_CONTRACT,
    limitations: [
      'The print-mode census covers auto and the native TUI survey covers manual. Yolo has source evidence only.',
      'Plan-mode transitions are exact-source-backed but not pinned-runtime verified.',
      'Kimi has no verified Accept Edit mode equivalent.',
    ],
  },
  {
    family: 'delegation',
    support: 'degraded',
    actorScope: 'current-actors',
    latency: 'file-flush',
    source: 'kimi-child-wire-journals',
    contractVersion: KIMI_CONTRACT,
    limitations: [
      'Child journal presence, activity, model, effort, and usage are observable.',
      'Parent-journal subagent.spawned/started/completed are runtime verified for a foreground child.',
      'subagent.failed and subagent.cancelled stop records are exact-source-backed but not pinned-runtime verified.',
    ],
  },
  {
    family: 'compaction',
    support: 'degraded',
    actorScope: 'session',
    latency: 'file-flush',
    source: 'kimi-full-compaction-records',
    contractVersion: KIMI_CONTRACT,
    limitations: ['Compaction lifecycle is exact-source-backed but not pinned-runtime verified.'],
  },
  {
    family: 'environment',
    support: 'supported',
    actorScope: 'session',
    latency: 'file-flush',
    source: 'kimi-profile-bind',
    contractVersion: KIMI_CONTRACT,
    limitations: ['Git and worktree topology remain runtime-owned.'],
  },
] as const;
