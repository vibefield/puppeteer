import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isAgentLaunchRefusedError } from '@vibefield/puppeteer-core';
import {
  ClaudeHooksOffError,
  cleanupClaudeSession,
  hasClaudeOtelExporterConflict,
  locateClaudeTranscript,
  prepareClaudeSession,
  statusLineForwarderCommand,
  type PreparedClaudeSession,
} from './prepare.js';
import { generateHookSettings } from './settings.js';
import { getHookSpec } from '../generated/registry.js';
import { readClaudeInvocation } from './invocation-grammar.js';
import { normalizeClaudeNativeInvocation } from './native-invocation.js';
import { createHookBridge } from '../observation/hook-bridge.js';
import { prepareClaudeTuiSession } from '../driver.js';

// Windows starts PowerShell as well as Node; cold startup on hosted runners can exceed the usual test budget.
const statusLineTestTimeout = process.platform === 'win32' ? 45_000 : 10_000;

function runStatusLine(command: string, input: string, env: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, { shell: true, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += String(chunk)));
    child.stderr.on('data', (chunk) => (stderr += String(chunk)));
    child.once('error', reject);
    child.once('close', (code) => (code === 0 ? resolve(stdout) : reject(new Error(stderr || `exit ${code}`))));
    child.stdin.end(input);
  });
}

function runExecutable(command: string, args: string[], input: string, env: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      shell: false,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += String(chunk)));
    child.stderr.on('data', (chunk) => (stderr += String(chunk)));
    child.once('error', reject);
    child.once('close', (code) => (code === 0 ? resolve(stdout) : reject(new Error(stderr || `exit ${code}`))));
    child.stdin.end(input);
  });
}

const BASE = {
  cwd: '/work/repo',
  endpoint: 'http://127.0.0.1:4100/hooks',
  tokenEnvVar: 'PUPPETEER_HOOK_TOKEN',
  token: 'super-secret-token-value',
  // An empty home: no test reads the machine's own user settings layer.
  home: mkdtempSync(join(tmpdir(), 'prepare-home-')),
};

const prepared: PreparedClaudeSession[] = [];
const prepare = async (over: Partial<Parameters<typeof prepareClaudeSession>[0]> = {}) => {
  const p = await prepareClaudeSession({ ...BASE, ...over });
  prepared.push(p);
  return p;
};

afterEach(async () => {
  await Promise.all(prepared.splice(0).map(cleanupClaudeSession));
});

