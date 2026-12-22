import type { AcpAgent } from '@vibefield/puppeteer-adapter-acp';
import type {
  AgentContextPart,
  AgentContextPartId,
  AgentContextReading,
  AgentContextReceipt,
  AgentContextService,
} from '@vibefield/puppeteer-core';
import { z } from 'zod';
import type { GrokSessionObserver } from '../normalization/types.js';
import { askGrok } from '../transport/control-request.js';
import { readGrokContextNames, type GrokContextNames } from './context-names.js';

/**
 * What a running Grok session's window holds, over the ACP connection its control already holds. `session/info` is what
 * Grok's own `/context` screen asks: the session answers from what it keeps, in the middle of a turn too, with no
 * request to a model and nothing in the chat. Its user guide does not name it; what is said of it here is from the
 * public source (1.0.45, `session/acp_types.rs`, `session/acp_session_impl/session_setup.rs`).
 *
 * The total is the model's last count and what was added since, the same one Grok stamps on the session's log. The
 * other figures are its estimates, a text's length over four.
 */
const SESSION_INFO_ACP_METHOD = '_x.ai/session/info';
const ANSWER_MS = 10_000;

/**
 * How far Grok's total may be from the last one in the session's log. The log trails it while a turn runs: over 589
 * logs of one machine, by more than this for a twentieth of that time. An answer further off is for another copy of
 * the session, or ahead of a log that will catch up, and is not drawn either way.
 */
const MOST_TOKENS_APART = 10_000;

const Tokens = z.number().int().nonnegative();

/** Grok leaves its list out while it has nothing to put there, and says zero for a session that did not answer it. */
const SessionInfo = z.object({
  result: z.object({
    context: z.object({
      used: Tokens.positive(),
      total: Tokens.positive(),
      systemPromptTokens: Tokens,
      toolDefinitionsTokens: Tokens,
      messageTokens: Tokens,
      autoCompactThresholdPercent: Tokens.optional(),
      usageCategories: z
        .array(z.object({ label: z.string(), tokens: Tokens, detail: z.string().optional() }))
        .default([]),
    }),
  }),
});
type GrokWindow = z.infer<typeof SessionInfo>['result']['context'];

function unavailable(reason: string, retryable?: false): AgentContextReceipt {
  return { status: 'unavailable', reason, ...(retryable === undefined ? {} : { retryable }) };
}

/** A part by its sections. One with nothing in it is no section. */
function divided(id: AgentContextPartId, sections: Record<string, number>): AgentContextPart {
  const entries = Object.entries(sections)
    .filter(([, tokens]) => tokens > 0)
    .map(([name, tokens]) => ({ kind: 'section' as const, name, tokens }));
  return { id, tokens: entries.reduce((sum, { tokens }) => sum + tokens, 0), entries };
}

/**
 * Grok's division as the five parts. Its list stands inside `messageTokens`, and the definitions of its tools in none
 * of its figures but the total, so both come out before the conversation takes what is left. Its messages have the
 * reasoning it keeps in them. What the model counted beyond them is what its own screen calls "Reasoning/overhead".
 */
function fold(window: GrokWindow, names: GrokContextNames): AgentContextReading {
  const { used, total, toolDefinitionsTokens, systemPromptTokens, autoCompactThresholdPercent: percent } = window;
  const listed = (label: string) => window.usageCategories.find((row) => row.label === label);
  const rows = {
    workflows: listed('Workflows'),
    mcp: listed('MCP servers'),
    skills: listed('Skills'),
    instructions: listed('AGENTS.md'),
  };
  const listedTokens = Object.values(rows).reduce((sum, row) => sum + (row?.tokens ?? 0), 0);
  // Estimates that pass the model's own count together are all made to fit it.
  const scale = Math.min(1, used / (toolDefinitionsTokens + systemPromptTokens + listedTokens));
  const fit = (tokens: number) => Math.floor(tokens * scale);
  const named = (id: keyof GrokContextNames): AgentContextPart => {
    const row = rows[id];
    // What Grok does not list is not in the window. A server is named all the same: it says why it lends nothing.
    const entries = row || id === 'mcp' ? names[id] : [];
    const count = entries.length ? null : /^\d+/.exec(row?.detail ?? '');
    return {
      id,
      ...(row ? { tokens: fit(row.tokens) } : {}),
      ...(count ? { count: Number(count[0]) } : {}),
      entries,
    };
  };
  const parts = [
    divided('system', {
      'builtin-tools': fit(toolDefinitionsTokens),
      'system-prompt': fit(systemPromptTokens),
      workflows: fit(rows.workflows?.tokens ?? 0),
    }),
    named('mcp'),
    named('skills'),
    named('instructions'),
  ];
  const left = parts.reduce((rest, { tokens }) => rest - (tokens ?? 0), used);
  const messages = Math.min(left, Math.max(0, window.messageTokens - listedTokens));
  return {
    usedTokens: used,
    windowTokens: total,
    ...(percent ? { compactsAtTokens: Math.ceil((total * percent) / 100) } : {}),
    parts: [...parts, divided('conversation', { messages, overhead: left - messages })],
  };
}

export function createGrokContext(
  agent: Pick<Required<AcpAgent>, 'extMethod'>,
  sessionId: string,
  log: Pick<GrokSessionObserver, 'poll' | 'loggedTokens' | 'directory'>,
  answerMs = ANSWER_MS,
): AgentContextService {
  return {
    async read() {
      const answer = await askGrok(() => agent.extMethod(SESSION_INFO_ACP_METHOD, { sessionId }), answerMs);
      if (answer.outcome === 'unanswered') return unavailable('Grok did not answer');
      if (answer.outcome === 'refused') {
        return answer.unsupported
          ? unavailable('this Grok does not say what its window holds', false)
          : unavailable(`Grok refused the request: ${answer.reason}`);
      }
      const info = SessionInfo.safeParse(answer.result);
      if (!info.success) return unavailable('Grok gives no figures for the session');
      const window = info.data.result.context;
      await log.poll();
      const logged = log.loggedTokens();
      if (logged === undefined) return unavailable("the session's log shows no total yet");
      if (Math.abs(window.used - logged) > MOST_TOKENS_APART) {
        return unavailable("Grok's figures are not those of the session's own log");
      }
      return { status: 'read', reading: fold(window, await readGrokContextNames(agent, sessionId, log.directory())) };
    },
  };
}
