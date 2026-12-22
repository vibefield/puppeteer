import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeClaudeSession, stagedSessionMod } from '../test-support/claude-mod.js';
import { stageClaudeSessionMod, supportsClaudeSessionMod } from './session-mod-staging.js';

const endpoint = 'http://127.0.0.1:4242/session-mod/v1';

let root: string;
let directory: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'session-mod-staging-'));
  directory = join(root, 'run.session-mod');
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

const read = (file: string): unknown => JSON.parse(readFileSync(join(directory, file), 'utf8'));

describe('supportsClaudeSessionMod', () => {
  it('takes the oldest version that tells a mod what the session is doing and every later one, and no other word', () => {
    for (const version of ['2.1.346', '2.1.354', '2.2.0', '3.0.0', ' 2.1.346 ', '2.1.354 (Claude Code)'])
      expect(supportsClaudeSessionMod(version), version).toBe(true);
    for (const version of ['2.1.345', '2.1.332', '2.0.999', '1.9.9', '2.1', 'v2.1.354', 'latest', '', undefined])
      expect(supportsClaudeSessionMod(version), String(version)).toBe(false);
  });
});

describe('stageClaudeSessionMod', () => {
  it('has this Claude Code check the folder whole, with the flag the launch will name it by', async () => {
    const run = vi.fn(async (_args: string[]) => {
      expect(read('.claude-plugin/plugin.json')).toMatchObject({ name: 'puppeteer-session' });
      expect(read('hooks/hooks.json')).toEqual({ modules: ['./register.js'] });
      expect(existsSync(join(directory, 'hooks', 'register.js'))).toBe(true);
    });
    await expect(stageClaudeSessionMod({ endpoint, directory, run })).resolves.toBe(true);
    expect(run.mock.calls).toEqual([[['--plugin-dir', directory, 'plugin', 'validate', directory]]]);
    expect(existsSync(directory)).toBe(true);
  });

  it('stages a mod that asks this run’s own endpoint, and nothing else of the run', async () => {
    await stageClaudeSessionMod({ endpoint, directory, run: async () => undefined });
    const asked: string[] = [];
    const claude = new FakeClaudeSession({
      after: (_ms, run) => setImmediate(run),
      fetch: (url) => {
        asked.push(url);
        return new Promise(() => undefined);
      },
    });
    await claude.start(await stagedSessionMod(directory));
    await vi.waitFor(() => expect(asked).toEqual([endpoint]));
    // The one line the launch adds.
    expect(readFileSync(join(directory, 'hooks', 'register.js'), 'utf8').split('\n')[0]).toBe(
      `const SESSION_MOD_ENDPOINT = "${endpoint}";`,
    );
  });

  it('leaves nothing behind where this Claude Code would not start with it', async () => {
    const run = () => Promise.reject(new Error('Command failed: --plugin-dir is disabled by your administrator'));
    await expect(stageClaudeSessionMod({ endpoint, directory, run })).resolves.toBe(false);
    expect(existsSync(directory)).toBe(false);
  });

  it('waits five seconds for the check and no longer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const run = vi.fn(() => new Promise(() => undefined));
    const staged = stageClaudeSessionMod({ endpoint, directory, run });
    await vi.waitFor(() => expect(run).toHaveBeenCalled());
    const settled = vi.fn();
    void staged.then(settled);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(staged).resolves.toBe(false);
    expect(existsSync(directory)).toBe(false);
  });

  it('runs no check for a folder it could not write', async () => {
    writeFileSync(join(root, 'a-file'), '');
    const run = vi.fn(async () => undefined);
    const inAFile = join(root, 'a-file', 'run.session-mod');
    await expect(stageClaudeSessionMod({ endpoint, directory: inAFile, run })).resolves.toBe(false);
    expect(run).not.toHaveBeenCalled();
  });
});
