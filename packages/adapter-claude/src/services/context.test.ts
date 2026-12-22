import { join } from 'node:path';
import type { AgentContextPartId, AgentContextReading } from '@vibefield/puppeteer-core';
import { describe, expect, it } from 'vitest';
import type { SessionModContext } from '../launch/session-mod.js';
import { FakeClaudeSession } from '../test-support/claude-mod.js';
import { createClaudeContext } from './context.js';
import type { SessionModReply } from './session-mod.js';

/** Where a session has its skills from, by what Claude Code says of one. */
const skillsFolder = async () => (source: string, plugin?: string) =>
  ({
    userSettings: '/home/person/.claude/skills',
    projectSettings: '/work/project/.claude/skills',
    plugin: `/plugins/${plugin}/skills`,
  })[source];

/** The file of a skill, spelled as this system spells a path. */
const skillFile = (folder: string, name: string) => join(folder, name, 'SKILL.md');

const read = (reply: SessionModReply, window: number | undefined = 400_000) =>
  createClaudeContext({ ask: () => Promise.resolve(reply) }, () => window, skillsFolder).read();

/** What the mod says of the recorded session, with what a test changes in it. */
function said(change: Partial<SessionModContext> = {}): SessionModContext {
  const { usage, servers } = new FakeClaudeSession({ fetch: () => Promise.reject(), after: () => undefined });
  const { tokens, breakdown } = usage.context;
  const mcpTools = breakdown!.mcpTools.map(({ name, tokens: of, isLoaded }) => ({
    name,
    ...(isLoaded && { tokens: of }),
  }));
  return { ...breakdown!, tokens, servers, skills: breakdown!.skills!.skillFrontmatter, mcpTools, ...change };
}

async function readingOf(change?: Partial<SessionModContext>): Promise<AgentContextReading> {
  const receipt = await read({ took: true, context: said(change) });
  if (receipt.status !== 'read') throw new Error(receipt.reason);
  const { usedTokens, parts } = receipt.reading;
  expect(parts.reduce((total, { tokens }) => total + tokens!, 0)).toBe(usedTokens);
  return receipt.reading;
}

const partOf = async (id: AgentContextPartId, change: Partial<SessionModContext>) =>
  (await readingOf(change)).parts.find((part) => part.id === id)!;

/** The conversation of a window of 100,000 tokens with nothing else in it. */
async function conversation(messageBreakdown: Partial<NonNullable<SessionModContext['messageBreakdown']>> | null) {
  const none = { toolCallTokens: 0, toolResultTokens: 0, assistantMessageTokens: 0, userMessageTokens: 0 };
  const { tokens, entries } = await partOf('conversation', {
    tokens: 100_000,
    categories: [],
    messageBreakdown: messageBreakdown ? { ...none, attachmentsByType: [], ...messageBreakdown } : undefined,
  });
  expect(tokens).toBe(100_000);
  return Object.fromEntries(entries.map((entry) => [entry.name, entry.tokens]));
}