describe('prepareClaudeSession', () => {
  it('generates a UUID session id when none is supplied and keys the file by it', async () => {
    const p = await prepare();
    expect(p.sessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    expect(p.settingsPath).toContain(p.sessionId);
    expect(p.args).toEqual(expect.arrayContaining(['--session-id', p.sessionId]));
  });

  it('reuses a caller-supplied native correlation id', async () => {
    const p = await prepare({ sessionId: 'fixed-session-id' });
    expect(p.sessionId).toBe('fixed-session-id');
  });

  it('round-trips: file exists and parses to the generated settings; cleanup removes it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prepare-test-'));
    const p = await prepare({ settingsDir: dir });
    expect(existsSync(p.settingsPath)).toBe(true);
    expect(existsSync(p.forwarderPath!)).toBe(true);
    const onDisk = JSON.parse(readFileSync(p.settingsPath, 'utf8'));
    // A test run is a real Node: its own executable runs the staged forwarder.
    expect(onDisk).toEqual(
      generateHookSettings({
        endpoint: BASE.endpoint,
        tokenEnvVar: BASE.tokenEnvVar,
        forwarder: { command: process.execPath, args: [p.forwarderPath!] },
      }),
    );

    await cleanupClaudeSession(p);
    expect(existsSync(p.settingsPath)).toBe(false);
  });

  it('mkdtemp path: owns and cleans the created directory', async () => {
    const p = await prepareClaudeSession(BASE);
    const dir = join(p.settingsPath, '..');
    expect(existsSync(dir)).toBe(true);
    await cleanupClaudeSession(p);
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(p.settingsPath)).toBe(false);
  });

  it('a caller-supplied settingsDir is not scheduled for removal', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prepare-keep-'));
    const p = await prepare({ settingsDir: dir });
    expect(p.filesToCleanup).toEqual([p.settingsPath, p.forwarderPath]);
    await cleanupClaudeSession(p);
    expect(existsSync(dir)).toBe(true); // caller's dir survives
  });

  it('SECURITY: token value never lands on disk, only in env', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prepare-sec-'));
    const p = await prepare({ settingsDir: dir });
    const text = readFileSync(p.settingsPath, 'utf8');
    expect(text).not.toContain(BASE.token);
    expect(text).toContain('$PUPPETEER_HOOK_TOKEN');
    expect(readFileSync(p.forwarderPath!, 'utf8')).not.toContain(BASE.token);
    expect(p.env).toEqual({ PUPPETEER_HOOK_TOKEN: BASE.token });
  });

  it('configures only authenticated OTLP logs and detects caller-owned exporters', async () => {
    const p = await prepare({ otelLogsEndpoint: 'http://127.0.0.1:4100/v1/logs' });
    expect(p.env).toMatchObject({
      CLAUDE_CODE_ENABLE_TELEMETRY: '1',
      OTEL_LOGS_EXPORTER: 'otlp',
      OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
      OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: 'http://127.0.0.1:4100/v1/logs',
      OTEL_EXPORTER_OTLP_LOGS_HEADERS: `Authorization=Bearer%20${BASE.token}`,
      OTEL_LOGS_EXPORT_INTERVAL: '1000',
    });
    expect(p.env).not.toHaveProperty('OTEL_METRICS_EXPORTER');
    expect(p.env).not.toHaveProperty('OTEL_TRACES_EXPORTER');
    expect(readFileSync(p.settingsPath, 'utf8')).not.toContain(BASE.token);
    expect(hasClaudeOtelExporterConflict({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318' })).toBe(true);
    expect(hasClaudeOtelExporterConflict({ OTEL_EXPORTER_OTLP_PROTOCOL: 'grpc' })).toBe(true);
    expect(hasClaudeOtelExporterConflict({ OTEL_EXPORTER_OTLP_LOGS_COMPRESSION: 'gzip' })).toBe(true);
    expect(hasClaudeOtelExporterConflict({ OTEL_LOGS_EXPORT_INTERVAL: '5000' })).toBe(true);
    expect(hasClaudeOtelExporterConflict({ CLAUDE_CODE_ENABLE_TELEMETRY: '1' })).toBe(false);
  });

  it('posts command-only hooks through the staged forwarder', async () => {
    const received: Record<string, unknown>[] = [];
    const bridge = createHookBridge({
      token: BASE.token,
      allowSession: () => true,
    });
    await bridge.start();
    bridge.onEvent((envelope) => received.push(envelope.body));
    try {
      const p = await prepare({ endpoint: bridge.endpoint() });
      const settings = JSON.parse(readFileSync(p.settingsPath, 'utf8')) as {
        hooks: Record<string, Array<{ hooks: Array<{ command: string; args: string[] }> }>>;
      };
      const payload = JSON.stringify({
        session_id: p.sessionId,
        transcript_path: '/workspace/transcript.jsonl',
        cwd: '/workspace',
        hook_event_name: 'SessionStart',
        source: 'startup',
      });
      const handler = settings.hooks.SessionStart![0]!.hooks[0]!;
      await expect(runExecutable(handler.command, handler.args, payload, p.env)).resolves.toBe('');
      expect(received).toEqual([JSON.parse(payload)]);
    } finally {
      await bridge.dispose();
    }
  });

  it('keeps a start no bridge took in a spool beside the settings, when asked, and cleans it with the launch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prepare-spool-'));
    try {
      // nothing listens on port 1: the bridge is down, as it is while its host is
      const p = await prepare({ settingsDir: dir, endpoint: 'http://127.0.0.1:1/hooks', hookSpool: true });
      const hookSpool = join(dir, `${p.sessionId}.hook-spool.jsonl`);
      expect(p.hookSpool).toBe(hookSpool);
      expect(p.filesToCleanup).toContain(hookSpool);
      // written only when a start reaches no bridge
      expect(existsSync(hookSpool)).toBe(false);
      const settings = JSON.parse(readFileSync(p.settingsPath, 'utf8')) as {
        hooks: Record<string, Array<{ hooks: Array<{ type: string; command: string; args: string[] }> }>>;
      };
      const handler = settings.hooks.SessionStart![0]!.hooks[0]!;
      expect(handler.args.slice(-5)).toEqual([
        'claude.hook.v2',
        'http://127.0.0.1:1/hooks',
        BASE.tokenEnvVar,
        String(getHookSpec('SessionStart')!.timeoutSec * 1000),
        hookSpool,
      ]);
      const start = {
        session_id: 'after-clear',
        transcript_path: '/workspace/after-clear.jsonl',
        cwd: '/workspace',
        hook_event_name: 'SessionStart',
        source: 'clear',
      };
      await expect(runExecutable(handler.command, handler.args, JSON.stringify(start), p.env)).rejects.toThrow();
      const kept = JSON.parse(readFileSync(hookSpool, 'utf8')) as Record<string, unknown>;
      expect(kept).toMatchObject({ v: 1, hook_event_name: 'SessionStart', session_id: 'after-clear', source: 'clear' });
      expect(readFileSync(hookSpool, 'utf8')).not.toContain(BASE.token);
      await cleanupClaudeSession(p);
      expect(existsSync(hookSpool)).toBe(false);
      // without the ask, the hooks keep the word that keeps nothing
      const plain = await prepare({ settingsDir: dir });
      expect(plain.hookSpool).toBeUndefined();
      expect(readFileSync(plain.settingsPath, 'utf8')).not.toContain('hook-spool');
      expect(readFileSync(plain.settingsPath, 'utf8')).toContain('claude.hook.v1');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('builds a native-interactive command and NEVER structured print flags', async () => {
    const p = await prepare({
      executable: '/opt/claude',
      title: 'my session',
      model: 'claude-fable-5',
      effort: 'high',
      settingSources: ['project', 'local'],
      permissionMode: 'plan',
    });
    expect(p.command).toBe('/opt/claude');
    expect(p.args).toEqual([
      '--session-id',
      p.sessionId,
      '--name',
      'my session',
      '--model',
      'claude-fable-5',
      '--effort',
      'high',
      '--setting-sources',
      'project,local',
      '--settings',
      p.settingsPath,
      '--permission-mode',
      'plan',
    ]);
    for (const forbidden of ['-p', '--print', '--output-format', '--input-format']) {
      expect(p.args).not.toContain(forbidden);
    }
  });

  it('carries Ultracode in the settings of the launch, where the session can read it, also when a flag asks for it', async () => {
    const asked = async (options: { ultracode?: boolean; effort?: string }) => {
      const { settingsPath } = await prepare(options);
      return (JSON.parse(readFileSync(settingsPath, 'utf8')) as { ultracode?: boolean }).ultracode;
    };
    expect(await asked({})).toBeUndefined();
    expect(await asked({ ultracode: true, effort: 'low' })).toBe(true);
    expect(await asked({ ultracode: false })).toBe(false);
    expect(await asked({ effort: 'ultracode' })).toBe(true);
  });

  it('does not delegate status lines from native settings sources excluded by the launch', async () => {
    const root = mkdtempSync(join(tmpdir(), 'prepare-setting-sources-'));
    const project = join(root, 'project');
    mkdirSync(join(project, '.claude'), { recursive: true });
    writeFileSync(
      join(project, '.claude', 'settings.json'),
      JSON.stringify({ statusLine: { type: 'command', command: 'project-line' } }),
    );
    writeFileSync(
      join(project, '.claude', 'settings.local.json'),
      JSON.stringify({ statusLine: { type: 'command', command: 'excluded-local-line' } }),
    );
    try {
      const p = await prepare({
        cwd: project,
        settingSources: ['project'],
        statusLineEndpoint: 'http://127.0.0.1:1/statusline',
      });
      expect(p.args).toEqual(expect.arrayContaining(['--setting-sources', 'project']));
      expect(p.env.PUPPETEER_STATUSLINE_DELEGATE).toBe('project-line');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('resolves and preserves an explicit Claude config directory for user status delegation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'prepare-config-dir-'));
    const configDir = join(root, 'claude-work');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      join(configDir, 'settings.json'),
      JSON.stringify({ statusLine: { type: 'command', command: 'relocated-user-line' } }),
    );
    try {
      const p = await prepare({
        cwd: root,
        configDir: 'claude-work',
        settingSources: ['user'],
        statusLineEndpoint: 'http://127.0.0.1:1/statusline',
      });
      expect(p.env.CLAUDE_CONFIG_DIR).toBe(configDir);
      expect(p.env.PUPPETEER_STATUSLINE_DELEGATE).toBe('relocated-user-line');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects an empty explicit setting source list before creating launch files', async () => {
    const root = mkdtempSync(join(tmpdir(), 'prepare-empty-setting-sources-'));
    try {
      await expect(prepare({ settingsDir: root, settingSources: [] })).rejects.toThrow(
        'must contain at least one source',
      );
      expect(readdirSync(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('defaults command to claude and permission-mode to default; omits --name without a title', async () => {
    const p = await prepare();
    expect(p.command).toBe('claude');
    expect(p.args).toContain('--permission-mode');
    expect(p.args[p.args.indexOf('--permission-mode') + 1]).toBe('default');
    expect(p.args).not.toContain('--name');
  });

  describe('a typed launch', () => {
    /** The recipe for a typed `claude <argv>`, as the provider hands the adapter's options on. */
    async function typedLaunch(argv: string[]) {
      const resolution = normalizeClaudeNativeInvocation({
        providerId: 'claude',
        cwd: BASE.cwd,
        argv,
        environment: {},
        implementation: { kind: 'native' },
      });
      if (resolution.status !== 'accepted') throw new Error(`not accepted: ${JSON.stringify(resolution)}`);
      const options = resolution.options!;
      return prepare({
        ...(resolution.resume === undefined ? {} : { resume: resolution.resume }),
        resumeInvocation: options.resumeInvocation,
        title: options.title,
        model: options.model,
        permissionMode: options.permissionMode ?? null,
        carriedArgs: options.carriedArgs,
        prompt: options.prompt,
      });
    }

    /** Where the person's part of the recipe starts: after the managed launch's own flags. */
    function personPart(args: string[]): string[] {
      const settings = args.indexOf('--settings');
      const mode = args[settings + 2] === '--permission-mode' ? 2 : 0;
      return args.slice(settings + 2 + mode);
    }

    it('puts the managed flags first, the carried arguments next in the person’s order, the prompt last after `--`', async () => {
      const p = await typedLaunch(['fix the bug', '--add-dir', '../lib', '../docs', '--verbose', '--model', 'opus']);
      expect(p.args).toEqual([
        '--session-id',
        p.sessionId,
        '--model',
        'opus',
        '--settings',
        p.settingsPath,
        '--add-dir',
        '../lib',
        '../docs',
        '--verbose',
        '--',
        'fix the bug',
      ]);
    });

    it('a trailing variadic of the person’s takes no managed flag, and the prompt stays the prompt', async () => {
      const p = await typedLaunch(['fix it', '--add-dir', 'a', 'b']);
      expect(p.args.slice(-5)).toEqual(['--add-dir', 'a', 'b', '--', 'fix it']);
      // Every managed flag comes before the person's first argument.
      for (const flag of ['--session-id', '--settings'])
        expect(p.args.indexOf(flag)).toBeLessThan(p.args.indexOf('--add-dir'));
      // Read back, the person's part means what was typed: two directories and a prompt.
      expect(readClaudeInvocation(personPart(p.args))).toMatchObject({
        status: 'accepted',
        carriedArgs: ['--add-dir', 'a', 'b'],
        prompt: ['fix it'],
      });
    });

    it('a managed flag’s value is never read as the prompt: a resume picker is followed by a flag, the prompt by `--`', async () => {
      const p = await typedLaunch(['-r', '--', 'where were we']);
      expect(p.args[0]).toBe('-r');
      expect(p.args[1]!.startsWith('-')).toBe(true);
      expect(p.args.slice(-2)).toEqual(['--', 'where were we']);
      expect(readClaudeInvocation(p.args.slice(-2))).toMatchObject({ status: 'accepted', prompt: ['where were we'] });
    });

    it('a prompt that looks like a flag stays a prompt', async () => {
      const p = await typedLaunch(['--', '--help']);
      expect(p.args.slice(-2)).toEqual(['--', '--help']);
      expect(readClaudeInvocation(personPart(p.args))).toMatchObject({ status: 'accepted', prompt: ['--help'] });
    });

    it('says each thing once: no permission mode of its own, one --name, the person’s mode when given', async () => {
      const bare = await typedLaunch([]);
      expect(bare.args).toEqual(['--session-id', bare.sessionId, '--settings', bare.settingsPath]);
      const skip = await typedLaunch(['--dangerously-skip-permissions']);
      expect(skip.args).not.toContain('--permission-mode');
      expect(skip.args.filter((argument) => argument === '--dangerously-skip-permissions')).toHaveLength(1);
      const both = await typedLaunch(['--permission-mode', 'plan', '--dangerously-skip-permissions']);
      expect(both.args.filter((argument) => argument === '--permission-mode')).toHaveLength(1);
      expect(both.args[both.args.indexOf('--permission-mode') + 1]).toBe('plan');
      expect(both.args).toContain('--dangerously-skip-permissions');
      const named = await typedLaunch(['-n', 'mine']);
      expect(named.args.filter((argument) => argument === '--name' || argument === '-n')).toEqual(['--name']);
      expect(named.args[named.args.indexOf('--name') + 1]).toBe('mine');
    });

    it('a host’s own spawn keeps its default permission mode', async () => {
      const p = await prepare({ carriedArgs: undefined, prompt: undefined });
      expect(p.args.slice(-2)).toEqual(['--permission-mode', 'default']);
    });
  });

  describe('the person’s hook switches', () => {
    type Layers = { user?: object; project?: object; local?: object };
    /** A home and a project holding the person's settings layers; the launch reads them from there. */
    function person(layers: Layers): { home: string; cwd: string; settingsDir: string } {
      const root = mkdtempSync(join(tmpdir(), 'prepare-switches-'));
      const home = join(root, 'home');
      const cwd = join(root, 'project');
      mkdirSync(join(home, '.claude'), { recursive: true });
      mkdirSync(join(cwd, '.claude'), { recursive: true });
      if (layers.user) writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify(layers.user));
      if (layers.project) writeFileSync(join(cwd, '.claude', 'settings.json'), JSON.stringify(layers.project));
      if (layers.local) writeFileSync(join(cwd, '.claude', 'settings.local.json'), JSON.stringify(layers.local));
      const settingsDir = join(root, 'launch');
      mkdirSync(settingsDir);
      return { home, cwd, settingsDir };
    }
    const settingsOf = (p: PreparedClaudeSession) => JSON.parse(readFileSync(p.settingsPath, 'utf8'));
    const hooksOff = { disableAllHooks: true };

    it('refuses a typed launch whose user, project or local settings switch every hook off, writing nothing', async () => {
      for (const layer of ['user', 'project', 'local'] as const) {
        const where = person({ [layer]: hooksOff });
        const refusal = prepare({ ...where, refuseHooksOff: true });
        await expect(refusal, layer).rejects.toBeInstanceOf(ClaudeHooksOffError);
        await expect(refusal, layer).rejects.toMatchObject({
          code: 'CLAUDE_HOOKS_OFF',
          source: layer,
          message: `your ${layer} settings turn hooks off (disableAllHooks), and a managed session is observed through hooks`,
        });
        // The adapter's own refusal: the runtime carries this sentence and code to the person.
        await expect(refusal, layer).rejects.toSatisfy(isAgentLaunchRefusedError);
        expect(readdirSync(where.settingsDir), layer).toEqual([]);
      }
    });

    it('launches when the switch is off, absent, overruled by a later layer, or in a layer the launch does not read', async () => {
      for (const [label, layers, over] of [
        ['off', { user: { disableAllHooks: false } }, {}],
        ['absent', { user: { theme: 'dark' } }, {}],
        ['a later layer', { user: hooksOff, local: { disableAllHooks: false } }, {}],
        ['--setting-sources', { user: hooksOff }, { settingSources: ['project', 'local'] as const }],
        ['--restricted', { user: hooksOff, project: hooksOff }, { readsNoSettingsFiles: true }],
        ['the imposter', { user: hooksOff }, { env: { PUPPETEER_IMPOSTER_HOME: '/tmp/imposter-home' } }],
      ] as const) {
        // Typed, and as a host's own spawn: with hooks on, both launch as they always have.
        for (const refusing of [{ refuseHooksOff: true }, {}]) {
          const where = person(layers);
          await expect(prepare({ ...where, ...over, ...refusing }), label).resolves.toBeDefined();
        }
      }
    });

    it('refuses a host’s own spawn too, writing nothing: its host could not observe it', async () => {
      for (const layer of ['user', 'project', 'local'] as const) {
        const where = person({ [layer]: hooksOff });
        await expect(prepare(where), layer).rejects.toMatchObject({
          name: 'ClaudeHooksOffError',
          code: 'CLAUDE_HOOKS_OFF',
          source: layer,
        });
        expect(readdirSync(where.settingsDir), layer).toEqual([]);
      }
      // A caller that opts out launches it anyway, as every host's own spawn did before.
      await expect(prepare({ ...person({ user: hooksOff }), refuseHooksOff: false })).resolves.toBeDefined();
    });

    it('restates a person’s allow-lists with the bridge’s entry added, keeping every entry of theirs', async () => {
      const where = person({
        user: { allowedHttpHookUrls: ['https://user.invalid/*'], httpHookAllowedEnvVars: ['USER_TOKEN'] },
        local: { allowedHttpHookUrls: ['https://local.invalid/*'] },
      });
      const p = await prepare(where);
      expect(settingsOf(p)).toMatchObject({
        // The layer in force for each list: local's URLs, the user's variables.
        allowedHttpHookUrls: ['https://local.invalid/*', 'http://127.0.0.1:4100/*'],
        httpHookAllowedEnvVars: ['USER_TOKEN', 'PUPPETEER_HOOK_TOKEN'],
      });
      const empty = await prepare(person({ project: { httpHookAllowedEnvVars: [] } }));
      expect(settingsOf(empty).httpHookAllowedEnvVars).toEqual(['PUPPETEER_HOOK_TOKEN']);
      expect(settingsOf(empty)).not.toHaveProperty('allowedHttpHookUrls');
    });

    it('writes no allow-list of its own where the person has none: that would restrict their hooks', async () => {
      const p = await prepare(person({ user: { theme: 'dark' } }));
      expect(settingsOf(p)).not.toHaveProperty('allowedHttpHookUrls');
      expect(settingsOf(p)).not.toHaveProperty('httpHookAllowedEnvVars');
      const restricted = await prepare({
        ...person({ user: { allowedHttpHookUrls: ['https://user.invalid/*'] } }),
        readsNoSettingsFiles: true,
      });
      expect(settingsOf(restricted)).not.toHaveProperty('allowedHttpHookUrls');
    });
  });

  /** A config root holding one conversation, the way Claude lays its projects out. */
  function conversationRoot(resumeId: string): string {
    const root = mkdtempSync(join(tmpdir(), 'prepare-resume-'));
    const project = join(root, 'projects', '-work-repo');
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, `${resumeId}.jsonl`), '');
    return root;
  }

  it('resume uses --resume with the resumed id and NEVER --session-id (mutually exclusive)', async () => {
    const resumeId = '64a61b19-f4d8-4f96-ba56-07024b470813';
    const p = await prepare({ resume: resumeId, configDir: conversationRoot(resumeId) });
    expect(p.sessionId).toBe(resumeId); // join contract preserved: same id
    expect(p.args).toContain('--resume');
    expect(p.args[p.args.indexOf('--resume') + 1]).toBe(resumeId);
    expect(p.args).not.toContain('--session-id');
    // Settings still attach on resume (the hook bridge follows a resumed session).
    expect(p.args).toContain('--settings');
  });

  it('refuses to resume a conversation that is not on disk, before anything is launched', async () => {
    const resumeId = '64a61b19-f4d8-4f96-ba56-07024b470814';
    const root = mkdtempSync(join(tmpdir(), 'prepare-resume-missing-'));
    mkdirSync(join(root, 'projects', '-elsewhere'), { recursive: true });
    await expect(prepare({ resume: resumeId, configDir: root })).rejects.toMatchObject({
      name: 'ClaudeConversationMissingError',
      code: 'CLAUDE_CONVERSATION_MISSING',
      sessionId: resumeId,
    });
    // Not a refusal whose words reach a person: its message names the config root, text for logs.
    await expect(prepare({ resume: resumeId, configDir: root })).rejects.toSatisfy(
      (error: unknown) => !isAgentLaunchRefusedError(error),
    );
    // The imposter keeps the same layout under its own state root.
    const imposterRoot = conversationRoot(resumeId);
    const p = await prepare({ resume: resumeId, env: { PUPPETEER_IMPOSTER_HOME: imposterRoot } });
    expect(p.args).toContain('--resume');
  });

  it('finds a conversation by an id that is a bare name, and never by an id that names a path', () => {
    const id = '64a61b19-f4d8-4f96-ba56-07024b470816';
    const root = conversationRoot(id);
    try {
      expect(locateClaudeTranscript(id, root)).toBe(join(root, 'projects', '-work-repo', `${id}.jsonl`));
      // a file beside the projects folder, named as a conversation is: what a hook's or a spool's id must never reach
      writeFileSync(join(root, 'outside.jsonl'), '');
      for (const sessionId of ['../../outside', `../-work-repo/${id}`, '..\\..\\outside', '..']) {
        expect(locateClaudeTranscript(sessionId, root), sessionId).toBeUndefined();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('finds a resume under the launch environment’s CLAUDE_CONFIG_DIR, the root an attach reads', async () => {
    const resumeId = '64a61b19-f4d8-4f96-ba56-07024b470815';
    const root = conversationRoot(resumeId);
    // only the launch environment names the root: no explicit configDir, and nothing in this process
    vi.stubEnv('CLAUDE_CONFIG_DIR', undefined);
    try {
      const p = await prepare({ resume: resumeId, env: { CLAUDE_CONFIG_DIR: root } });
      expect(p.args[p.args.indexOf('--resume') + 1]).toBe(resumeId);
      // the process is launched on the root the conversation was found under
      expect(p.env.CLAUDE_CONFIG_DIR).toBe(root);
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('preserves a native resume picker invocation without forcing --session-id', async () => {
    const p = await prepare({ resumeInvocation: ['--resume'] });
    expect(p.args[0]).toBe('--resume');
    expect(p.args).not.toContain('--session-id');
    expect(p.args).toEqual(expect.arrayContaining(['--settings', p.settingsPath]));
  });

  it('runs a script executable under this process’s runner (the Imposter bin, shims)', async () => {
    const p = await prepare({ executable: '/abs/path/bin.mjs' });
    expect(p.command).toBe(process.execPath);
    expect(p.args[0]).toBe('/abs/path/bin.mjs');
    expect(p.args).toContain('--session-id');
    // Binary executables pass through untouched.
    const binary = await prepare({ executable: '/usr/local/bin/claude' });
    expect(binary.command).toBe('/usr/local/bin/claude');
    expect(binary.args[0]).toBe('--session-id');
  });

  it('under Electron, script recipes resolve a real node from PATH (electron-as-node only as fallback)', async () => {
    process.versions.electron = '43.1.0';
    try {
      const p = await prepare({ executable: '/abs/path/bin.mjs' });
      // A dev machine running this repo has node on PATH, so it wins.
      expect(p.command.toLowerCase()).toContain('node');
      expect(p.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
      expect(p.args[0]).toBe('/abs/path/bin.mjs');
    } finally {
      delete process.versions.electron;
    }
  });

  describe('the forwarder a launch’s hooks and status lines run', () => {
    /** A host that lends a runtime: a single executable in its forwarder role, say. */
    const LENT = { command: '/opt/Host/host-executable', args: ['--host-role=agent-forwarder'] };
    const RUNNER = { command: '/opt/runner/node', args: ['--no-warnings'], env: { RUNNER_SWITCH: '1' } };
    const hookTimeoutSec = getHookSpec('SessionStart')!.timeoutSec;
    const statusLines = {
      statusLineEndpoint: 'http://127.0.0.1:4100/statusline',
      subagentStatusLineEndpoint: 'http://127.0.0.1:4100/subagent-statusline',
      existingStatusLine: null,
      existingSubagentStatusLine: null,
    };
    const settingsOf = (p: PreparedClaudeSession) =>
      JSON.parse(readFileSync(p.settingsPath, 'utf8')) as {
        hooks: Record<string, Array<{ hooks: Array<Record<string, unknown>> }>>;
        statusLine: { command: string };
        subagentStatusLine: { command: string };
      };

    it('refuses a launch nothing here can run a forwarder for, before anything is written', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'prepare-no-runner-'));
      // A single executable with no runtime lent: it would run the staged forwarder as itself.
      const refusal = prepare({ settingsDir: dir, scriptRunner: null, ...statusLines });
      await expect(refusal).rejects.toMatchObject({ code: 'FORWARDER_RUNTIME_UNAVAILABLE' });
      await expect(refusal).rejects.toSatisfy(isAgentLaunchRefusedError);
      expect(readdirSync(dir)).toEqual([]);
    });

    it('runs the host’s lent runtime with each word and stages nothing', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'prepare-lent-'));
      // A host that lends a runtime needs no runner here.
      const p = await prepare({ settingsDir: dir, forwarderRuntime: LENT, scriptRunner: null, ...statusLines });
      const settings = settingsOf(p);
      expect(settings.hooks.SessionStart![0]!.hooks[0]).toEqual({
        type: 'command',
        command: LENT.command,
        args: [...LENT.args, 'claude.hook.v1', BASE.endpoint, BASE.tokenEnvVar, String(hookTimeoutSec * 1000)],
        timeout: hookTimeoutSec,
      });
      expect(settings.statusLine.command).toBe(
        statusLineForwarderCommand(LENT.command, [...LENT.args, 'claude.statusline.v1']),
      );
      expect(settings.subagentStatusLine.command).toBe(
        statusLineForwarderCommand(LENT.command, [...LENT.args, 'claude.statusline.v1', 'subagent']),
      );
      expect(p.forwarderPath).toBeUndefined();
      expect(readdirSync(dir)).toEqual([basename(p.settingsPath)]);
      expect(p.filesToCleanup).toEqual([p.settingsPath]);
      expect(p.env).not.toHaveProperty('ELECTRON_RUN_AS_NODE');
    });

    it('stages one forwarder that the hooks and both status lines run under this process’s runner', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'prepare-runner-'));
      const p = await prepare({ settingsDir: dir, scriptRunner: RUNNER, ...statusLines });
      const forwarderPath = join(dir, `${p.sessionId}.forwarder.mjs`);
      expect(p.forwarderPath).toBe(forwarderPath);
      expect(readdirSync(dir).sort()).toEqual([`${p.sessionId}.forwarder.mjs`, `${p.sessionId}.settings.json`].sort());
      expect(readFileSync(forwarderPath, 'utf8')).toContain('claude.statusline.v1');
      expect(readFileSync(forwarderPath, 'utf8')).not.toContain(BASE.token);
      const settings = settingsOf(p);
      expect(settings.hooks.SessionStart![0]!.hooks[0]).toMatchObject({
        command: RUNNER.command,
        args: [
          ...RUNNER.args,
          forwarderPath,
          'claude.hook.v1',
          BASE.endpoint,
          BASE.tokenEnvVar,
          String(hookTimeoutSec * 1000),
        ],
      });
      expect(settings.statusLine.command).toBe(
        statusLineForwarderCommand(RUNNER.command, [...RUNNER.args, forwarderPath, 'claude.statusline.v1']),
      );
      expect(settings.subagentStatusLine.command).toBe(
        statusLineForwarderCommand(RUNNER.command, [...RUNNER.args, forwarderPath, 'claude.statusline.v1', 'subagent']),
      );
      expect(p.env.RUNNER_SWITCH).toBe('1');
      expect(p.filesToCleanup).toEqual([p.settingsPath, forwarderPath]);

      // A script executable runs under the same runner.
      const script = await prepare({ executable: '/abs/path/bin.mjs', scriptRunner: RUNNER });
      expect(script.command).toBe(RUNNER.command);
      expect(script.args.slice(0, 3)).toEqual(['--no-warnings', '/abs/path/bin.mjs', '--session-id']);
    });

    it('refuses a script executable nothing here can run, even when the host lends a forwarder', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'prepare-script-no-runner-'));
      const refusal = prepare({
        settingsDir: dir,
        executable: '/abs/path/bin.mjs',
        forwarderRuntime: LENT,
        scriptRunner: null,
      });
      await expect(refusal).rejects.toMatchObject({ code: 'SCRIPT_RUNNER_UNAVAILABLE' });
      await expect(refusal).rejects.toSatisfy(isAgentLaunchRefusedError);
      expect(readdirSync(dir)).toEqual([]);
    });
  });

  it("wires FileChanged only when a caller supplies Claude's filename matcher", async () => {
    const p = await prepare({ fileChangeMatcher: '.envrc|.env' });
    const settings = JSON.parse(readFileSync(p.settingsPath, 'utf8')) as {
      hooks: Record<string, Array<{ matcher?: string }>>;
    };
    expect(settings.hooks.FileChanged).toEqual([expect.objectContaining({ matcher: '.envrc|.env' })]);
  });

  it('encodes Windows status-line paths without exposing them to either outer shell', () => {
    const executable = 'C:\\Program Files\\Node $Runtime\\node.exe';
    const script = "C:\\Users\\O'Brien\\hook `status`.mjs";
    const command = statusLineForwarderCommand(executable, [script, 'claude.statusline.v1'], 'win32');
    const encoded = command.split(' ').at(-1)!;
    expect(command).not.toContain(executable);
    expect(command).not.toContain(script);
    expect(Buffer.from(encoded, 'base64').toString('utf16le')).toBe(
      `& '${executable}' '${script.replaceAll("'", "''")}' 'claude.statusline.v1'`,
    );

    const childCommand = statusLineForwarderCommand(executable, [script, 'claude.statusline.v1', 'subagent'], 'win32');
    expect(Buffer.from(childCommand.split(' ').at(-1)!, 'base64').toString('utf16le')).toBe(
      `& '${executable}' '${script.replaceAll("'", "''")}' 'claude.statusline.v1' 'subagent'`,
    );
  });

  it.skipIf(process.platform === 'win32')(
    'runs a POSIX status-line forwarder from paths with spaces and shell metacharacters',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'prepare-status-special-'));
      const dir = join(root, "settings $d'ir");
      mkdirSync(dir);
      try {
        const p = await prepare({
          settingsDir: dir,
          statusLineEndpoint: 'http://127.0.0.1:1/statusline',
          existingStatusLine: null,
        });
        const settings = JSON.parse(readFileSync(p.settingsPath, 'utf8')) as { statusLine: { command: string } };
        await expect(runStatusLine(settings.statusLine.command, '{}', p.env)).resolves.toBe('');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it(
    'multiplexes context telemetry while preserving the existing status-line output and presentation',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'prepare-statusline-'));
      const delegatePath = join(dir, 'delegate.mjs');
      writeFileSync(
        delegatePath,
        "let input=''; for await (const chunk of process.stdin) input += chunk; console.log('original:' + JSON.parse(input).session_id);",
      );
      const delegate = `node ${JSON.stringify(delegatePath)}`;
      const p = await prepare({
        settingsDir: dir,
        statusLineEndpoint: 'http://127.0.0.1:1/statusline',
        existingStatusLine: {
          type: 'command',
          command: delegate,
          padding: 2,
          refreshInterval: 3,
          hideVimModeIndicator: true,
        },
      });
      const settings = JSON.parse(readFileSync(p.settingsPath, 'utf8')) as {
        statusLine: {
          type: string;
          command: string;
          padding?: number;
          refreshInterval?: number;
          hideVimModeIndicator?: boolean;
        };
      };

      expect(p.forwarderPath).toBeDefined();
      expect(existsSync(p.forwarderPath!)).toBe(true);
      expect(settings.statusLine).toMatchObject({
        type: 'command',
        padding: 2,
        refreshInterval: 3,
        hideVimModeIndicator: true,
      });
      expect(settings.statusLine.command).not.toContain(delegate);
      expect(p.env).toMatchObject({
        PUPPETEER_STATUSLINE_ENDPOINT: 'http://127.0.0.1:1/statusline',
        PUPPETEER_STATUSLINE_DELEGATE: delegate,
        PUPPETEER_STATUSLINE_TOKEN_ENV_VAR: BASE.tokenEnvVar,
      });
      expect(readFileSync(p.forwarderPath!, 'utf8')).not.toContain(BASE.token);

      await expect(
        runStatusLine(settings.statusLine.command, JSON.stringify({ session_id: 'session-42' }), p.env),
      ).resolves.toBe('original:session-42\n');
    },
    statusLineTestTimeout,
  );

  it(
    'multiplexes root and child commands independently and forwards the original child payload',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'prepare-child-statusline-'));
      const childDelegatePath = join(dir, 'child-delegate.mjs');
      writeFileSync(
        childDelegatePath,
        "let input=''; for await (const chunk of process.stdin) input += chunk; for (const task of JSON.parse(input).tasks) console.log(JSON.stringify({id: task.id, content: 'original:' + task.id}));",
      );
      const childDelegate = `node ${JSON.stringify(childDelegatePath)}`;
      const bridge = createHookBridge({ token: BASE.token, allowSession: () => true });
      await bridge.start();
      const childPayload = new Promise<unknown>((resolve) => {
        bridge.onSubagentStatusLine((envelope) => resolve(envelope.body));
      });
      try {
        const p = await prepare({
          settingsDir: dir,
          statusLineEndpoint: bridge.statusLineEndpoint(),
          subagentStatusLineEndpoint: bridge.subagentStatusLineEndpoint(),
          existingStatusLine: { type: 'command', command: `${process.execPath} -e "process.exit(7)"` },
          existingSubagentStatusLine: { type: 'command', command: childDelegate },
        });
        const settings = JSON.parse(readFileSync(p.settingsPath, 'utf8')) as {
          statusLine: { command: string };
          subagentStatusLine: { command: string };
        };
        await expect(
          runStatusLine(settings.statusLine.command, JSON.stringify({ session_id: p.sessionId }), p.env),
        ).rejects.toThrow();

        const payload = { session_id: p.sessionId, tasks: [{ id: 'task-1' }] };
        await expect(
          runStatusLine(settings.subagentStatusLine.command, JSON.stringify(payload), {
            ...p.env,
            PUPPETEER_STATUSLINE_TIMEOUT_MS: '5000',
          }),
        ).resolves.toBe(`${JSON.stringify({ id: 'task-1', content: 'original:task-1' })}\n`);
        await expect(childPayload).resolves.toEqual(payload);
      } finally {
        await bridge.dispose();
      }
    },
    statusLineTestTimeout,
  );
});

