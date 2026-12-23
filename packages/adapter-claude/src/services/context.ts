import { join } from 'node:path';
import type {
  AgentContextEntry,
  AgentContextPart,
  AgentContextReading,
  AgentContextReceipt,
  AgentContextService,
} from '@vibefield/puppeteer-core';
import { z } from 'zod';
import type { SessionModContext } from '../launch/session-mod.js';
import type { ClaudeSkillsFolder } from './extensions.js';
import type { ClaudeSessionMod } from './session-mod.js';

/**
 * What a running Claude session's window holds, asked of Claude Code through the mod its launch loaded
 * (`launch/session-mod.ts`). It answers with the figures of its own `/context`, estimated where it runs: in the middle
 * of a turn too, with no request to a model, nothing typed and nothing in the conversation.
 *
 * The total is the model's own count, and the window is the one that Claude Code fills before it makes room, never the
 * model's whole one: the percent of its status line is made of these two. The session says which window that is, for the
 * reading as for the status line: Claude Code settles on it only with its first answer in a process.
 */

const Tokens = z.number().nonnegative();
const Listed = z.object({ name: z.string(), tokens: Tokens });

const Window = z.object({
  tokens: z.number().int().positive().optional(),
  rawMaxTokens: z.number().int().positive(),
  autoCompactThreshold: z.number().int().positive().optional(),
  categories: z.array(z.object({ id: z.string().optional(), tokens: Tokens })),
  messageBreakdown: z
    .object({
      toolCallTokens: Tokens,
      toolResultTokens: Tokens,
      assistantMessageTokens: Tokens,
      userMessageTokens: Tokens,
      attachmentsByType: z.array(Listed),
    })
    .optional(),
  memoryFiles: z.array(z.object({ path: z.string(), type: z.string(), tokens: Tokens })),
  skills: z.array(Listed.extend({ source: z.string(), pluginName: z.string().optional() })),
  servers: z
    .array(
      z.object({
        name: z.string(),
        // A word that is new here says why a server cannot be used.
        state: z.enum(['connected', 'pending', 'failed', 'needs-auth', 'disabled']).catch('failed'),
      }),
    )
    .default([]),
  // Of a body that is too large the bridge keeps the beginning, so the last of them can be without its name.
  mcpTools: z
    .array(Listed.partial())
    .transform((tools) => tools.flatMap(({ name, tokens }) => (name === undefined ? [] : [{ name, tokens }]))),
}) satisfies z.ZodType<SessionModContext>;
type Window = z.infer<typeof Window>;

/** Makes an estimate fit the model's own count. */
type Fit = (tokens: number) => number;
type Held = NonNullable<AgentContextEntry['holds']>[number];
type Scopes = Readonly<Record<string, AgentContextEntry['scope']>>;

const sum = (of: ReadonlyArray<{ tokens?: number | undefined }>): number =>
  of.reduce((total, { tokens = 0 }) => total + tokens, 0);

/** A part by its sections. One with nothing in it is no section. */
function divided(id: 'system' | 'conversation', sections: Record<string, number>) {
  const entries = Object.entries(sections)
    .filter(([, tokens]) => tokens > 0)
    .map(([name, tokens]) => ({ kind: 'section' as const, name, tokens }));
  return { id, tokens: sum(entries), entries };
}

/** What Claude Code writes before the names of a server's tools: `mcp__linear__create_issue`. */
function toolPrefix(server: string): string {
  const name = server.replace(/[^\w-]/g, '_');
  // It closes the gaps in the name of a connector of the person's claude.ai account, and in no other.
  return `mcp__${server.startsWith('claude.ai ') ? name.replace(/_+/g, '_').replace(/_$/, '') : name}__`;
}

/** The servers of the session, and any that lends tools and is not among them. */
function serverEntries({ servers, mcpTools }: Window, fit: Fit): AgentContextEntry[] {
  const found = new Map(
    servers.map(({ name, state }) => [
      toolPrefix(name),
      // `plugin:figma:figma` is what a plugin calls `figma`.
      {
        name: name.replace(/^plugin:[^:]*:/, ''),
        state: state === 'connected' ? undefined : state,
        holds: [] as Held[],
      },
    ]),
  );
  for (const { name, tokens } of mcpTools) {
    const lender = name.split('__')[1] ?? name;
    const prefix = [...found.keys()].find((one) => name.startsWith(one)) ?? `mcp__${lender}__`;
    const server = found.get(prefix) ?? { name: lender, state: undefined, holds: [] };
    found.set(prefix, server);
    server.holds.push({ name: name.replace(prefix, ''), tokens: tokens && fit(tokens) });
  }
  return [...found.values()].map(({ name, state, holds }) => ({
    kind: 'server',
    name,
    state,
    tokens: sum(holds) || undefined,
    holds: holds.length ? holds : undefined,
  }));
}

/** Whose a skill of no plugin is, by where Claude Code found it. */
const SKILL_SCOPES: Scopes = {
  'built-in': 'agent',
  userSettings: 'user',
  syncedSkills: 'user',
  projectSettings: 'project',
  policySettings: 'managed',
};

/**
 * Claude Code gives a skill's name and where it is from, and no file. The name is its folder's, but for a skill that
 * names itself otherwise and for a command's file, and nothing stands at the path given for one of those.
 */
