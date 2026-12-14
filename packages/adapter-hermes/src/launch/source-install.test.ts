import { execFile, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import { prepareHermesTuiSession } from '../driver.js';
import { HermesJsonRpcClient } from '../transport/jsonrpc.js';

// Keep the real gateway process launch, replacing only the server after bootstrap.
vi.mock('../generated/tui-gateway-host.js', () => ({
  TUI_GATEWAY_HOST_SOURCE: `
import signal
from pm.environments import verify_session
verify_session()
signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
print('{"url":"ws://127.0.0.1:9/api/ws"}', flush=True)
signal.pause()
`,
}));

const python = spawnSync('python3', ['-I', '-c', 'import sys; print(sys._base_executable)'], {
  encoding: 'utf8',
}).stdout?.trim();

const files = {
  'hermes_constants.py': `
from contextvars import ContextVar
override = ContextVar("home", default=None)
set_hermes_home_override = override.set
reset_hermes_home_override = override.reset
`,
  'pm/__init__.py': '',
  'pm/environments.py': `
import atexit, os, sys
from pathlib import Path
from hermes_constants import override

def named_install_state_dir(): return None
def owning_home_root(root): return None  # checkout outside the installation home
def install_key(root): return "key"
def committed_venv(root):
    home = override.get() or Path(os.environ["HERMES_HOME"])
    facts = home / "installs" / install_key(root) / "facts.json"
    return facts.parent if facts.is_file() else None

def activate_dependencies(root):
    global lease
    assert sys.prefix == sys.base_prefix
    generation = committed_venv(root)
    if generation is None:
        raise RuntimeError("NoCommittedEnvironment")
    lease = generation / str(os.getpid())
    lease.touch()
    atexit.register(lease.unlink)

def verify_session():
    assert lease.is_file()
    assert override.get() is None
    assert os.environ["HOME"] == os.environ["HERMES_HOME"] == os.environ["SESSION_HOME"]
    assert "HERMES_DISABLE_LAZY_INSTALLS" not in os.environ
`,
  'hermes_bootstrap.py': `
from pathlib import Path
from pm.environments import activate_dependencies
activate_dependencies(Path(__file__).parent)
`,
  'hermes_cli/__init__.py': '',
  'hermes_cli/main.py': `
import sys, hermes_bootstrap
from pm.environments import verify_session
def main():
    verify_session()
    print(" ".join(sys.argv[1:]))
`,
};

it.skipIf(!python || process.platform === 'win32')(
  'leases store dependencies for both gateway and resumed TUI while keeping session data isolated',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'puppeteer-hermes-store-'));
    const checkout = join(root, 'checkout');
    const home = join(root, 'session');
    const owner = join(root, 'install');
    const state = join(owner, 'installs', 'key');
    const interpreter = join(owner, 'tools', 'python', 'bin', 'python3');
    const executable = join(root, 'hermes');
    try {
      for (const [path, source] of Object.entries(files)) {
        await mkdir(dirname(join(checkout, path)), { recursive: true });
        await writeFile(join(checkout, path), source);
      }
      await mkdir(state, { recursive: true });
      await writeFile(join(state, 'facts.json'), '{}');
      await mkdir(dirname(interpreter), { recursive: true });
      await symlink(python!, interpreter);
      await mkdir(home);
      await writeFile(
        executable,
        `#!/bin/sh\nexec '${interpreter}' -I -c 'import os, re, sys\nsys.path.insert(0, "${checkout}")\n' "$@"\n`,
        { mode: 0o755 },
      );

      const client = HermesJsonRpcClient.prototype;
      vi.spyOn(client, 'connect').mockResolvedValue(undefined);
      vi.spyOn(client, 'onFrame').mockImplementation((listener) => {
        listener({ method: 'event', params: { type: 'gateway.ready' } });
        listener({ method: 'event', params: { type: 'session.info' } });
        return () => undefined;
      });
      const request = vi.spyOn(client, 'request').mockResolvedValue({ session_id: 'live', resumed: 'stored' });
      const session = await prepareHermesTuiSession({
        executable,
        cwd: root,
        hermesHome: home,
        resume: 'stored',
        // Homebrew's Python (the macOS runner's python3) rewrites sys.executable to its own opt path unless
        // PYTHONEXECUTABLE is set, which hides the store's tools path that the boot script finds the owner by.
        env: { SESSION_HOME: home, HERMES_HOME: owner, PYTHONEXECUTABLE: interpreter },
        host: { spawnTerminal: vi.fn(), automateTerminal: vi.fn() },
      });
      try {
        expect(request).toHaveBeenCalledWith('session.resume', { session_id: 'stored' });
        const { command, args, env } = session.launch;
        const result = await promisify(execFile)(command, args, { env, cwd: root });
        expect(result.stdout.trim()).toBe('--tui --resume stored');
        expect(await readdir(state)).toHaveLength(2); // facts and the still-running gateway's lease
        expect(await readdir(home)).toEqual([]);
      } finally {
        await session.dispose();
      }
      expect(await readdir(state)).toEqual(['facts.json']);
    } finally {
      vi.restoreAllMocks();
      await rm(root, { recursive: true, force: true });
    }
  },
  15_000,
);
