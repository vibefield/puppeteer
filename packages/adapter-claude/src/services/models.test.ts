import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentModelCatalog } from '@vibefield/puppeteer-core';
import { expect, it } from 'vitest';
import { createClaudeModelService, decodeClaudeModels } from './models.js';

it('initializes only metadata under the requested account, without prompts or credential leakage', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'claude-models-'));
  const executable = join(cwd, 'claude.mjs');
  await writeFile(
    executable,
    `import {appendFileSync} from 'node:fs'; import {createInterface} from 'node:readline';
    if (process.argv.includes('--version')) { console.log('2.1.296 (Claude Code)'); process.exit(0); }
    appendFileSync('requests', JSON.stringify({args:process.argv.slice(2),root:process.env.CLAUDE_CONFIG_DIR, borrowedCredential:!!process.env.ANTHROPIC_API_KEY})+'\\n');
    createInterface({input:process.stdin}).on('line', line => {
      const request = JSON.parse(line); appendFileSync('requests', JSON.stringify(request)+'\\n');
      if(request.request?.subtype!=='initialize') process.exit(9);
      console.log(JSON.stringify({type:'control_response',response:{subtype:'success',request_id:request.request_id,response:{models:[{value:'sonnet',displayName:'Sonnet',supportsEffort:true,supportedEffortLevels:['high'],resolvedModel:'claude-sonnet-5-5',apiKey:'secret'},{value:'claude-opus-5-5',displayName:'Opus 5.5'}],apiKey:'secret'}}}));
    });`,
  );
  try {
    const result = await createClaudeModelService({
      executable,
      env: { ...process.env, ANTHROPIC_API_KEY: 'host-secret', CLAUDE_CONFIG_DIR: '/wrong-profile' },
    }).discover({
      cwd,
      profile: {
        id: 'account',
        provider: 'claude',
        label: 'Account',
        kind: 'managed',
        dataRoot: join(cwd, 'profile'),
        createdAt: new Date().toISOString(),
      },
    });
    expect(result).toMatchObject({
      status: 'available',
      // an alias says which model it runs now; a choice that names its model says no more
      catalog: {
        profileId: 'account',
        models: [
          { id: 'sonnet', resolvedModelId: 'claude-sonnet-5-5' },
          { id: 'claude-opus-5-5', label: 'Opus 5.5', controls: [] },
        ],
      },
    });
    if (result.status === 'available') expect(result.catalog.models[1]).not.toHaveProperty('resolvedModelId');
    expect(JSON.stringify(result)).not.toContain('secret');
    const records = (await readFile(join(cwd, 'requests'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({
      root: join(cwd, 'profile'),
      borrowedCredential: false,
      args: expect.arrayContaining(['--no-session-persistence', '--strict-mcp-config', '{"disableAllHooks":true}']),
    });
    expect(records[1].request.subtype).toBe('initialize');
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

it('lists Ultracode beside the levels of a model that has the level xhigh, from the first version it was measured in', () => {
  const rows = [
    { value: 'opus', displayName: 'Opus', supportsEffort: true, supportedEffortLevels: ['low', 'xhigh', 'max'] },
    { value: 'claude-opus-4-6', displayName: 'Opus 4.6', supportsEffort: true, supportedEffortLevels: ['low', 'max'] },
    { value: 'claude-haiku-4-5', displayName: 'Haiku 4.5' },
  ];
  const listed = (version?: string) =>
    decodeClaudeModels(rows, version).map(({ id, controls }) => [id, ...controls.map((control) => control.id)]);
  const older = [['opus', 'effort'], ['claude-opus-4-6', 'effort'], ['claude-haiku-4-5']];
  expect(listed('2.1.346')).toEqual([['opus', 'effort', 'ultracode'], ...older.slice(1)]);
  expect(listed('2.1.345')).toEqual(older);
  expect(listed()).toEqual(older);
  expect(decodeClaudeModels(rows, '2.1.354')[0]!.controls[1]).toEqual({
    id: 'ultracode',
    label: 'Ultracode',
    role: 'mode',
    values: [
      { id: 'on', label: 'On' },
      { id: 'off', label: 'Off' },
    ],
  });
});

it('hands a launch each control that was chosen, and none that was not', () => {
  const service = createClaudeModelService({ env: {} });
  const catalog: AgentModelCatalog = {
    provider: 'claude',
    cwd: '/workspace',
    observedAt: '2026-12-22T12:00:00.000Z',
    source: { kind: 'native-protocol', freshness: 'unknown' },
    completeness: 'complete',
    customModels: true,
    models: decodeClaudeModels(
      [{ value: 'opus', displayName: 'Opus', supportsEffort: true, supportedEffortLevels: ['low', 'xhigh'] }],
      '2.1.354',
    ),
  };
  const options = (controls?: Record<string, string>) =>
    service.toAgentOptions({ modelId: 'opus', ...(controls ? { controls } : {}) }, catalog);
  expect(options()).toEqual({ model: 'opus' });
  expect(options({ effort: 'low', ultracode: 'on' })).toEqual({ model: 'opus', effort: 'low', ultracode: true });
  // Said too: it may be on in the person's own settings.
  expect(options({ ultracode: 'off' })).toEqual({ model: 'opus', ultracode: false });
});
