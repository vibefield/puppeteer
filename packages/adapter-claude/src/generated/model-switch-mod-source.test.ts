/**
 * Freshness gate (the registry.test.ts pattern): model-switch-mod-source.ts must be byte-identical to a fresh
 * transpile of launch/model-switch-mod.ts. If this fails, run
 * `pnpm --filter @vibefield/puppeteer-adapter-claude generate:model-switch-mod` and commit the result.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CLAUDE_MODEL_SWITCH_MOD_SOURCE } from './model-switch-mod-source.js';
import { renderModelSwitchModModule, renderModelSwitchModSource } from '../../scripts/model-switch-mod-render.js';

const modPath = fileURLToPath(new URL('../launch/model-switch-mod.ts', import.meta.url));
const generatedPath = fileURLToPath(new URL('./model-switch-mod-source.ts', import.meta.url));

describe('generated model-switch mod source', () => {
  it('src/generated/model-switch-mod-source.ts is byte-identical to a fresh transpile of the mod', () => {
    const source = readFileSync(modPath, 'utf8');
    expect(readFileSync(generatedPath, 'utf8')).toBe(renderModelSwitchModSource(source));
    expect(CLAUDE_MODEL_SWITCH_MOD_SOURCE).toBe(renderModelSwitchModModule(source));
  });

  it('is written as Claude Code reads a mod before it runs one', () => {
    // It loads no module whose `register` is not a constant function, or that spells `$` as anything but
    // `$.noun.event(...)` (handing `$` on to a function of the module's own is allowed).
    expect(CLAUDE_MODEL_SWITCH_MOD_SOURCE).toContain(
      "export const register = (on) => {\n    on('session.start', async ($, event, next) => {\n",
    );
    // Not the `$` of a template's `${`, nor the one that ends a regular expression.
    const uses = [...CLAUDE_MODEL_SWITCH_MOD_SOURCE.matchAll(/\$(?![{/])(.{0,24})/gu)].map(([, rest]) => rest);
    expect(uses.length).toBeGreaterThan(0);
    for (const rest of uses) expect(rest).toMatch(/^(?:\.[a-z]+\.[a-z]+\(|[,)])/u);
    // Nothing to resolve beside it, and nothing of Node's.
    expect(CLAUDE_MODEL_SWITCH_MOD_SOURCE).not.toMatch(/^import\b|\bimport\(|\brequire\(|\bprocess\b|\bBuffer\b/mu);
  });
});
