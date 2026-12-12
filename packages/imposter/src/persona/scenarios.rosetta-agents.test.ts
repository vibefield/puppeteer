/** Rosetta-backed personas persist carriers that remain valid Surface truth. */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createImposterSession, type BehaviorDocument } from '../session/session.ts';
import { loadPersona, personaDirectory } from './load.ts';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const cases = [
  {
    vendor: 'antigravity',
    rootEnv: 'PUPPETEER_ANTIGRAVITY_DATA_ROOT',
    journal: (root: string, sessionId: string) =>
      join(root, 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl'),
  },
  {
    vendor: 'copilot',
    rootEnv: 'COPILOT_HOME',
    journal: (root: string, sessionId: string) => join(root, 'session-state', sessionId, 'events.jsonl'),
  },
  {
    vendor: 'pi',
    rootEnv: 'PI_CODING_AGENT_DIR',
    journal: (root: string, sessionId: string) => join(root, 'sessions', `${sessionId}.jsonl`),
  },
] as const;

function createSession({ vendor, rootEnv, journal }: (typeof cases)[number], argv: string[] = []) {
  const root = mkdtempSync(join(tmpdir(), `puppeteer-${vendor}-persona-`));
  roots.push(root);
  const persona = loadPersona(vendor);
  const behavior = JSON.parse(
    readFileSync(join(personaDirectory(vendor), 'behavior', 'happy-turn.json'), 'utf8'),
  ) as BehaviorDocument;
  const session = createImposterSession({
    persona,
    argv: ['--session-id', 'session-one', ...argv],
    env: { [rootEnv]: root },
    cwd: '/work/repo',
    behavior,
  });

  const readJournal = () => {
    const records = readFileSync(journal(root, session.sessionId), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    for (const record of records) {
      expect(persona.validateRecord(String(record.type), record, persona.channelFor('native-log'))).toEqual([]);
    }
    return records;
  };
  return { session, readJournal };
}

async function exerciseTurns(config: (typeof cases)[number], argv: string[] = []) {
  const { session, readJournal } = createSession(config, argv);
  await session.boot();
  await session.turn('hello');
  const scenario = JSON.parse(
    readFileSync(join(personaDirectory(config.vendor), 'scenarios', 'happy-turn.json'), 'utf8'),
  ) as unknown;
  await session.runScenario(scenario, { stimulus: { text: 'scenario hello' }, speed: 100 });
  return readJournal();
}

describe.each(cases)('$vendor native persona', (config) => {
  it('runs its organic turn and named scenario through modeled native carriers', async () => {
    expect((await exerciseTurns(config)).length).toBeGreaterThan(1);
  });
});

const [antigravity, copilot] = cases;

it.each([
  { argv: [], expected: 'interactive' },
  { argv: ['--mode', 'interactive'], expected: 'interactive' },
  { argv: ['--mode', 'plan'], expected: 'plan' },
  { argv: ['--mode', 'autopilot'], expected: 'autopilot' },
  { argv: ['--mode=plan'], expected: 'plan' },
  { argv: ['--plan'], expected: 'plan' },
  { argv: ['--autopilot'], expected: 'autopilot' },
])('Copilot keeps $expected in the organic and scripted turn for $argv', async ({ argv, expected }) => {
  const records = await exerciseTurns(copilot, argv);
  expect(records.filter((record) => record.type === 'assistant.turn_start')).toMatchObject([
    { data: { agentMode: expected } },
    { data: { agentMode: expected } },
  ]);
});

it('Antigravity encodes each native argument and selects the result for the requested tool', async () => {
  const { session, readJournal } = createSession(antigravity);
  await session.boot();
  await session.runOp('turn.start', { text: 'go' });
  await session.runOp('tool.start', { tool: 'run_command', input: { commandLine: 'echo "ok"' } });
  await session.runOp('tool.end', { tool: 'run_command', output: 'ok' });
  await session.runOp('tool.start', { tool: 'view_file', input: { AbsolutePath: '/work/a', StartLine: 2 } });
  await session.runOp('tool.end', { tool: 'view_file', output: 'line two' });
  await session.runOp('tool.start', { tool: 'list_dir', input: { DirectoryPath: '/work' } });
  await session.runOp('tool.end', { tool: 'list_dir', output: 'a' });
  await session.runOp('turn.end');
  const records = readJournal();
  expect(records.map(({ type }) => type)).toEqual([
    'USER_INPUT',
    'PLANNER_RESPONSE',
    'GENERIC',
    'PLANNER_RESPONSE',
    'VIEW_FILE',
    'PLANNER_RESPONSE',
    'LIST_DIRECTORY',
    'PLANNER_RESPONSE',
  ]);
  expect(records[1]?.tool_calls).toEqual([
    {
      name: 'run_command',
      args: { CommandLine: JSON.stringify('echo "ok"'), WaitMsBeforeAsync: '5000', toolSummary: '"Run command"' },
    },
  ]);
  expect(records[2]).toMatchObject({ exit_code: 0, content: 'ok' });
  expect(records[3]?.tool_calls).toEqual([
    {
      name: 'view_file',
      args: { AbsolutePath: '"/work/a"', StartLine: '2' },
    },
  ]);
  expect(records[4]).not.toHaveProperty('exit_code');
  await expect(
    session.runOp('tool.start', { tool: 'run_command', input: { AbsolutePath: '/work/a' } }),
  ).rejects.toThrow(/CommandLine/);
});
