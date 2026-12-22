#!/usr/bin/env node
/**
 * Mod generation: src/generated/session-mod-source.ts is the text a launch stages for Claude Code to load,
 * transpiled from src/launch/session-mod.ts. Run after editing the mod; its freshness test
 * (src/generated/session-mod-source.test.ts) fails until the result is committed.
 *
 * Usage: node scripts/generate-session-mod-source.mjs
 * Requires node >= 22.18 (type stripping; on older 22.x use
 * `node --experimental-strip-types scripts/generate-session-mod-source.mjs`).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderSessionModSource } from './session-mod-render.ts';

const adapterRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const source = join(adapterRoot, 'src', 'launch', 'session-mod.ts');
const target = join(adapterRoot, 'src', 'generated', 'session-mod-source.ts');

writeFileSync(target, renderSessionModSource(readFileSync(source, 'utf8')));
console.log(`generated ${target}`);