describe('what a Claude window holds', () => {
  it("is Claude Code's own division of it, closed on what the model counted", async () => {
    await expect(read({ took: true, context: said() })).resolves.toEqual({
      status: 'read',
      reading: {
        usedTokens: 25_038,
        // Not the model's window, which is 1,000,000: the status line's percent is a share of this one.
        windowTokens: 400_000,
        compactsAtTokens: 367_000,
        parts: [
          {
            id: 'system',
            tokens: 15_465,
            entries: [
              { kind: 'section', name: 'builtin-tools', tokens: 12_770 },
              { kind: 'section', name: 'system-prompt', tokens: 2_489 },
              { kind: 'section', name: 'subagents', tokens: 206 },
            ],
          },
          {
            id: 'mcp',
            // The 115 beyond the tools are what the servers say of themselves.
            tokens: 1_054,
            entries: [
              {
                kind: 'server',
                name: 'bench',
                tokens: 478,
                holds: [
                  { name: 'bench_list', tokens: 232 },
                  { name: 'bench_read', tokens: 94 },
                  { name: 'bench_write', tokens: 152 },
                ],
              },
              {
                kind: 'server',
                name: 'probe',
                holds: [{ name: 'probe_list' }, { name: 'probe_read' }, { name: 'probe_write' }],
              },
              {
                kind: 'server',
                name: 'eager',
                tokens: 461,
                holds: [
                  { name: 'eager_list', tokens: 227 },
                  { name: 'eager_read', tokens: 88 },
                  { name: 'eager_write', tokens: 146 },
                ],
              },
              { kind: 'server', name: 'broken', state: 'failed' },
              { kind: 'server', name: 'locked', state: 'failed' },
              { kind: 'server', name: 'off', state: 'disabled' },
              {
                kind: 'server',
                name: 'odd name.v2',
                holds: [{ name: 'odd_list' }, { name: 'odd_read' }, { name: 'odd_write' }],
              },
            ],
          },
          {
            id: 'skills',
            tokens: 2_206,
            entries: [
              {
                kind: 'skills',
                name: 'user',
                scope: 'user',
                tokens: 19,
                holds: [{ name: 'my-own', tokens: 19, path: skillFile('/home/person/.claude/skills', 'my-own') }],
              },
              {
                kind: 'skills',
                name: 'project',
                scope: 'project',
                tokens: 13,
                holds: [
                  { name: 'of-project', tokens: 13, path: skillFile('/work/project/.claude/skills', 'of-project') },
                ],
              },
              {
                kind: 'skills',
                name: 'toolbox',
                scope: 'plugin',
                tokens: 27,
                holds: [
                  { name: 'hammer', tokens: 15, path: skillFile('/plugins/toolbox/skills', 'hammer') },
                  { name: 'saw', tokens: 12, path: skillFile('/plugins/toolbox/skills', 'saw') },
                ],
              },
              { kind: 'skills', name: 'agent', scope: 'agent', tokens: 2_147, holds: expect.any(Array) },
            ],
          },
          {
            id: 'instructions',
            tokens: 1_514,
            entries: [
              { kind: 'file', name: '/home/person/.claude/CLAUDE.md', scope: 'user', tokens: 246 },
              { kind: 'file', name: '/work/project/CLAUDE.md', scope: 'project', tokens: 722 },
              { kind: 'file', name: '/work/project/.claude/rules/tests.md', scope: 'project', tokens: 319 },
              { kind: 'file', name: '/work/project/CLAUDE.local.md', scope: 'project', tokens: 227 },
            ],
          },
          {
            id: 'conversation',
            tokens: 4_799,
            entries: [
              { kind: 'section', name: 'your-messages', tokens: 4 },
              { kind: 'section', name: 'tool-calls', tokens: 114 },
              { kind: 'section', name: 'replies', tokens: 592 },
              { kind: 'section', name: 'attachments', tokens: 1_296 },
              // Claude Code estimates them at 53,850: one is a picture.
              { kind: 'section', name: 'tool-results', tokens: 2_793 },
            ],
          },
        ],
      },
    });
  });

  it('fits estimates that pass the count, everything in them alike', async () => {
    // Claude Code itself then shows all of these rows' 20,239 tokens, and no messages.
    const { parts } = await readingOf({ tokens: 10_120 });
    const [system, mcp, skills, instructions, rest] = parts;
    expect(system!.entries.map(({ tokens }) => tokens)).toEqual([6_385, 1_244, 103]);
    expect([mcp, skills, instructions].map((part) => part!.tokens)).toEqual([527, 1_103, 757]);
    expect(mcp!.entries[0]).toMatchObject({ name: 'bench', holds: [{ tokens: 116 }, { tokens: 47 }, { tokens: 76 }] });
    expect(skills!.entries[2]).toMatchObject({ name: 'toolbox', holds: [{ tokens: 7 }, { tokens: 6 }] });
    expect(instructions!.entries[1]).toMatchObject({ tokens: 361 });
    expect(rest!.tokens).toBe(1);
  });

  it('is of the window the ring is of, also while Claude Code has not settled on one in this process', async () => {
    const resumed = said({ rawMaxTokens: 1_000_000, autoCompactThreshold: 967_000 });
    await expect(read({ took: true, context: resumed })).resolves.toMatchObject({
      reading: { usedTokens: 25_038, windowTokens: 400_000, compactsAtTokens: 367_000 },
    });
    const never = await read({ took: true, context: { ...resumed, autoCompactThreshold: undefined } });
    expect(never).toMatchObject({ reading: { windowTokens: 400_000, compactsAtTokens: undefined } });
    const unknown = createClaudeContext(
      { ask: () => Promise.resolve({ took: true, context: resumed }) },
      () => undefined,
      skillsFolder,
    );
    await expect(unknown.read()).resolves.toEqual({
      status: 'unavailable',
      reason: 'Claude Code has not settled on a window for this conversation yet',
    });
  });

  it('is not said before the model has counted it, after a /clear or a compaction, or by a mod that does not answer', async () => {
    const unsaid = (reason: string) => ({ status: 'unavailable', reason });
    await expect(read({ took: true, context: said({ tokens: undefined }) })).resolves.toEqual(
      unsaid('Claude has not counted this conversation yet'),
    );
    await expect(read({ took: false, reason: 'Claude Code is not listening now' })).resolves.toEqual(
      unsaid('Claude Code is not listening now'),
    );
    for (const context of [undefined, {}, said({ rawMaxTokens: 0 })]) {
      await expect(read({ took: true, context })).resolves.toEqual(
        unsaid('Claude Code gives no figures for the session'),
      );
    }
  });
});

