import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { AgentNativeInvocation, NativeInvocationOption } from '@vibefield/puppeteer-core';
import { buildAntigravityTuiArgs } from '../driver.js';
import { INVOCATION_GRAMMAR, INVOCATION_GRAMMAR_VERSION } from './invocation-grammar.js';
import { normalizeAntigravityNativeInvocation as normalize } from './native-invocation.js';

const invoke = (argv: string[], implementation: AgentNativeInvocation['implementation'] = { kind: 'native' }) =>
  normalize({
    providerId: 'antigravity',
    cwd: '/project',
    argv,
    environment: {},
    implementation,
  });

const matrix: Record<'utility' | 'one-shot' | 'elsewhere' | 'reject', string[][]> & {
  mapped: [string[], Record<string, unknown>][];
} = {
  utility: [
    ['--help'],
    ['--version'],
    ['models'],
    ['mcp', 'list'],
    ['conversations', 'list'],
    ['login'],
    ['logout'],
    ['usage', '--json'],
  ],
  'one-shot': [['-p', 'hi'], ['--print=hi'], ['--prompt', 'hi']],
  elsewhere: [['remote-control', 'start'], ['mic-serve'], ['acp'], ['--remote-agent', '--project', 'id']],
  reject: [
    ['--prompt-interactive', 'hi'],
    ['--continue'],
    ['--log-file', 'foreign.log'],
    ['--conversation', '..'],
    ['--settings', '{}'],
    ['--resume', '../escape'],
    ['-r', 'one', '--conversation', 'two'],
  ],
  mapped: [
    [['--effort=none', '--mode=auto'], { effort: 'none', mode: 'auto' }],
    [['--effort', 'max'], { effort: 'max' }],
    [
      ['--model=example', '--sandbox'],
      {
        model: 'example',
        sandbox: true,
      },
    ],
  ],
};

describe('antigravity strict invocation grammar', () => {
  it('accounts for every public root option in the captured native help, in both directions', () => {
    const help = readFileSync(
      new URL(`./__fixtures__/antigravity-help-${INVOCATION_GRAMMAR_VERSION}.txt`, import.meta.url),
      'utf8',
    );
    const publicNames = new Set<string>();
    for (const line of help.split('\n')) {
      if (!/^  -\S/u.test(line)) continue;
      const column = line.trimStart().split(/\s{2,}/u)[0]!;
      for (const name of column.match(/(?<![A-Za-z])--?[A-Za-z][A-Za-z0-9-]*/gu) ?? []) publicNames.add(name);
    }

    const table = (INVOCATION_GRAMMAR.options as readonly NativeInvocationOption[])
      .filter((row) => !row.hidden)
      .flatMap((row) => row.names);
    expect([...new Set(table)].sort()).toEqual([...publicNames].sort());
    const allNames = INVOCATION_GRAMMAR.options.flatMap((row) => [...row.names]);
    expect(new Set(allNames).size).toBe(allNames.length);
  });

  it('accounts for every public command and alias in the captured native help', () => {
    const help = readFileSync(
      new URL(`./__fixtures__/antigravity-help-${INVOCATION_GRAMMAR_VERSION}.txt`, import.meta.url),
      'utf8',
    );
    const names = new Set<string>();
    const commands = help.split('Available subcommands:')[1]!.split('\n\n')[0]!;
    for (const line of commands.split('\n')) {
      const match = /^  ([a-z][a-z|-]*)\b/u.exec(line);
      if (!match) continue;
      for (const name of match[1]!.split('|')) names.add(name);
      for (const alias of /\[aliases: ([^\]]+)\]/u.exec(line)?.[1]?.split(', ') ?? []) names.add(alias);
    }
    const declared = INVOCATION_GRAMMAR.commands.flatMap((row) => [...row.names]);
    expect([...new Set(declared)].sort()).toEqual([...names].sort());
  });

  for (const kind of ['utility', 'one-shot', 'elsewhere'] as const) {
    it.each(matrix[kind])(`passes through ${kind}: %j`, (...argv) => {
      expect(invoke(argv)).toMatchObject({ status: 'passthrough', kind });
      expect(invoke(argv, { kind: 'imposter', executable: '/imposter', stateRoot: '/scratch' })).toMatchObject({
        status: 'passthrough',
        kind,
      });
    });
  }
  it.each(matrix.reject)('refuses an unpreserved session clause: %j', (...argv) => {
    expect(invoke(argv)).toMatchObject({
      status: 'rejected',
      argument: expect.any(String),
      reason: expect.any(String),
    });
  });
  it.each(['--resume', '-r'])('preserves %s with current mode and effort through launch', (alias) => {
    const result = invoke([alias, 'conversation-1', '--mode', 'auto', '--effort', 'xhigh']);
    expect(result).toMatchObject({ status: 'accepted', resume: 'conversation-1' });
    if (result.status === 'accepted') {
      expect(buildAntigravityTuiArgs({ ...result.options, resume: result.resume })).toEqual([
        '--effort',
        'xhigh',
        '--mode',
        'auto',
        '--conversation',
        'conversation-1',
      ]);
    }
  });
  it('does not invent a version alias', () =>
    expect(invoke(['-v'])).toMatchObject({ status: 'rejected', argument: '-v' }));
  it('does not extend exact entry shortcuts to inline boolean syntax', () => {
    for (const argument of ['--version=true', '--version=false', '--help=true', '--help=false', '-h=true']) {
      expect(invoke([argument])).toMatchObject({ status: 'rejected', argument });
      expect(invoke([argument, '--version'])).toMatchObject({ status: 'passthrough', kind: 'utility' });
    }
  });
  it('accepts a bare native session', () => expect(invoke([]).status).toBe('accepted'));
  it('matches native entry help/version dispatch before argument parsing', () => {
    for (const argv of [
      ['--unknown-future-option', '--help'],
      ['--', '--help'],
      ['--', '--version'],
    ]) {
      expect(invoke(argv)).toMatchObject({ status: 'passthrough', kind: 'utility' });
    }
  });
  it('maps supported aliases and inline values without losing their intent', () => {
    for (const [argv, options] of matrix.mapped) {
      expect(invoke(argv)).toMatchObject({ status: 'accepted', options });
    }
  });
});
