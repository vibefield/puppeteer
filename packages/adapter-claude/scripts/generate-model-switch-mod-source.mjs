#!/usr/bin/env node
/**
 * Mod generation: src/generated/model-switch-mod-source.ts is the text a launch stages for Claude Code to load,
 * transpiled from src/launch/model-switch-mod.ts. Run after editing the mod; its freshness test
 * (src/generated/model-switch-mod-source.test.ts) fails until the result is committed.
 *
 * Usage: node scripts/generate-model-switch-mod-source.mjs
 * Requires node >= 22.18 (type stripping; on older 22.x use
 * `node --experimental-strip-types scripts/generate-model-switch-mod-source.mjs`).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderModelSwitchModSource } from './model-switch-mod-render.ts';

const adapterRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const source = join(adapterRoot, 'src', 'launch', 'model-switch-mod.ts');
const target = join(adapterRoot, 'src', 'generated', 'model-switch-mod-source.ts');

writeFileSync(target, renderModelSwitchModSource(readFileSync(source, 'utf8')));
console.log(`generated ${target}`);
