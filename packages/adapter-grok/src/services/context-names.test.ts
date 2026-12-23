import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectTo, heardBy, standInGrok, type StandInReplies } from '../test-support/stand-in-agent.js';
import { createGrokContextNames } from './context-names.js';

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

const SUMMARY = { 'summary.json': { info: { id: 'session-1', cwd: '/work/repo' }, current_model_id: 'grok-4.7' } };
/** What Grok says of all of a part together. */
const LINE = { tokens: 100, detail: '3 skills' };

function grok(replies: StandInReplies, files: Record<string, unknown> = {}, answerMs = 5_000, waitMs = 5_000) {
  const standIn = standInGrok(replies);
  const connection = connectTo(standIn);
  cleanups.push(standIn.remove, () => connection.close());
  const folder = sessionFolder(files);
  return {
    names: createGrokContextNames(connection.agent, 'session-1', () => folder, answerMs, waitMs),
    heard: async () => (await heardBy(connection.agent)).heard,
  };
}

const servers = (sessionMcpResolved: boolean, rows: object[]) => ({
  result: { result: { servers: rows, sessionMcpResolved } },
});
const skills = (rows: object[]) => ({ result: { result: { skills: rows } } });
const skill = { description: 'Does it', enabled: true, user_invocable: true, path: '/s/SKILL.md' };
const PDF = { ...skill, name: 'pdf', scope: 'bundled', path: '/home/me/.grok/skills/pdf/SKILL.md' };

