import type { AcpAgent } from '@vibefield/puppeteer-adapter-acp';
import type { AgentContextEntry } from '@vibefield/puppeteer-core';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as after } from 'node:timers/promises';
import { z } from 'zod';
import { askGrok } from '../transport/control-request.js';

/**
 * The names behind three parts of a window. `session/info` gives one line for all of a session's MCP servers, one for
 * its skills and one for its files, and names none of them. Grok names them elsewhere: in the requests behind its own
 * `/mcps` and `/skills` screens (public source 1.0.45, `extensions/mcp.rs`, `extensions/skills.rs`), and in the
 * session's `prompt_context.json`.
 *
 * A server's row holds its command line and its environment, and a file's holds its text. Only the fields named in
 * these schemas are read out of them.
 */
const MCP_LIST_ACP_METHOD = '_x.ai/mcp/list';
/**
 * Grok reads the skills from disk again for this, and has every open session of its leader look too, as its own screen
 * does. A session is told of a skill that is new there, and of nothing else. So a window that is read again and again
 * must not ask for them each time.
 */
const SKILLS_LIST_ACP_METHOD = '_x.ai/skills/list';

export type GrokNamedPart = 'mcp' | 'skills' | 'instructions';

/** What Grok says of all of a part together: its estimate, and how many there are ("21 skills"). */
export interface GrokPartLine {
  readonly tokens: number;
  readonly detail?: string | undefined;
}

/** The names behind the line Grok now has for a part. None: it could not be read, or did not come in time. */
export type GrokContextNames = (
  part: GrokNamedPart,
  line: GrokPartLine | undefined,
) => Promise<readonly AgentContextEntry[]>;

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
        path: z.string().optional(),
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
  agents_md_files: z.array(z.object({ file_path: z.string(), source: z.string(), content: z.string() })),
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
  const sources = new Map<string, AgentContextEntry & { holds: { name: string; about: string; path?: string }[] }>();
  for (const skill of result.skills) {
    // Grok's own rule for what the model is told of. One with `paths` waits until the agent touches such a file.
    const fromPlugin = skill.plugin_name !== undefined || skill.scope === 'plugin';
    const told = !fromPlugin || skill.has_user_specified_description || skill.when_to_use !== undefined;
    if (!skill.enabled || skill.disable_model_invocation || !told || skill.paths?.length) continue;
    const scope = SKILL_SCOPES[skill.scope];
    const name = skill.plugin_name ?? scope ?? skill.scope;
    const source = sources.get(name) ?? { kind: 'skills', name, ...(scope ? { scope } : {}), holds: [] };
    const { path, short_description: about = skill.description } = skill;
    source.holds.push({ name: skill.name, about, ...(path ? { path } : {}) });
    sources.set(name, source);
  }
  return [...sources.values()];
}

/** Of a file's text only the length is used, for the estimate Grok would make of it alone: its bytes over four. */
function fileEntries({ agents_md_files: files }: z.infer<typeof PromptContext>): AgentContextEntry[] {
  return files.map(({ file_path: name, source, content }) => ({
    kind: 'file',
    name,
    tokens: Math.floor(Buffer.byteLength(content) / 4),
    scope: source === 'project' ? 'project' : 'user',
  }));
}

/**
 * Reads a part's names once and keeps them until Grok says something else of that part. They are asked for again where
 * nothing came, or while a server is still starting, since that shows in no line of Grok's.
 *
 * `waitMs` is how long a reading waits for them. What comes later, up to `answerMs`, is there for the next one.
 */
export function createGrokContextNames(
  agent: Pick<Required<AcpAgent>, 'extMethod'>,
  sessionId: string,
  /** Where Grok keeps the session's files. */
  directory: () => string,
  answerMs: number,
  waitMs: number,
): GrokContextNames {
  const file = async (name: string): Promise<unknown> => JSON.parse(await readFile(join(directory(), name), 'utf8'));
  const asked = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
    const answer = await askGrok(() => agent.extMethod(method, params), answerMs);
    return answer.outcome === 'answered' ? answer.result : undefined;
  };
  const read: Record<GrokNamedPart, () => Promise<AgentContextEntry[]>> = {
    mcp: async () => serverEntries(Servers.parse(await asked(MCP_LIST_ACP_METHOD, { sessionId }))),
    skills: async () => {
      const { info } = Summary.parse(await file('summary.json'));
      return skillEntries(Skills.parse(await asked(SKILLS_LIST_ACP_METHOD, { cwd: info.cwd })));
    },
    instructions: async () => fileEntries(PromptContext.parse(await file('prompt_context.json'))),
  };
  const kept = new Map<GrokNamedPart, { said: string; names: Promise<AgentContextEntry[] | undefined> }>();

  return async (part, line) => {
    // A skill or a file that Grok has no line for is not in the window. A server that is not may still say why.
    if (!line && part !== 'mcp') return [];
    const said = `${line?.tokens} ${line?.detail}`;
    let last = kept.get(part);
    if (last?.said !== said) {
      const names = read[part]().catch(() => undefined);
      last = { said, names };
      kept.set(part, last);
      void names.then((entries) => {
        // Grok gives an empty list too when it runs out of time over its own disk.
        const nothing = !entries || (line !== undefined && entries.length === 0);
        const again = nothing || entries.some(({ state }) => state === 'pending');
        if (again && kept.get(part)?.names === names) kept.delete(part);
      });
    }
    return (await Promise.race([last.names, after(waitMs, undefined, { ref: false })])) ?? [];
  };
}