describe('the session mod of a launch', () => {
  const endpoint = 'http://127.0.0.1:4100/session-mod/v1';

  it('is named before the launch’s settings, checked under the launch’s environment, and goes with its files', async () => {
    const run = vi.fn(
      async (_executable: string, _args: string[], _env: Readonly<Record<string, string>>) => undefined,
    );
    const configDir = resolve('/work/account');
    const p = await prepare({
      executable: '/opt/claude',
      env: { ANTHROPIC_BASE_URL: 'http://gateway' },
      configDir,
      otelLogsEndpoint: 'http://127.0.0.1:4100/v1/logs',
      statusLineEndpoint: 'http://127.0.0.1:4100/statusline',
      sessionMod: { endpoint, run },
      prompt: ['hello'],
    });
    const folder = p.sessionMod!;
    expect(dirname(folder)).toBe(dirname(p.settingsPath));
    const at = p.args.indexOf('--plugin-dir');
    expect(p.args.slice(at, at + 4)).toEqual(['--plugin-dir', folder, '--settings', p.settingsPath]);
    // What Claude Code reads of a launch's environment decides its policy; the launch's own channels do not, and its
    // bearer is handed to no process but the session's.
    expect(run.mock.calls).toEqual([
      [
        '/opt/claude',
        ['--plugin-dir', folder, 'plugin', 'validate', folder],
        { ANTHROPIC_BASE_URL: 'http://gateway', CLAUDE_CONFIG_DIR: configDir },
      ],
    ]);
    expect(p.env).toMatchObject({ PUPPETEER_HOOK_TOKEN: BASE.token, OTEL_LOGS_EXPORTER: 'otlp' });
    expect(existsSync(folder)).toBe(true);
    await cleanupClaudeSession(p);
    expect(existsSync(folder)).toBe(false);
  });

  it('is left out where this Claude Code would not start with it, and the launch goes ahead as without it', async () => {
    const settingsDir = mkdtempSync(join(tmpdir(), 'prepare-session-mod-'));
    const common = { sessionId: 'fixed-session-id', settingsDir };
    const plain = await prepare(common);
    const barred = await prepare({
      ...common,
      sessionMod: { endpoint, run: () => Promise.reject(new Error('exit 1')) },
    });
    expect(barred).toEqual(plain);
    expect(barred).not.toHaveProperty('sessionMod');
    expect(readdirSync(settingsDir).filter((name) => name.includes('session-mod'))).toEqual([]);
    await cleanupClaudeSession(barred);
    rmSync(settingsDir, { recursive: true, force: true });
  });

  it('stands beside a mod of the person’s own', async () => {
    const p = await prepare({
      sessionMod: { endpoint, run: async () => undefined },
      carriedArgs: ['--plugin-dir', '/work/my-mod'],
    });
    expect(p.args.flatMap((arg, at) => (arg === '--plugin-dir' ? [p.args[at + 1]] : []))).toEqual([
      p.sessionMod,
      '/work/my-mod',
    ]);
  });
});