function skillEntries({ skills }: Window, fit: Fit, folderOf: ClaudeSkillsFolder): AgentContextEntry[] {
  const sources = new Map<string, AgentContextEntry & { holds: Held[] }>();
  for (const { name: full, source, pluginName, tokens } of skills) {
    const scope = pluginName ? 'plugin' : SKILL_SCOPES[source];
    const whose = pluginName ?? scope ?? source;
    const entry = sources.get(whose) ?? { kind: 'skills', name: whose, scope, holds: [] };
    sources.set(whose, entry);
    const name = pluginName ? full.replace(`${pluginName}:`, '') : full;
    const folder = folderOf(source, pluginName);
    entry.holds.push({ name, tokens: fit(tokens), path: folder && join(folder, name, 'SKILL.md') });
  }
  return [...sources.values()].map((entry) => ({ ...entry, tokens: sum(entry.holds) }));
}

const FILE_SCOPES: Scopes = {
  User: 'user',
  Project: 'project',
  Local: 'project',
  Managed: 'managed',
  AutoMem: 'agent',
};

/** Among the attachments, and either counted in a row of their own or only kept beside the conversation, never sent. */
const NO_ATTACHMENTS: ReadonlySet<string> = new Set([
  'instructions',
  'skill_listing',
  'mcp_instructions_delta',
  'agent_listing_delta',
  'prompt_snapshot',
  'deferred_tools_record',
]);

/** The conversation, which is what the model counted beyond the other parts, by Claude Code's estimates of its kinds. */
function messageRows({ messageBreakdown: by }: Window, left: number): Record<string, number> {
  if (by === undefined) return { messages: left };
  const estimates = {
    'tool-results': by.toolResultTokens,
    'tool-calls': by.toolCallTokens,
    replies: by.assistantMessageTokens,
    'your-messages': by.userMessageTokens,
    attachments: sum(by.attachmentsByType.filter(({ name }) => !NO_ATTACHMENTS.has(name))),
  };
  // A picture is estimated by the length of its data, which can be a hundred times what the model counts for it. So where
  // the estimates pass what is left the largest give way, and a small one stands as it is.
  let overhead = left;
  const rows = Object.entries(estimates)
    .sort(([, one], [, other]) => one - other)
    .map(([name, estimate], index, { length }) => {
      const tokens = Math.min(Math.floor(estimate), Math.floor(overhead / (length - index)));
      overhead -= tokens;
      return [name, tokens];
    });
  return { ...Object.fromEntries(rows), overhead };
}

function fold(
  window: Window,
  usedTokens: number,
  windowTokens: number,
  skillsFolder: ClaudeSkillsFolder,
): AgentContextReading {
  const row = (id: string) => window.categories.find((category) => category.id === id)?.tokens ?? 0;
  const estimates = {
    system: row('system_tools') + row('system_prompt') + row('custom_agents'),
    mcp: row('mcp_tools') + row('mcp_instructions'),
    skills: row('skills'),
    instructions: row('memory_files'),
  };
  // Together they can pass the model's own count. Claude Code then shows more than that, and no messages.
  const scale = Math.min(1, usedTokens / Object.values(estimates).reduce((total, tokens) => total + tokens, 0));
  const fit: Fit = (tokens) => Math.floor(tokens * scale);
  const parts = [
    divided('system', {
      'builtin-tools': fit(row('system_tools')),
      'system-prompt': fit(row('system_prompt')),
      subagents: fit(row('custom_agents')),
    }),
    { id: 'mcp', tokens: fit(estimates.mcp), entries: serverEntries(window, fit) },
    { id: 'skills', tokens: fit(estimates.skills), entries: skillEntries(window, fit, skillsFolder) },
    {
      id: 'instructions',
      tokens: fit(estimates.instructions),
      entries: window.memoryFiles.map(({ path, type, tokens }) => ({
        kind: 'file',
        name: path,
        scope: FILE_SCOPES[type],
        tokens: fit(tokens),
      })),
    },
  ] satisfies AgentContextPart[];
  return {
    usedTokens,
    windowTokens,
    // It makes room at the same distance from the end of any window.
    compactsAtTokens: window.autoCompactThreshold && windowTokens - (window.rawMaxTokens - window.autoCompactThreshold),
    parts: [...parts, divided('conversation', messageRows(window, usedTokens - sum(parts)))],
  };
}

function unavailable(reason: string): AgentContextReceipt {
  return { status: 'unavailable', reason };
}

export function createClaudeContext(
  mod: Pick<ClaudeSessionMod, 'ask'>,
  measuredBy: () => number | undefined,
  skillsFolder: () => Promise<ClaudeSkillsFolder>,
): AgentContextService {
  return {
    async read() {
      const reply = await mod.ask({ context: true });
      if (!reply.took) return unavailable(reply.reason);
      const window = Window.safeParse(reply.context);
      if (!window.success) return unavailable('Claude Code gives no figures for the session');
      const { tokens } = window.data;
      if (tokens === undefined) return unavailable('Claude has not counted this conversation yet');
      const windowTokens = measuredBy();
      if (windowTokens === undefined) {
        return unavailable('Claude Code has not settled on a window for this conversation yet');
      }
      return { status: 'read', reading: fold(window.data, tokens, windowTokens, await skillsFolder()) };
    },
  };
}