describe('the conversation in a Claude window', () => {
  it('is divided by estimates, and what the model counted beyond them is overhead', async () => {
    await expect(
      conversation({
        toolResultTokens: 40_000,
        assistantMessageTokens: 20_000,
        toolCallTokens: 5_000,
        userMessageTokens: 1_000,
        attachmentsByType: [{ name: 'file', tokens: 4_000 }],
      }),
    ).resolves.toEqual({
      'your-messages': 1_000,
      attachments: 4_000,
      'tool-calls': 5_000,
      replies: 20_000,
      'tool-results': 40_000,
      overhead: 30_000,
    });
  });

  it('cuts the largest where they pass what is left: a picture is estimated by the length of its data', async () => {
    await expect(
      conversation({ toolResultTokens: 2_000_000, assistantMessageTokens: 30_000, toolCallTokens: 10_000 }),
    ).resolves.toEqual({ 'tool-calls': 10_000, replies: 30_000, 'tool-results': 60_000 });
    await expect(
      conversation({ toolResultTokens: 2_000_000, userMessageTokens: 900_000, assistantMessageTokens: 30_001 }),
    ).resolves.toEqual({ replies: 30_001, 'your-messages': 34_999, 'tool-results': 35_000 });
  });

  it('has among its attachments nothing that has a row of its own or is never sent', async () => {
    const attachmentsByType = [
      { name: 'prompt_snapshot', tokens: 20_000 },
      { name: 'deferred_tools_record', tokens: 9_000 },
      { name: 'instructions', tokens: 8_000 },
      { name: 'skill_listing', tokens: 7_000 },
      { name: 'agent_listing_delta', tokens: 3_000 },
      { name: 'mcp_instructions_delta', tokens: 2_000 },
      { name: 'edited_text_file', tokens: 600 },
      { name: 'nested_memory', tokens: 50 },
    ];
    await expect(conversation({ attachmentsByType })).resolves.toEqual({ attachments: 650, overhead: 99_350 });
  });

  it('is one row where Claude Code does not divide it', async () => {
    await expect(conversation(null)).resolves.toEqual({ messages: 100_000 });
  });
});

