import { constants } from 'node:fs';
import { access, mkdir, stat } from 'node:fs/promises';
import { delimiter, extname, isAbsolute, join, resolve } from 'node:path';
import { AgentLaunchRefusedError } from '@vibefield/puppeteer-core';
import { inspectOpenCodeVersion, OPENCODE_V2_CANDIDATE_VERSION, resolveOpenCodeExecutable } from '../detection.js';
import { startOpenCodeBackend, type StartOpenCodeBackendOptions } from './backend.js';
import { withoutOpenCodeServerPasswords } from './credentials.js';

/** 2.x shares and migrates the 1.x store by default. Give it its own DB even when the caller picks their usual XDG root. */
export function openCodeV2Environment(dataHome: string) {
  if (typeof dataHome !== 'string' || !isAbsolute(dataHome) || dataHome.includes('\0') || dataHome.length > 8192)
    throw new AgentLaunchRefusedError('INVALID_DATA_HOME', 'OpenCode 2 needs an absolute experimentalV2DataHome');
  return {
    XDG_DATA_HOME: dataHome,
    OPENCODE_DB: join(dataHome, 'puppeteer-opencode-v2.db'),
    OPENCODE_DISABLE_AUTOUPDATE: '1',
  };
}

/** Resolve once using the helper environment. The host's terminal may have a different PATH. */
async function launchExecutable(command: string, cwd: string, env: NodeJS.ProcessEnv) {
  const windows = process.platform === 'win32';
  const explicit = windows ? /[\\/:]/.test(command) : command.includes('/');
  // The Node fixture runner reads its script argument relative to cwd, without a PATH lookup.
  if (/\.(?:mjs|cjs|js)$/iu.test(command)) return resolve(cwd, command);
  const path = windows ? (env.PATH ?? env.Path ?? '') : (env.PATH ?? '/usr/bin:/bin');
  const directories = explicit ? [''] : path.split(delimiter);
  const names = windows ? [...(extname(command) ? [command] : []), command + '.com', command + '.exe'] : [command];
  for (const directory of directories) {
    if (windows && !explicit && !directory) continue;
    for (const name of names) {
      const candidate = resolve(cwd, windows ? directory.replace(/^["']|["']$/g, '') : directory, name);
      try {
        await access(candidate, constants.X_OK);
        if ((await stat(candidate)).isFile()) return candidate;
      } catch {
        // Try the next executable on the session's PATH.
      }
    }
  }
  throw new AgentLaunchRefusedError('EXECUTABLE_UNAVAILABLE', 'Cannot find the OpenCode 2 executable for this session');
}

export async function startOpenCodeV2Backend(options: StartOpenCodeBackendOptions, dataHome: string) {
  options.signal?.throwIfAborted();
  const env = withoutOpenCodeServerPasswords({ ...options.env, ...openCodeV2Environment(dataHome) });
  const effectiveEnv = options.inheritEnvironment === false ? env : { ...process.env, ...env };
  const cwd = resolve(options.cwd ?? process.cwd());
  const executable = await launchExecutable(resolveOpenCodeExecutable(options.executable), cwd, effectiveEnv);
  const reading = await inspectOpenCodeVersion(executable, {
    cwd,
    experimentalV2: true,
    signal: options.signal,
    timeoutMs: options.startupTimeoutMs,
    env: effectiveEnv,
  });
  // The default 1.x inspector identifies 2.x separately, before any command that can open a store.
  if (reading.status !== 'supported' || reading.version !== OPENCODE_V2_CANDIDATE_VERSION) {
    throw new AgentLaunchRefusedError(
      'UNSUPPORTED_RELEASE_LINE',
      `The experimental OpenCode 2 adapter requires opencode v${OPENCODE_V2_CANDIDATE_VERSION}`,
    );
  }
  await mkdir(dataHome, { recursive: true, mode: 0o700 });
  const backend = await startOpenCodeBackend({
    ...options,
    cwd,
    executable,
    env,
    launch: {
      command: ['serve'],
      hostnameFlag: '--hostname',
      portFlag: '--port',
      additional: [],
      readyPrefix: 'server listening on ',
    },
  });
  return { ...backend, executable };
}
