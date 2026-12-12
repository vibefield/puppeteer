import type { ObservationCapability } from '@vibefield/puppeteer-core/monitor-spi';

export const ACP_CONTRACT = 'acp@2.15.0';

/**
 * Generic ACP claims stop at the standard protocol boundary. Agent-specific
 * extension methods belong in the composing adapter (for example Grok), not
 * here.
 */
export const ACP_MONITOR_CAPABILITIES: readonly ObservationCapability[] = [
  {
    family: 'status',
    support: 'supported',
    actorScope: 'root',
    latency: 'response',
    source: 'acp-turn-tool-permission-and-elicitation',
    contractVersion: ACP_CONTRACT,
    limitations: [
      'ACP exposes root-session activity and structured permissions.',
      'Structured form and URL elicitations require client capability negotiation.',
      'A transport close degrades observation; it never proves that the host process exited.',
    ],
  },
  {
    family: 'usage',
    support: 'unsupported',
    actorScope: 'root',
    latency: 'response',
    source: 'none',
    contractVersion: ACP_CONTRACT,
    limitations: [
      'usage_update.used is current context occupancy, not cumulative or per-response token consumption.',
      'ACP usage_update exposes optional session cost, without a token-burn ledger.',
    ],
  },
  {
    family: 'context',
    support: 'supported',
    actorScope: 'root',
    latency: 'response',
    source: 'acp-usage-update',
    contractVersion: ACP_CONTRACT,
    limitations: ['Context is available when the agent emits the optional usage_update notification.'],
  },
  {
    family: 'model',
    support: 'supported',
    actorScope: 'root',
    latency: 'response',
    source: 'acp-model-config-option',
    contractVersion: ACP_CONTRACT,
    limitations: [
      'The model is available when the agent supplies a config option with the standard model category.',
      'ACP reports current session configuration, not a separate per-request routing boundary.',
    ],
  },
  {
    family: 'effort',
    support: 'supported',
    actorScope: 'root',
    latency: 'response',
    source: 'acp-thought-level-config-option',
    contractVersion: ACP_CONTRACT,
    limitations: [
      'Effort is the current thought_level config value when supplied by the agent.',
      'ACP does not expose a separate per-request applied-effort boundary.',
    ],
  },
  {
    family: 'mode',
    support: 'supported',
    actorScope: 'session',
    latency: 'response',
    source: 'acp-session-mode',
    contractVersion: ACP_CONTRACT,
    limitations: [
      'Provider session mode IDs remain open strings and are not conflated with Puppeteer execution mode.',
      'Permission posture is visible through concrete permission requests, not a standardized ACP permission mode.',
    ],
  },
  {
    family: 'delegation',
    support: 'unsupported',
    actorScope: 'root',
    latency: 'historical',
    source: 'none',
    contractVersion: ACP_CONTRACT,
    limitations: ['The generic adapter does not negotiate the optional subagents capability by default.'],
  },
  {
    family: 'compaction',
    support: 'unsupported',
    actorScope: 'session',
    latency: 'historical',
    source: 'none',
    contractVersion: ACP_CONTRACT,
    limitations: ['The generic adapter does not negotiate session.compaction by default.'],
  },
  {
    family: 'environment',
    support: 'supported',
    actorScope: 'session',
    latency: 'response',
    source: 'acp-session-setup',
    contractVersion: ACP_CONTRACT,
    limitations: ['ACP session setup proves cwd; Git and worktree topology remain runtime-owned.'],
  },
] as const;
