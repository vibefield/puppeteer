/**
 * Freshness gate (the registry.test.ts pattern): session-mod-source.ts must be byte-identical to a fresh
 * transpile of launch/session-mod.ts. If this fails, run
 * `pnpm --filter @vibefield/puppeteer-adapter-claude generate:session-mod` and commit the result.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CLAUDE_SESSION_MOD_SOURCE } from './session-mod-source.js';
import { renderSessionModModule, renderSessionModSource } from '../../scripts/session-mod-render.js';

const modPath = fileURLToPath(new URL('../launch/session-mod.ts', import.meta.url));
const generatedPath = fileURLToPath(new URL('./session-mod-source.ts', import.meta.url));

describe('generated session mod source', () => {
  it('src/generated/session-mod-source.ts is byte-identical to a fresh transpile of the mod', () => {
    const source = readFileSync(modPath, 'utf8');
    expect(readFileSync(generatedPath, 'utf8')).toBe(renderSessionModSource(source));
    expect(CLAUDE_SESSION_MOD_SOURCE).toBe(renderSessionModModule(source));
  });

  it('is written as Claude Code reads a mod before it runs one', () => {
    // It loads no module whose `register` is not a constant function, or that spells `$` as anything but
    // `$.noun.event(...)` (handing `$` on to a function of the module's own is allowed).
    const [, body] = CLAUDE_SESSION_MOD_SOURCE.split('export const register = (on) => {\n');
    const hooks = [...body!.matchAll(/^ {4}on\('([\w.]+)', (?:\{.+\}, )?(?:async )?\(\$, event, next\) => \{$/gmu)];
    expect(hooks.map(([, event]) => event)).toEqual([
      'session.start',
      'prompt.change',
      'ui.render',
      'session.append',
      'session.append',
      'command.run',
    ]);
    // Not the `$` of a template's `${`, nor the one that ends a regular expression.
    const uses = [...CLAUDE_SESSION_MOD_SOURCE.matchAll(/\$(?![{/])(.{0,24})/gu)].map(([, rest]) => rest);
    expect(uses.length).toBeGreaterThan(0);
    for (const rest of uses) expect(rest).toMatch(/^(?:\.[a-z]+\.[a-z]+\(|[,)])/u);
    // Handed on by a bare name: Claude Code follows it into a function of the module's own, never into a method.
    const own = [...CLAUDE_SESSION_MOD_SOURCE.matchAll(/^(?:async )?function (\w+)\(/gmu)].map(([, name]) => name);
    const handed = [...CLAUDE_SESSION_MOD_SOURCE.matchAll(/(?<!function )\b([\w.]+)\(\$[,)]/gu)].map(
      ([, name]) => name,
    );
    expect(handed.length).toBeGreaterThan(0);
    expect(handed.filter((name) => !own.includes(name))).toEqual([]);
    // Nothing to resolve beside it, and nothing of Node's.
    expect(CLAUDE_SESSION_MOD_SOURCE).not.toMatch(/^import\b|\bimport\(|\brequire\(|\bprocess\b|\bBuffer\b/mu);
  });
});
