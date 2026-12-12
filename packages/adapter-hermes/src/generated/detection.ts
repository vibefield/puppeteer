/**
 * Checked runtime projection of
 * Surface `vendors/hermes/groundtruth.json` (hermes@1.0.3).
 * Production code consumes this file; it never imports the ASM.
 */

export const HERMES_SURFACE_VERSION = '1.0.3';
export const HERMES_RELEASE_TAG = '1.0.3';
export const HERMES_DEFAULT_EXECUTABLE = 'hermes';
export const HERMES_EXECUTABLE_ENV = 'PUPPETEER_HERMES_BIN';
export const HERMES_HOME_ENV = 'HERMES_HOME';
export const HERMES_PYTHON_ENV = 'HERMES_PYTHON';
export const HERMES_GATEWAY_URL_ENV = 'HERMES_TUI_GATEWAY_URL';
export const HERMES_VERSION_FLAG = '--version';
export const HERMES_VERSION_PATTERN =
  /^Hermes Agent v(\d+\.\d+\.\d+) \((\d{4}\.\d{1,2}\.\d{1,2})\)(?: · upstream [0-9a-f]{8,12})?$/;

export const HERMES_LAUNCH_FLAGS = {
  tui: '--tui',
  cli: '--cli',
  resume: '--resume',
  continue: '--continue',
  worktree: '--worktree',
  yolo: '--yolo',
  ignoreUserConfig: '--ignore-user-config',
  ignoreRules: '--ignore-rules',
  safeMode: '--safe-mode',
  acp: 'acp',
} as const;
