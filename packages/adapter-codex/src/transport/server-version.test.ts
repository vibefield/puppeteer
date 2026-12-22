import { describe, expect, it } from 'vitest';
import { codexServerAtLeast } from './server-version.js';

describe('codexServerAtLeast', () => {
  it.each([
    ['puppeteer-observer/0.126.0 (Mac OS 26.5.0; arm64) unknown (puppeteer-observer; 0.4.17)', true],
    ['codex_cli_rs/0.179.0', true],
    ['codex_cli_rs/1.0.0', true],
    ['codex_cli_rs/0.125.9 (0.179.0)', false],
    ['codex_cli_rs/0.0.0', false],
    ['codex_cli_rs', false],
    ['', false],
  ])('reads the version the server says it is: %s', (userAgent, atLeast) => {
    expect(codexServerAtLeast({ userAgent }, 126)).toBe(atLeast);
  });

  it.each([undefined, null, {}, { userAgent: 126 }])('takes no word for none (%j)', (initialized) => {
    expect(codexServerAtLeast(initialized, 126)).toBe(false);
  });
});