describe('createGrokContextNames', () => {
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
    const { names, heard } = grok({ [MCP_LIST]: servers(true, rows) });
    await expect(names('mcp', LINE)).resolves.toEqual([
      { kind: 'server', name: 'docs', holds: [{ name: 'search', about: 'Searches the docs' }, { name: 'fetch' }] },
      { kind: 'server', name: 'Linear', holds: [{ name: 'list_issues', about: 'Lists issues' }] },
      { kind: 'server', name: 'signed-out', state: 'needs-auth' },
      { kind: 'server', name: 'not-set-up', state: 'needs-auth' },
      { kind: 'server', name: 'starting', state: 'pending' },
      { kind: 'server', name: 'broken', state: 'failed' },
      { kind: 'server', name: 'no-client', state: 'failed' },
      { kind: 'server', name: 'off', state: 'disabled' },
    ]);
    expect(await heard()).toEqual([{ method: MCP_LIST, params: { sessionId: 'session-1' } }]);

    // Until the session is through with its servers, one it has no status for is still to come.
    const early = grok({ [MCP_LIST]: servers(false, rows.slice(6, 7)) });
    await expect(early.names('mcp', LINE)).resolves.toEqual([{ kind: 'server', name: 'no-client', state: 'pending' }]);
  });

  it('names the skills the model is told of, by where they come from, each with its own file', async () => {
    const { names, heard } = grok(
      {
        [SKILLS_LIST]: skills([
          { ...PDF, short_description: 'Reads PDFs' },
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
          { ...skill, name: 'untold-too', scope: 'plugin' },
        ]),
      },
      SUMMARY,
    );
    const about = 'Does it';
    const holds = (...held: string[]) => held.map((name) => ({ name, about, path: skill.path }));
    await expect(names('skills', LINE)).resolves.toEqual([
      { kind: 'skills', name: 'agent', scope: 'agent', holds: [{ name: 'pdf', about: 'Reads PDFs', path: PDF.path }] },
      { kind: 'skills', name: 'project', scope: 'project', holds: holds('deploy', 'release') },
      { kind: 'skills', name: 'user', scope: 'user', holds: holds('notes') },
      { kind: 'skills', name: 'managed', scope: 'managed', holds: holds('policy') },
      { kind: 'skills', name: 'figma', scope: 'plugin', holds: holds('draw', 'spec') },
    ]);
    expect(await heard()).toEqual([{ method: SKILLS_LIST, params: { cwd: '/work/repo' } }]);
  });

  it('names the instruction files by their paths, with whose they are and what Grok reckons their text at', async () => {
    const file = (file_path: string, source: string, content: string) => ({
      file_name: 'A',
      file_path,
      source,
      content,
    });
    const agents_md_files = [
      file('/home/me/.grok/AGENTS.md', 'home', 'x'.repeat(4_003)),
      file('/work/rules/AGENTS.md', 'configured', 'é'.repeat(200)),
      file('/work/repo/AGENTS.md', 'project', ''),
    ];
    const { names } = grok({}, { 'prompt_context.json': { version: 1, agents_md_files } });
    await expect(names('instructions', LINE)).resolves.toEqual([
      { kind: 'file', name: '/home/me/.grok/AGENTS.md', tokens: 1_000, scope: 'user' },
      { kind: 'file', name: '/work/rules/AGENTS.md', tokens: 100, scope: 'user' },
      { kind: 'file', name: '/work/repo/AGENTS.md', tokens: 0, scope: 'project' },
    ]);
  });

  it('asks once for as long as Grok says the same of a part, and again when its number or its tokens change', async () => {
    const { names, heard } = grok({ [MCP_LIST]: servers(true, []), [SKILLS_LIST]: skills([PDF]) }, SUMMARY);
    const asked = async (which: string) => (await heard()).filter(({ method }) => method === which).length;
    await Promise.all([names('skills', { ...LINE }), names('skills', { ...LINE })]);
    await expect(names('skills', { ...LINE })).resolves.toHaveLength(1);
    expect(await asked(SKILLS_LIST)).toBe(1);
    await names('skills', { tokens: 100, detail: '4 skills' });
    expect(await asked(SKILLS_LIST)).toBe(2);
    await names('skills', { tokens: 101, detail: '4 skills' });
    expect(await asked(SKILLS_LIST)).toBe(3);

    // That a session has no servers is an answer too.
    for (let i = 0; i < 3; i++) await expect(names('mcp', undefined)).resolves.toEqual([]);
    expect(await asked(MCP_LIST)).toBe(1);
  });

  it('asks again where nothing came: it was refused, or Grok ran out of time over its own disk', async () => {
    const replies = [{ error: { code: -32603, message: 'not now' } }, skills([]), skills([PDF])];
    const { names, heard } = grok({ [SKILLS_LIST]: replies }, SUMMARY);
    await expect(names('skills', LINE)).resolves.toEqual([]);
    await expect(names('skills', LINE)).resolves.toEqual([]);
    for (let i = 0; i < 2; i++) await expect(names('skills', LINE)).resolves.toHaveLength(1);
    expect(await heard()).toHaveLength(3);
  });

  it('asks after a server that is still starting until it has started', async () => {
    const at = (status: string) => servers(true, [{ name: 'docs', session: { enabled: true, status } }]);
    const { names, heard } = grok({ [MCP_LIST]: [at('initializing'), at('unavailable')] });
    await expect(names('mcp', undefined)).resolves.toEqual([{ kind: 'server', name: 'docs', state: 'pending' }]);
    for (let i = 0; i < 2; i++)
      await expect(names('mcp', undefined)).resolves.toEqual([{ kind: 'server', name: 'docs', state: 'failed' }]);
    expect(await heard()).toHaveLength(2);
  });

  it('does not wait long for a slow list, nor ask for it twice: it is there for a later reading', async () => {
    const { names, heard } = grok({ [SKILLS_LIST]: { ...skills([PDF]), afterMs: 400 } }, SUMMARY, 5_000, 20);
    await expect(names('skills', LINE)).resolves.toEqual([]);
    await vi.waitFor(async () => expect(await names('skills', LINE)).toHaveLength(1), 5_000);
    expect(await heard()).toHaveLength(1);
  });

  it('asks for no skills and no files where Grok lists none', async () => {
    const { names, heard } = grok({ [SKILLS_LIST]: skills([PDF]) }, SUMMARY);
    await expect(names('skills', undefined)).resolves.toEqual([]);
    await expect(names('instructions', undefined)).resolves.toEqual([]);
    expect(await heard()).toEqual([]);
  });

  it('gives no names for what it cannot read', async () => {
    // One is never answered, one comes in another shape, and one's file is not there.
    const { names } = grok({ [MCP_LIST]: null, [SKILLS_LIST]: skills([{ name: 'pdf' }]) }, SUMMARY, 200);
    await expect(names('mcp', LINE)).resolves.toEqual([]);
    await expect(names('skills', LINE)).resolves.toEqual([]);
    await expect(names('instructions', LINE)).resolves.toEqual([]);
  });
});
