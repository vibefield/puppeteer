import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentContextReading } from '@vibefield/puppeteer-core';
import { connectTo, heardBy, standInGrok, type StandInReplies } from '../test-support/stand-in-agent.js';
import { createGrokContext } from './context.js';

const INFO = '_x.ai/session/info';
const MCP_LIST = '_x.ai/mcp/list';
const SKILLS_LIST = '_x.ai/skills/list';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** How Grok divides a window (public source 1.0.45, `ContextInfo`). What it lists stands inside its messages. */
const WINDOW = {
  used: 74_495,
  total: 256_000,
  freeTokens: 181_505,
  usagePct: 29,
  systemPromptTokens: 1_804,
  toolDefinitionsCount: 21,
  toolDefinitionsTokens: 10_145,
  messageTokens: 53_788,
  autoCompactThresholdPercent: 80,
  usageCategories: [
    { label: 'Skills', tokens: 1_068, detail: '3 skills' },
    { label: 'Workflows', tokens: 176, detail: '3 workflows' },
    { label: 'MCP servers', tokens: 114, detail: '1 server' },
  ],
};

/** Grok's own methods answer in an envelope (`ExtMethodResult`). */
const info = (context: object) => ({ result: { result: { sessionId: 'session-1', turns: 4, context } } });

/** The session's log, by the last total it shows, and the folder it is in. */
const log = (total: number | undefined, folder = '/nowhere') => ({
  poll: async () => undefined,
  loggedTokens: () => total,
  directory: () => folder,
});

function grok(
  reply: StandInReplies[string],
  ownLog = log(WINDOW.used),
  { answerMs, waitMs, others = {} }: { answerMs?: number; waitMs?: number; others?: StandInReplies } = {},
) {
  const standIn = standInGrok({ [INFO]: reply, ...others });
  const connection = connectTo(standIn);
  cleanups.push(standIn.remove, () => connection.close());
  return {
    connection,
    service: createGrokContext(connection.agent, 'session-1', ownLog, answerMs, waitMs),
    asked: async () => (await heardBy(connection.agent)).heard,
  };
}

async function reading(context: object, total: number): Promise<AgentContextReading> {
  const receipt = await grok(info(context), log(total)).service.read();
  if (receipt.status !== 'read') throw new Error(receipt.reason);
  return receipt.reading;
}

const tokensOf = ({ parts }: AgentContextReading) => Object.fromEntries(parts.map(({ id, tokens }) => [id, tokens]));