describe('the names in a Claude window', () => {
  const linear = { kind: 'server', name: 'linear', tokens: 10, holds: [{ name: 'find', tokens: 10 }] };

  it("gives each server its tools by their bare names, whatever stands in the server's own", async () => {
    const { entries } = await partOf('mcp', {
      servers: [
        { name: 'claude.ai Field  Notes (beta)', state: 'connected' },
        { name: 'under__score', state: 'connected' },
        { name: 'plugin:figma:figma', state: 'connected' },
        { name: 'waits', state: 'pending' },
        { name: 'signed-out', state: 'needs-auth' },
        { name: 'new-word', state: 'quarantined' },
      ],
      mcpTools: [
        { name: 'mcp__claude_ai_Field_Notes_beta__find' },
        { name: 'mcp__under__score__add' },
        { name: 'mcp__plugin_figma_figma__get__all' },
        // No server of the list lends these: another mod does.
        { name: 'mcp__easel__chart' },
        { name: 'mcp__easel__table' },
      ],
    });
    expect(entries).toEqual([
      { kind: 'server', name: 'claude.ai Field  Notes (beta)', holds: [{ name: 'find' }] },
      { kind: 'server', name: 'under__score', holds: [{ name: 'add' }] },
      { kind: 'server', name: 'figma', holds: [{ name: 'get__all' }] },
      { kind: 'server', name: 'waits', state: 'pending' },
      { kind: 'server', name: 'signed-out', state: 'needs-auth' },
      { kind: 'server', name: 'new-word', state: 'failed' },
      { kind: 'server', name: 'easel', holds: [{ name: 'chart' }, { name: 'table' }] },
    ]);
  });

  it('names the servers that lend tools where Claude Code does not list them all', async () => {
    const mcpTools = [{ name: 'mcp__linear__find', tokens: 10 }];
    expect((await partOf('mcp', { servers: undefined, mcpTools })).entries).toEqual([linear]);
  });

  it('leaves out the tool at which the bridge cut a list that is too long', async () => {
    const mcpTools = [{ name: 'mcp__linear__find', tokens: 10 }, {}];
    const receipt = await read({ took: true, context: { ...said({ servers: undefined }), mcpTools } });
    expect(receipt.status === 'read' && receipt.reading.parts[1]!.entries).toEqual([linear]);
  });

  it('puts skills with their plugin, or with whose they are, names their file where its folder is known, and says whose a file is', async () => {
    const skill = (name: string, source: string, pluginName?: string) => ({ name, source, pluginName, tokens: 5 });
    const skills = await partOf('skills', {
      skills: [
        skill('docs', 'syncedSkills'),
        skill('mine', 'userSettings'),
        skill('house-rules', 'policySettings'),
        skill('office:deck', 'syncedSkills', 'office'),
        skill('served', 'mcp'),
      ],
    });
    expect(skills.entries.map(({ name, scope, holds }) => [name, scope, holds!.map((held) => held.name)])).toEqual([
      ['user', 'user', ['docs', 'mine']],
      ['managed', 'managed', ['house-rules']],
      ['office', 'plugin', ['deck']],
      ['mcp', undefined, ['served']],
    ]);
    const paths = skills.entries.flatMap(({ holds }) => holds!.map(({ path }) => path));
    const mine = skillFile('/home/person/.claude/skills', 'mine');
    expect(paths).toEqual([undefined, mine, undefined, undefined, undefined]);
    const file = (type: string) => ({ path: `/${type}.md`, type, tokens: 5 });
    const files = await partOf('instructions', { memoryFiles: [file('Managed'), file('AutoMem'), file('Newer')] });
    expect(files.entries.map(({ name, scope }) => [name, scope])).toEqual([
      ['/Managed.md', 'managed'],
      ['/AutoMem.md', 'agent'],
      ['/Newer.md', undefined],
    ]);
  });
});