describe('Claude per-run briefing', () => {
  it('writes private launch files, expands env only in the child, and cleans everything it owns', async () => {
    const prepared = await prepareClaudeSession({
      ...BASE,
      mcpServers: {
        field: { command: '/opt/door', args: ['a b'], env: { TOKEN: 'run-secret', LITERAL: '${DO_NOT_EXPAND}' } },
      },
      allowTools: ['field/read'],
      instructions: 'role briefing',
    });
    const configPath = prepared.args[prepared.args.indexOf('--mcp-config') + 1]!;
    const instructionsPath = prepared.args[prepared.args.indexOf('--append-system-prompt-file') + 1]!;
    const configText = readFileSync(configPath, 'utf8');
    const config = JSON.parse(configText);
    expect(configText).not.toContain('run-secret');
    expect(configText).not.toContain('DO_NOT_EXPAND');
    expect(prepared.args).not.toContain('--strict-mcp-config');
    expect(prepared.args).toContain('mcp__field__read');
    expect(
      prepared.args.slice(
        prepared.args.indexOf('--system-prompt-snapshot'),
        prepared.args.indexOf('--system-prompt-snapshot') + 2,
      ),
    ).toEqual(['--system-prompt-snapshot', 'off']);
    const key = config.mcpServers.field.env.TOKEN.slice(2, -1);
    expect(prepared.env[key]).toBe('run-secret');
    expect(readFileSync(instructionsPath, 'utf8')).toBe('role briefing');
    if (process.platform !== 'win32')
      for (const path of [configPath, instructionsPath]) expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(prepared.args.join(' ')).not.toContain('run-secret');
    await cleanupClaudeSession(prepared);
    expect(existsSync(configPath)).toBe(false);
    expect(existsSync(instructionsPath)).toBe(false);
  });

  it('rebriefs a resumed conversation using fresh instructions and disables its saved prompt snapshot', async () => {
    const root = mkdtempSync(join(tmpdir(), 'claude-brief-resume-'));
    mkdirSync(join(root, 'projects', 'work'), { recursive: true });
    writeFileSync(join(root, 'projects', 'work', 'old-session.jsonl'), '');
    try {
      const prepared = await prepareClaudeSession({
        ...BASE,
        configDir: root,
        resume: 'old-session',
        instructions: 'new role',
      });
      expect(prepared.args).toContain('--resume');
      expect(prepared.args).not.toContain('--session-id');
      expect(prepared.args).toContain('--system-prompt-snapshot');
      expect(readFileSync(prepared.args[prepared.args.indexOf('--append-system-prompt-file') + 1]!, 'utf8')).toBe(
        'new role',
      );
      await cleanupClaudeSession(prepared);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses fields the imposter would silently ignore', async () => {
    await expect(
      prepareClaudeSession({ ...BASE, env: { AI_PERSONA: 'claude' }, instructions: 'role' }),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_LAUNCH_FIELD' });
  });
});

it.each(['--append-system-prompt=old', '--system-prompt-snapshot=on', '--restricted'])(
  'refuses briefing instructions that conflict with carried native flag %s',
  async (flag) => {
    await expect(prepareClaudeSession({ ...BASE, instructions: 'role', carriedArgs: [flag] })).rejects.toMatchObject({
      code: 'CONFLICTING_LAUNCH_FIELD',
      message: expect.stringContaining('instructions'),
    });
  },
);

describe('a person’s own flags under withhold', () => {
  const briefing = {
    mcpServers: { field: { command: '/opt/door' } },
    allowTools: ['field/read'],
    instructions: 'role briefing',
  };
  const withholds = (field: string) => ({ field, code: 'CONFLICTING_LAUNCH_FIELD' });

  it.each([
    [['--mcp-config', 'mine.json'], ['mcpServers', 'allowTools'], ['instructions']],
    [['--strict-mcp-config'], ['mcpServers', 'allowTools'], ['instructions']],
    [['--allowedTools', 'Bash'], ['allowTools'], ['mcpServers', 'instructions']],
    [['--system-prompt=mine'], ['instructions'], ['mcpServers', 'allowTools']],
    [['--restricted'], ['mcpServers', 'allowTools', 'instructions'], []],
  ])('launches %j without what it conflicts with, and says so', async (carriedArgs, out, kept) => {
    const session = await prepare({ ...briefing, carriedArgs, briefingRefusal: 'withhold' });
    expect(session.briefingWithheld).toEqual(out.map(withholds));
    // The person’s own words stay; nothing of ours rides beside them.
    for (const word of carriedArgs) expect(session.args).toContain(word);
    expect(session.args.filter((arg) => arg === '--mcp-config')).toHaveLength(
      Number(kept.includes('mcpServers')) + Number(carriedArgs.includes('--mcp-config')),
    );
    expect(session.args.some((arg) => arg.includes('mcp__field__read'))).toBe(kept.includes('allowTools'));
    expect(session.args.includes('--append-system-prompt-file')).toBe(kept.includes('instructions'));
  });

  it('reports nothing withheld when nothing conflicts', async () => {
    const session = await prepare({ ...briefing, carriedArgs: ['--verbose'], briefingRefusal: 'withhold' });
    expect(session.briefingWithheld ?? []).toEqual([]);
    expect(session.args).toContain('--mcp-config');
  });

  it('keeps refusing by default', async () => {
    await expect(prepareClaudeSession({ ...BASE, ...briefing, carriedArgs: ['--restricted'] })).rejects.toMatchObject({
      code: 'CONFLICTING_LAUNCH_FIELD',
    });
  });

  it('withholds what the imposter cannot execute, rather than failing a typed launch', async () => {
    const session = await prepare({ env: { AI_PERSONA: 'claude' }, instructions: 'role', briefingRefusal: 'withhold' });
    expect(session.briefingWithheld).toEqual([{ field: 'instructions', code: 'UNSUPPORTED_LAUNCH_FIELD' }]);
  });

  it('withholds what the executable has no flag for, end to end through a preparation', async () => {
    // /usr/bin/true answers every probe with nothing: every briefing flag is missing, and no agent runs.
    const stagingDir = mkdtempSync(join(tmpdir(), 'prepare-withhold-'));
    const configDir = mkdtempSync(join(tmpdir(), 'prepare-withhold-config-'));
    const session = await prepareClaudeTuiSession({
      cwd: BASE.cwd,
      home: BASE.home,
      configDir,
      stagingDir,
      executable: '/usr/bin/true',
      ...briefing,
      briefingRefusal: 'withhold',
      automate: async () => ({ accepted: true }),
    });
    try {
      expect(session.briefingWithheld).toEqual([
        { field: 'mcpServers', code: 'UNSUPPORTED_LAUNCH_FIELD' },
        { field: 'allowTools', code: 'UNSUPPORTED_LAUNCH_FIELD' },
        { field: 'instructions', code: 'UNSUPPORTED_LAUNCH_FIELD' },
      ]);
      expect(session.launch.args).not.toContain('--mcp-config');
    } finally {
      await session.dispose();
      rmSync(stagingDir, { recursive: true, force: true });
      rmSync(configDir, { recursive: true, force: true });
    }
  });
});

describe('a run’s staging directory, the runtime’s (PU-C)', () => {
  it('writes every launch file in the directory it is handed, and removes the files, never the directory', async () => {
    const stagingDir = mkdtempSync(join(tmpdir(), 'prepare-staging-'));
    const configDir = mkdtempSync(join(tmpdir(), 'prepare-staging-config-'));
    const session = await prepareClaudeTuiSession({
      cwd: BASE.cwd,
      home: BASE.home,
      configDir,
      stagingDir,
      automate: async () => ({ accepted: true }),
    });
    try {
      const { settingsPath, forwarderPath } = session.launch;
      expect([dirname(settingsPath), dirname(forwarderPath!)]).toEqual([stagingDir, stagingDir]);
      expect(readdirSync(stagingDir).sort()).toEqual([basename(settingsPath), basename(forwarderPath!)].sort());
      expect(session.launch.filesToCleanup).not.toContain(stagingDir);
    } finally {
      await session.dispose();
    }
    // the files go with the session; the directory is the runtime's, removed when the run is over
    expect(existsSync(stagingDir)).toBe(true);
    expect(readdirSync(stagingDir)).toEqual([]);
    rmSync(stagingDir, { recursive: true, force: true });
    rmSync(configDir, { recursive: true, force: true });
  });
});
