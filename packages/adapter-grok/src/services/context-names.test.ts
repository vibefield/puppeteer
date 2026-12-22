import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { connectTo, heardBy, standInGrok, type StandInReplies } from '../test-support/stand-in-agent.js';
import { readGrokContextNames } from './context-names.js';

const MCP_LIST = '_x.ai/mcp/list';
const SKILLS_LIST = '_x.ai/skills/list';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** The files Grok keeps beside a session's log. */
function sessionFolder(files: Record<string, unknown>): string {
  const folder = mkdtempSync(join(tmpdir(), 'puppeteer-grok-names-'));
  cleanups.push(() => rmSync(folder, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) writeFileSync(join(folder, name), JSON.stringify(content));
  return folder;
}

const SUMMARY = { info: { id: 'session-1', cwd: '/work/repo' }, current_model_id: 'grok-4.7' };

async function names(replies: StandInReplies, files: Record<string, unknown> = {}, answerMs?: number) {
  const standIn = standInGrok(replies);
  const connection = connectTo(standIn);
  cleanups.push(standIn.remove, () => connection.close());
  const read = await readGrokContextNames(connection.agent, 'session-1', sessionFolder(files), answerMs);
  return { ...read, heard: (await heardBy(connection.agent)).heard };
}

const servers = (sessionMcpResolved: boolean, rows: object[]) => ({
  result: { result: { servers: rows, sessionMcpResolved } },
});
const skills = (rows: object[]) => ({ result: { result: { skills: rows } } });

describe('readGrokContextNames', () => {
  it('names a session’s servers with the tools they lend, and says why one lends none', async () => {
    const local = { source: 'local', type: 'stdio', command: '/bin/tool', args: ['--key', 'secret-1'] };
    const rows = [
      {
        ...local,
        name: 'docs',
        env: [{ name: 'DOCS_KEY', value: 'secret-2' }],
        session: {
          enabled: true,
          status: 'ready',
          tools: [
            { name: 'search', description: 'Searches the docs', enabled: true },
            { name: 'fetch', enabled: true },
            { name: 'write', description: 'Writes to the docs', enabled: false },
          ],
        },
      },
      {
        name: 'managed_gateway:linear-1',
        displayName: 'Linear',
        source: 'managed',
        type: 'managedGateway',
        session: {
          enabled: true,
          status: 'ready',
          tools: [
            { name: 'linear__list_issues', displayName: 'list_issues', description: 'Lists issues', enabled: true },
          ],
        },
      },
      // xAI still lists the tools of one it hosts.
      { ...local, name: 'signed-out', session: { enabled: true, authRequired: true, tools: [{ name: 'send' }] } },
      { ...local, name: 'not-set-up', session: { enabled: true, status: 'setuprequired', setupRequired: true } },
      { ...local, name: 'starting', session: { enabled: true, status: 'initializing' } },
      { ...local, name: 'broken', session: { enabled: true, status: 'unavailable' } },
      { ...local, name: 'no-client', session: { enabled: true } },
      { ...local, name: 'off', session: { enabled: false } },
    ];
    const { mcp, heard } = await names({ [MCP_LIST]: servers(true, rows) });
    expect(mcp).toEqual([
      { kind: 'server', name: 'docs', holds: [{ name: 'search', about: 'Searches the docs' }, { name: 'fetch' }] },
      { kind: 'server', name: 'Linear', holds: [{ name: 'list_issues', about: 'Lists issues' }] },
      { kind: 'server', name: 'signed-out', state: 'needs-auth' },
      { kind: 'server', name: 'not-set-up', state: 'needs-auth' },
      { kind: 'server', name: 'starting', state: 'pending' },
      { kind: 'server', name: 'broken', state: 'failed' },
      { kind: 'server', name: 'no-client', state: 'failed' },
      { kind: 'server', name: 'off', state: 'disabled' },
    ]);
    expect(heard).toEqual([{ method: MCP_LIST, params: { sessionId: 'session-1' } }]);

    // Until the session is through with its servers, one it has no status for is still to come.
    const early = await names({ [MCP_LIST]: servers(false, rows.slice(6, 7)) });
    expect(early.mcp).toEqual([{ kind: 'server', name: 'no-client', state: 'pending' }]);
  });

  it('names the skills the model is told of, by where they come from', async () => {
    const skill = { description: 'Does it', enabled: true, user_invocable: true, path: '/s/SKILL.md' };
    const { skills: named, heard } = await names(
      {
        [SKILLS_LIST]: skills([
          { ...skill, name: 'pdf', scope: 'bundled', short_description: 'Reads PDFs' },
          { ...skill, name: 'learn', scope: 'bundled', disable_model_invocation: true },
          { ...skill, name: 'deploy', scope: 'local' },
          { ...skill, name: 'release', scope: 'repo' },
          { ...skill, name: 'notes', scope: 'user', user_invocable: false },
          { ...skill, name: 'old', scope: 'user', enabled: false },
          { ...skill, name: 'swift', scope: 'user', paths: ['*.swift'] },
          { ...skill, name: 'policy', scope: 'server' },
          { ...skill, name: 'draw', scope: 'plugin', plugin_name: 'figma', has_user_specified_description: true },
          { ...skill, name: 'spec', scope: 'plugin', plugin_name: 'figma', when_to_use: 'When there is a spec' },
          { ...skill, name: 'untold', scope: 'plugin', plugin_name: 'figma' },
        ]),
      },
      { 'summary.json': SUMMARY },
    );
    const about = 'Does it';
    expect(named).toEqual([
      { kind: 'skills', name: 'agent', scope: 'agent', holds: [{ name: 'pdf', about: 'Reads PDFs' }] },
      {
        kind: 'skills',
        name: 'project',
        scope: 'project',
        holds: [
          { name: 'deploy', about },
          { name: 'release', about },
        ],
      },
      { kind: 'skills', name: 'user', scope: 'user', holds: [{ name: 'notes', about }] },
      { kind: 'skills', name: 'managed', scope: 'managed', holds: [{ name: 'policy', about }] },
      {
        kind: 'skills',
        name: 'figma',
        scope: 'plugin',
        holds: [
          { name: 'draw', about },
          { name: 'spec', about },
        ],
      },
    ]);
    expect(heard).toContainEqual({ method: SKILLS_LIST, params: { cwd: '/work/repo' } });
  });

  it('names the instruction files by their paths, and says whose they are', async () => {
    const file = (file_path: string, source: string) => ({
      file_name: 'AGENTS.md',
      file_path,
      source,
      content: 'text',
    });
    const { instructions } = await names(
      {},
      {
        'prompt_context.json': {
          version: 1,
          agents_md_files: [
            file('/home/me/.grok/AGENTS.md', 'home'),
            file('/work/rules/AGENTS.md', 'configured'),
            file('/work/repo/AGENTS.md', 'project'),
          ],
        },
      },
    );
    expect(instructions).toEqual([
      { kind: 'file', name: '/home/me/.grok/AGENTS.md', scope: 'user' },
      { kind: 'file', name: '/work/rules/AGENTS.md', scope: 'user' },
      { kind: 'file', name: '/work/repo/AGENTS.md', scope: 'project' },
    ]);
  });

  it('gives no names for what it cannot read, and still gives the rest', async () => {
    const files = {
      'summary.json': SUMMARY,
      'prompt_context.json': { agents_md_files: [{ file_path: '/work/repo/AGENTS.md', source: 'project' }] },
    };
    const instructions = [{ kind: 'file', name: '/work/repo/AGENTS.md', scope: 'project' }];
    // One is never answered, the other is refused.
    await expect(names({ [MCP_LIST]: null }, files, 300)).resolves.toMatchObject({ mcp: [], skills: [], instructions });
    // One came in another shape, and no file is there to read.
    const { heard, ...renamed } = await names({
      [MCP_LIST]: servers(true, [{ name: 'docs' }]),
      [SKILLS_LIST]: skills([]),
    });
    expect(renamed).toEqual({ mcp: [], skills: [], instructions: [] });
    expect(heard.map(({ method }) => method)).toEqual([MCP_LIST]);
  });
});
