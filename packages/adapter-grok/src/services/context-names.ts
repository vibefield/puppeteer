import type { AcpAgent } from '@vibefield/puppeteer-adapter-acp';
import type { AgentContextEntry } from '@vibefield/puppeteer-core';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { askGrok } from '../transport/control-request.js';

/**
 * The names behind three parts of a window. `session/info` gives one figure for all of a session's MCP servers, one for
 * its skills and one for its files, and names none of them. Grok names them elsewhere: in the requests behind its own
 * `/mcps` and `/skills` screens (public source 1.0.45, `extensions/mcp.rs`, `extensions/skills.rs`), and in the
 * session's `prompt_context.json`. What cannot be read has no names, and its part keeps the number Grok gave.
 *
 * A server's row holds its command line and its environment, and a file's holds its text. Only the fields named in
 * these schemas are read out of them.
 */
const MCP_LIST_ACP_METHOD = '_x.ai/mcp/list';
/**
 * Grok reads the skills from disk again for this, and has every open session of its leader look too, as its own screen
 * does. A session is told of a skill that is new there, and of nothing else.
 */
const SKILLS_LIST_ACP_METHOD = '_x.ai/skills/list';
/** Short, because the list of servers may wait on the network for the ones xAI hosts. */
const ANSWER_MS = 3_000;

export type GrokContextNames = Record<'mcp' | 'skills' | 'instructions', readonly AgentContextEntry[]>;

const Servers = z.object({
  result: z.object({
    /** The session is through with starting its servers. One it has no status for then failed. */
    sessionMcpResolved: z.boolean().optional(),
    servers: z.array(
      z.object({
        name: z.string(),
        /** The name of one xAI hosts, whose own is an id. */
        displayName: z.string().optional(),
        session: z.object({
          enabled: z.boolean(),
          status: z.string().optional(),
          authRequired: z.boolean().optional(),
          setupRequired: z.boolean().optional(),
          tools: z
            .array(
              z.object({
                name: z.string(),
                displayName: z.string().optional(),
                description: z.string().optional(),
                enabled: z.boolean().default(true),
              }),
            )
            .default([]),
        }),
      }),
    ),
  }),
});

const Skills = z.object({
  result: z.object({
    skills: z.array(
      z.object({
        name: z.string(),
        description: z.string(),
        short_description: z.string().optional(),
        when_to_use: z.string().optional(),
        scope: z.string(),
        plugin_name: z.string().optional(),
        paths: z.array(z.string()).optional(),
        enabled: z.boolean().default(true),
        disable_model_invocation: z.boolean().default(false),
        has_user_specified_description: z.boolean().default(false),
      }),
    ),
  }),
});

const Summary = z.object({ info: z.object({ cwd: z.string() }) });
const PromptContext = z.object({
  agents_md_files: z.array(z.object({ file_path: z.string(), source: z.string() })),
});

/** Whose a skill is, by where Grok found it. */
const SKILL_SCOPES: Record<string, AgentContextEntry['scope']> = {
  local: 'project',
  repo: 'project',
  user: 'user',
  server: 'managed',
  bundled: 'agent',
  plugin: 'plugin',
};

function serverEntries({ result }: z.infer<typeof Servers>): AgentContextEntry[] {
  return result.servers.map(({ name, displayName, session }) => {
    const status = session.status ?? (result.sessionMcpResolved ? 'unavailable' : 'initializing');
    const state = !session.enabled
      ? 'disabled'
      : session.authRequired || session.setupRequired
        ? 'needs-auth'
        : status === 'initializing'
          ? 'pending'
          : status === 'ready'
            ? undefined
            : 'failed';
    const tools = state ? [] : session.tools.filter(({ enabled }) => enabled);
    return {
      kind: 'server',
      name: displayName ?? name,
      ...(state ? { state } : {}),
      ...(tools.length
        ? {
            holds: tools.map((tool) => ({
              name: tool.displayName ?? tool.name,
              ...(tool.description ? { about: tool.description } : {}),
            })),
          }
        : {}),
    };
  });
}

function skillEntries({ result }: z.infer<typeof Skills>): AgentContextEntry[] {
  const sources = new Map<string, AgentContextEntry & { holds: { name: string; about: string }[] }>();
  for (const skill of result.skills) {
    // Grok's own rule for what the model is told of. One with `paths` waits until the agent touches such a file.
    const described = !skill.plugin_name || skill.has_user_specified_description || skill.when_to_use;
    if (!skill.enabled || skill.disable_model_invocation || !described || skill.paths?.length) continue;
    const scope = SKILL_SCOPES[skill.scope];
    const name = skill.plugin_name ?? scope ?? skill.scope;
    const source = sources.get(name) ?? { kind: 'skills', name, ...(scope ? { scope } : {}), holds: [] };
    source.holds.push({ name: skill.name, about: skill.short_description ?? skill.description });
    sources.set(name, source);
  }
  return [...sources.values()];
}

function fileEntries({ agents_md_files: files }: z.infer<typeof PromptContext>): AgentContextEntry[] {
  return files.map(({ file_path: name, source }) => ({
    kind: 'file',
    name,
    scope: source === 'project' ? 'project' : 'user',
  }));
}

/** `directory` is where Grok keeps the session's files. */
export async function readGrokContextNames(
  agent: Pick<Required<AcpAgent>, 'extMethod'>,
  sessionId: string,
  directory: string,
  answerMs = ANSWER_MS,
): Promise<GrokContextNames> {
  const kept = async (file: string): Promise<unknown> => JSON.parse(await readFile(join(directory, file), 'utf8'));
  const asked = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
    const answer = await askGrok(() => agent.extMethod(method, params), answerMs);
    return answer.outcome === 'answered' ? answer.result : undefined;
  };
  const orNone = (read: () => Promise<AgentContextEntry[]>) => read().catch(() => []);
  const [mcp, skills, instructions] = await Promise.all([
    orNone(async () => serverEntries(Servers.parse(await asked(MCP_LIST_ACP_METHOD, { sessionId })))),
    orNone(async () => {
      const { info } = Summary.parse(await kept('summary.json'));
      return skillEntries(Skills.parse(await asked(SKILLS_LIST_ACP_METHOD, { cwd: info.cwd })));
    }),
    orNone(async () => fileEntries(PromptContext.parse(await kept('prompt_context.json')))),
  ]);
  return { mcp, skills, instructions };
}