describe('createGrokContext', () => {
  it('asks for its own session, and folds what Grok says into the five parts of its total', async () => {
    const { service, asked } = grok(info(WINDOW));
    await expect(service.read()).resolves.toEqual({
      status: 'read',
      reading: {
        usedTokens: 74_495,
        windowTokens: 256_000,
        compactsAtTokens: 204_800,
        parts: [
          {
            id: 'system',
            tokens: 12_125,
            entries: [
              { kind: 'section', name: 'builtin-tools', tokens: 10_145 },
              { kind: 'section', name: 'system-prompt', tokens: 1_804 },
              { kind: 'section', name: 'workflows', tokens: 176 },
            ],
          },
          { id: 'mcp', tokens: 114, count: 1, entries: [] },
          { id: 'skills', tokens: 1_068, count: 3, entries: [] },
          // Grok lists no files, so there is no figure to give
          { id: 'instructions', entries: [] },
          {
            id: 'conversation',
            tokens: 61_188,
            entries: [
              { kind: 'section', name: 'messages', tokens: 52_430 },
              { kind: 'section', name: 'overhead', tokens: 8_758 },
            ],
          },
        ],
      },
    });
    expect(await asked()).toEqual([
      { method: INFO, params: { sessionId: 'session-1' } },
      { method: MCP_LIST, params: { sessionId: 'session-1' } },
    ]);
  });

  describe('with the names Grok gives elsewhere', () => {
    const AGENTS_MD = { label: 'AGENTS.md', tokens: 8_047, detail: '2 files' };
    const docs = {
      name: 'docs',
      type: 'stdio',
      env: [{ name: 'DOCS_KEY', value: 'secret-value' }],
      session: { enabled: true, status: 'ready', tools: [{ name: 'search' }] },
    };
    const broken = { name: 'broken', session: { enabled: true, status: 'unavailable' } };
    const skill = (name: string, scope: string) => ({ name, description: `What ${name} does`, scope });

    /** A session of one server that lends a tool and one that does not, three skills and two files. */
    function furnished(
      usageCategories: object[],
      options: { waitMs?: number; servers?: object[]; afterMs?: number } = {},
    ) {
      const { servers = [docs, broken], afterMs = 0, waitMs } = options;
      const folder = mkdtempSync(join(tmpdir(), 'puppeteer-grok-context-'));
      cleanups.push(() => rmSync(folder, { recursive: true, force: true }));
      const agents_md_files = [
        { file_path: '/home/me/.grok/AGENTS.md', source: 'home', content: 'x'.repeat(4_000) },
        { file_path: '/work/repo/AGENTS.md', source: 'project', content: 'y'.repeat(1_000) },
      ];
      writeFileSync(join(folder, 'summary.json'), JSON.stringify({ info: { cwd: '/work/repo' } }));
      writeFileSync(join(folder, 'prompt_context.json'), JSON.stringify({ agents_md_files }));
      const skills = [skill('pdf', 'bundled'), skill('review', 'bundled'), skill('notes', 'user')];
      return grok(info({ ...WINDOW, usageCategories }), log(WINDOW.used, folder), {
        ...(waitMs === undefined ? {} : { waitMs }),
        others: {
          [MCP_LIST]: { result: { result: { servers, sessionMcpResolved: true } } },
          [SKILLS_LIST]: { result: { result: { skills } }, afterMs },
        },
      });
    }

    const named = async (service: ReturnType<typeof grok>['service']) => {
      const receipt = await service.read();
      return receipt.status === 'read' ? receipt.reading.parts.slice(1, 4) : receipt;
    };

    it('names what each part holds, and gives a file its share of the one figure for them all', async () => {
      const { service } = furnished([...WINDOW.usageCategories, AGENTS_MD]);
      const parts = await named(service);
      expect(parts).toEqual([
        {
          id: 'mcp',
          tokens: 114,
          entries: [
            { kind: 'server', name: 'docs', holds: [{ name: 'search' }] },
            { kind: 'server', name: 'broken', state: 'failed' },
          ],
        },
        {
          id: 'skills',
          tokens: 1_068,
          entries: [
            {
              kind: 'skills',
              name: 'agent',
              scope: 'agent',
              holds: [
                { name: 'pdf', about: 'What pdf does' },
                { name: 'review', about: 'What review does' },
              ],
            },
            { kind: 'skills', name: 'user', scope: 'user', holds: [{ name: 'notes', about: 'What notes does' }] },
          ],
        },
        {
          id: 'instructions',
          tokens: 8_047,
          entries: [
            { kind: 'file', name: '/home/me/.grok/AGENTS.md', scope: 'user', tokens: 6_437 },
            { kind: 'file', name: '/work/repo/AGENTS.md', scope: 'project', tokens: 1_610 },
          ],
        },
      ]);
      // The answer it was read from holds the server's environment.
      expect(JSON.stringify(await service.read())).not.toContain('secret-value');
    });

    it('gives Grok’s number and no names where they are not as many', async () => {
      const lines = [
        { label: 'MCP servers', tokens: 114, detail: '2 servers' },
        { label: 'Skills', tokens: 1_068, detail: '4 skills' },
        { label: 'AGENTS.md', tokens: 8_047, detail: '1 file' },
      ];
      await expect(named(furnished(lines).service)).resolves.toEqual([
        { id: 'mcp', tokens: 114, count: 2, entries: [] },
        { id: 'skills', tokens: 1_068, count: 4, entries: [] },
        { id: 'instructions', tokens: 8_047, count: 1, entries: [] },
      ]);
    });

    it('names the servers alone where Grok lists nothing, and only while none of them lends a tool', async () => {
      const idle = { name: 'idle', session: { enabled: true, status: 'ready' } };
      const [skills, instructions] = [
        { id: 'skills', entries: [] },
        { id: 'instructions', entries: [] },
      ];
      await expect(named(furnished([], { servers: [idle, broken] }).service)).resolves.toEqual([
        {
          id: 'mcp',
          entries: [
            { kind: 'server', name: 'idle' },
            { kind: 'server', name: 'broken', state: 'failed' },
          ],
        },
        skills,
        instructions,
      ]);
      const parts = await named(furnished([]).service);
      expect(parts).toEqual([{ id: 'mcp', entries: [] }, skills, instructions]);
    });

    it('reads the figures each time and asks for the names once', async () => {
      const { service, asked } = furnished([...WINDOW.usageCategories, AGENTS_MD]);
      const first = await service.read();
      await expect(service.read()).resolves.toEqual(first);
      expect((await asked()).map(({ method }) => method).sort()).toEqual([MCP_LIST, INFO, INFO, SKILLS_LIST]);
    });

    it('gives the figures without a list that is slow to come', async () => {
      const { service } = furnished(WINDOW.usageCategories, { afterMs: 5_000, waitMs: 1_000 });
      const parts = await named(service);
      expect(parts).toMatchObject([{ id: 'mcp', entries: [{}, {}] }, { id: 'skills', count: 3, entries: [] }, {}]);
    });
  });

  it('takes each list out of the messages, and leaves in what it has no part for', async () => {
    const usageCategories = [
      { label: 'AGENTS.md', tokens: 8_047, detail: '2 files' },
      { label: 'Skills', tokens: 1_068 },
      { label: 'Memory', tokens: 900, detail: '2 notes' },
    ];
    const { parts } = await reading({ ...WINDOW, usageCategories }, WINDOW.used);
    expect(parts.slice(1, 4)).toEqual([
      { id: 'mcp', entries: [] },
      { id: 'skills', tokens: 1_068, entries: [] },
      { id: 'instructions', tokens: 8_047, count: 2, entries: [] },
    ]);
    expect(parts[4]?.entries).toEqual([
      { kind: 'section', name: 'messages', tokens: 53_788 - 8_047 - 1_068 },
      { kind: 'section', name: 'overhead', tokens: 8_758 },
    ]);
  });

  it('reads a window with nothing listed, and one Grok names no threshold for', async () => {
    const { usageCategories: _none, autoCompactThresholdPercent: _unsaid, ...bare } = WINDOW;
    const { compactsAtTokens, ...rest } = await reading(bare, WINDOW.used);
    expect(compactsAtTokens).toBeUndefined();
    expect(tokensOf(rest)).toEqual({ system: 11_949, conversation: 62_546 });
  });

  // Its estimates are the text's length over four, and only the total is the model's.
  it('gives the conversation what the other parts leave of the total, whatever its messages were estimated at', async () => {
    const trimmed = await reading({ ...WINDOW, used: 60_000 }, 60_000);
    expect(tokensOf(trimmed)).toEqual({ system: 12_125, mcp: 114, skills: 1_068, conversation: 46_693 });
    expect(trimmed.parts[4]?.entries).toEqual([{ kind: 'section', name: 'messages', tokens: 46_693 }]);
  });

  it('scales the parts to the total where they alone pass it, and none goes below nothing', async () => {
    const early = await reading({ ...WINDOW, used: 12_000, messageTokens: 60 }, 12_000);
    expect(early.parts[0]?.entries.map(({ tokens }) => tokens)).toEqual([9_148, 1_626, 158]);
    expect(tokensOf(early)).toEqual({ system: 10_932, mcp: 102, skills: 963, conversation: 3 });
    expect(early.usedTokens).toBe(12_000);
  });

  it('says nothing of a window Grok gives no figures for', async () => {
    const { messageTokens: _renamed, ...renamed } = WINDOW;
    for (const reply of [
      { result: { result: {} } }, // its leader does not hold the session
      info({ ...WINDOW, used: 0, total: 0, usageCategories: undefined }), // the session did not answer its leader
      { result: { result: null, error: 'session closed' } },
      info(renamed),
    ]) {
      await expect(grok(reply).service.read()).resolves.toEqual({
        status: 'unavailable',
        reason: 'Grok gives no figures for the session',
      });
    }
  });

  it('refuses figures far from the last total in the session’s own log, which another copy of it would give', async () => {
    let total = WINDOW.used;
    const { service } = grok(info(WINDOW), { ...log(undefined), loggedTokens: () => total });
    for (const apart of [10_001, -10_001]) {
      total = WINDOW.used + apart;
      await expect(service.read()).resolves.toEqual({
        status: 'unavailable',
        reason: "Grok's figures are not those of the session's own log",
      });
    }
    for (const apart of [10_000, -10_000]) {
      total = WINDOW.used + apart;
      await expect(service.read()).resolves.toMatchObject({ status: 'read' });
    }
  });

  it('holds them to the log as it stands once Grok has answered, and waits for its first total', async () => {
    let total: number | undefined;
    let next: number | undefined;
    const { service } = grok(info(WINDOW), {
      ...log(undefined),
      poll: async () => {
        total = next;
      },
      loggedTokens: () => total,
    });
    await expect(service.read()).resolves.toEqual({
      status: 'unavailable',
      reason: "the session's log shows no total yet",
    });
    next = WINDOW.used;
    await expect(service.read()).resolves.toMatchObject({ status: 'read' });
  });

  it('says why there is no answer, and which one no later ask would change', async () => {
    await expect(grok(null, log(WINDOW.used), { answerMs: 300 }).service.read()).resolves.toEqual({
      status: 'unavailable',
      reason: 'Grok did not answer',
    });
    await expect(grok({ error: { code: -32603, message: 'Internal error' } }).service.read()).resolves.toEqual({
      status: 'unavailable',
      reason: 'Grok refused the request: Internal error',
    });
    await expect(grok({ error: { code: -32601, message: 'Method not found' } }).service.read()).resolves.toEqual({
      status: 'unavailable',
      reason: 'this Grok does not say what its window holds',
      retryable: false,
    });
  });
});
