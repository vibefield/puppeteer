/** Source installs up to 0.21 used a venv. Hermes 1.0's _launchers.py uses
 * shlex.join to exec store Python and passes the checkout in a Python literal.
 * Read the paths only. Never evaluate a wrapper or splice its text into a helper.
 */
export interface HermesSourceInstall {
  python: string;
  checkout: string;
  managed: boolean;
}

const VENV = /(?:^|["'\s])(([^"'\s]+)[/\\]venv[/\\]bin[/\\]python[0-9.]*)(?=["'\s]|$)/mu;
const STORE = /^#!\/bin\/sh\nexec (?:'(\/[^\n]+)'|(\/[\w.@%+,:/=~-]+)) -I -c 'import os, re, sys\n/u;
const ROOT = /^sys\.path\.insert\(0, (['"])(\/[^\\\n]+)\1\)$/mu;

export function hermesSourceInstall(wrapper: string): HermesSourceInstall | undefined {
  if (!wrapper.startsWith('#!')) return undefined;
  const head = wrapper.replaceAll(`'"'"'`, "'");
  const store = STORE.exec(head);
  if (store) {
    const python = store[1] ?? store[2];
    const checkout = ROOT.exec(head)?.[2];
    if (!python || !python.endsWith('/bin/python3') || !checkout) return undefined;
    return { python, checkout, managed: true };
  }
  const venv = VENV.exec(wrapper);
  return venv ? { python: venv[1]!, checkout: venv[2]!, managed: false } : undefined;
}

// Store Python has no packages of its own. Hermes scopes the committed
// dependency generation to a home, even when the checkout is shared. Bind
// the installer's home only while Hermes takes its own lock and lifetime
// lease. Neither the session environment nor the caller's profile changes.
const MANAGED_BOOT = `import os, sys
from pathlib import Path
os.environ.pop("PYTHONHOME", None)
os.environ.pop("PYTHONPATH", None)
sys.path.insert(0, sys.argv[1])
from pm import environments as pm

def _puppeteer_boot(root, *, bootstrap):
    owner = None
    if sys.prefix == sys.base_prefix and pm.named_install_state_dir() is None and pm.committed_venv(root) is None:
        # An isolated HOME also hides the platform default from owning_home_root.
        # The wrapper still names the owner's <home>/tools/.../bin/python3.
        key = pm.install_key(root)
        owner = next((path.parent for path in Path(sys.executable).parents
                      if path.name == "tools" and (path.parent / "installs" / key / "facts.json").is_file()), None)
        owner = owner or pm.owning_home_root(root)
    if owner is None:
        pm.activate_dependencies(root)
        return

    from hermes_constants import set_hermes_home_override, reset_hermes_home_override
    token = set_hermes_home_override(owner)
    lazy = os.environ.get("HERMES_DISABLE_LAZY_INSTALLS")
    try:
        if bootstrap:
            # Import once under the lease's home. A later import from the TUI
            # or gateway must not repeat selection against the empty session.
            os.environ["HERMES_DISABLE_LAZY_INSTALLS"] = "1"
            import hermes_bootstrap
        else:
            pm.activate_dependencies(root)
    finally:
        reset_hermes_home_override(token)
        if lazy is None:
            os.environ.pop("HERMES_DISABLE_LAZY_INSTALLS", None)
        else:
            os.environ["HERMES_DISABLE_LAZY_INSTALLS"] = lazy
`;

// Passive probes do not invoke bootstrap's update/repair path.
export const ACTIVATE_HERMES_DEPENDENCIES =
  MANAGED_BOOT +
  `
_puppeteer_boot(Path(sys.argv[1]), bootstrap=False)
`;

export const START_HERMES_GATEWAY =
  MANAGED_BOOT +
  `
_puppeteer_boot(Path(sys.argv[1]), bootstrap=True)
`;

// Mirror the managed command's CLI entry point with the real TUI arguments.
// All paths and flags travel as argv, never interpolated Python.
export const START_HERMES_TUI =
  MANAGED_BOOT +
  `
_puppeteer_boot(Path(sys.argv.pop(1)), bootstrap=True)
from hermes_cli.main import main
sys.exit(main())
`;
