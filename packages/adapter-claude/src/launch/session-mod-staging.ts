/**
 * Puts the session mod (`session-mod.ts`) into one launch: its folder beside the run's settings, and whether
 * this Claude Code would start with it.
 *
 * A launch must never fail because of the mod. Claude Code exits at once on a `--plugin-dir` its organization has
 * barred (`disableSideloadFlags`), and the policy can come from a file, a device profile or Anthropic's servers, which
 * no reader of settings files sees whole. So the same Claude Code is asked, under the launch's own environment and with
 * the same flag, to check the folder and leave: `claude --plugin-dir <folder> plugin validate <folder>` opens no
 * session and sends no request, and all it writes is the first `.claude.json` of a config folder that has none, as any
 * start does. It is asked at every launch, for a policy can arrive between two. Any answer but a clean exit in time is
 * a launch without the mod: a session that offers no switch, and one where a message joins what is half written.
 */
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CLAUDE_SESSION_MOD_SOURCE } from '../generated/session-mod-source.js';

/**
 * The oldest Claude Code the mod has been run in that tells a mod whether the session is idle, which an effort needs
 * (2026-12-21: 2.1.332 does not). An older or unknown one is launched without it.
 */
const OLDEST_CLAUDE_CODE = [2, 1, 346] as const;

export function supportsClaudeSessionMod(providerVersion: string | undefined): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(providerVersion?.trim() ?? '');
  if (!match) return false;
  for (const [index, oldest] of OLDEST_CLAUDE_CODE.entries()) {
    const part = Number(match[index + 1]);
    if (part !== oldest) return part > oldest;
  }
  return true;
}

/** How long the check may hold a launch up. It takes a quarter to half a second. */
const CHECK_TIMEOUT_MS = 5_000;

const PLUGIN = {
  name: 'puppeteer-session',
  version: '1.0.0',
  description:
    'Lets the app that started this session change its model, effort and Ultracode, send it messages and see what fills its context window, without disturbing what is half typed in the prompt.',
  author: { name: 'puppeteer' },
};

export interface StageClaudeSessionModOptions {
  /** The folder to make, the launch's own. */
  directory: string;
  /** Where the mod is to ask. */
  endpoint: string;
  /** Run this launch's Claude Code with these arguments, under the launch's environment; rejects on a failed exit. */
  run(args: string[]): Promise<unknown>;
}

/** Stage the mod and have Claude Code check it: true when the launch may name it, else nothing of it is left behind. */
export async function stageClaudeSessionMod(options: StageClaudeSessionModOptions): Promise<boolean> {
  const { directory, endpoint, run } = options;
  let timer: NodeJS.Timeout | undefined;
  try {
    await mkdir(join(directory, '.claude-plugin'), { recursive: true });
    await mkdir(join(directory, 'hooks'));
    await writeFile(join(directory, '.claude-plugin', 'plugin.json'), JSON.stringify(PLUGIN, null, 2), 'utf8');
    await writeFile(join(directory, 'hooks', 'hooks.json'), JSON.stringify({ modules: ['./register.js'] }), 'utf8');
    await writeFile(
      join(directory, 'hooks', 'register.js'),
      `const SESSION_MOD_ENDPOINT = ${JSON.stringify(endpoint)};\n${CLAUDE_SESSION_MOD_SOURCE}`,
      'utf8',
    );
    await Promise.race([
      run(['--plugin-dir', directory, 'plugin', 'validate', directory]),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('the check took too long')), CHECK_TIMEOUT_MS);
      }),
    ]);
    return true;
  } catch {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    return false;
  } finally {
    clearTimeout(timer);
  }
}
