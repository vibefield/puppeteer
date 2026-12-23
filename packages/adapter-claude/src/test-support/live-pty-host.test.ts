import { spawn } from 'node-pty';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClaudeLivePtyHost, waitFor } from './live-pty-host.js';

// The real one, watched.
vi.mock('node-pty', { spy: true });

const OWN = { HOME: '/live/home', CLAUDE_CONFIG_DIR: '/live/config' };
/** In Claude Code's place: a process that says which folders it was given, and stays. */
const SAYS_ITS_FOLDERS = {
  command: process.execPath,
  args: [
    '-e',
    'console.log(`home=${process.env.HOME} config=${process.env.CLAUDE_CONFIG_DIR};`); setInterval(() => {}, 1_000);',
  ],
  cwd: process.cwd(),
};

let host: ClaudeLivePtyHost;
beforeEach(() => {
  vi.mocked(spawn).mockClear();
  host = new ClaudeLivePtyHost();
});
afterEach(() => host.dispose());

describe('ClaudeLivePtyHost', () => {
  it.each<[string, Record<string, string>]>([
    ['neither', {}],
    ['no HOME', { CLAUDE_CONFIG_DIR: OWN.CLAUDE_CONFIG_DIR }],
    ['an empty HOME', { ...OWN, HOME: '' }],
    ['no CLAUDE_CONFIG_DIR', { HOME: OWN.HOME }],
    ['an empty CLAUDE_CONFIG_DIR', { ...OWN, CLAUDE_CONFIG_DIR: '' }],
  ])("starts nothing with %s: Claude Code would work in the account's own folder", async (_what, env) => {
    await expect(host.spawnTerminal({ ...SAYS_ITS_FOLDERS, env })).rejects.toThrow(
      /^a live Claude is not started without a (?:HOME|CLAUDE_CONFIG_DIR) of its own$/u,
    );
    expect(spawn).not.toHaveBeenCalled();
    expect(host.launches).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('starts a process with both, and those are what it gets', async () => {
    const { runtimeSessionId } = await host.spawnTerminal({ ...SAYS_ITS_FOLDERS, env: OWN });
    await waitFor(() => host.output(runtimeSessionId).includes(';'), 'its folders');
    expect(host.output(runtimeSessionId)).toContain(`home=${OWN.HOME} config=${OWN.CLAUDE_CONFIG_DIR};`);
  });
});
