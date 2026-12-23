import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { delimiter, join, win32 } from 'node:path';

export const CLAUDE_LIVE_MODEL = 'claude-sonnet-4-5-20250929';
export const CLAUDE_LIVE_RESPONSE_MARKER = 'SURFACE_CLAUDE_TUI_OK';
export const CLAUDE_LIVE_AUTH_TOKEN = 'puppeteer-not-a-real-token';

/** Answers every keychain lookup "not found" (exit 44) and touches no keychain. */
const KEYCHAIN_STUB = `#!/bin/sh
case "$1" in find-*|delete-*) exit 44 ;; *) exit 0 ;; esac
`;

export interface ClaudeLiveModelRequest {
  readonly method?: string | undefined;
  readonly url?: string | undefined;
  readonly body: unknown;
  readonly kind: 'turn' | 'auxiliary' | 'count-tokens' | 'hello' | 'unsupported';
}

export interface ClaudeLiveModelProvider {
  readonly baseUrl: string;
  readonly requests: ClaudeLiveModelRequest[];
  /** Answer no turn from here on until the returned function is called: Claude stays in the one it is in. */
  holdTurns(): () => void;
  close(): Promise<void>;
}

function containsText(value: unknown, text: string): boolean {
  return JSON.stringify(value).includes(text);
}

function requestKind(url: string | undefined, body: unknown): ClaudeLiveModelRequest['kind'] {
  if (url === '/api/hello') return 'hello';
  if (url?.startsWith('/v1/messages/count_tokens')) return 'count-tokens';
  if (!url?.startsWith('/v1/messages')) return 'unsupported';
  return containsText(body, CLAUDE_LIVE_RESPONSE_MARKER) ? 'turn' : 'auxiliary';
}

/** What this model counts for a request: a third of the length of what Claude sends it. */
export function claudeLiveInputTokens(body: unknown): number {
  const { system, tools, messages } = (body ?? {}) as Record<string, unknown>;
  return Math.ceil(JSON.stringify([system, tools, messages]).length / 3);
}

function sendEvent(response: import('node:http').ServerResponse, type: string, data: object): void {
  response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
}

function streamMessage(
  response: import('node:http').ServerResponse,
  requestNumber: number,
  model: string,
  text: string,
  inputTokens: number,
): void {
  const messageId = `msg_puppeteer_claude_${requestNumber}`;
  response.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  sendEvent(response, 'message_start', {
    message: {
      id: messageId,
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: {
        input_tokens: inputTokens,
        output_tokens: 1,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
    },
  });
  sendEvent(response, 'content_block_start', {
    index: 0,
    content_block: { type: 'text', text: '' },
  });
  sendEvent(response, 'content_block_delta', {
    index: 0,
    delta: { type: 'text_delta', text },
  });
  sendEvent(response, 'content_block_stop', { index: 0 });
  sendEvent(response, 'message_delta', {
    delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: { output_tokens: 7 },
  });
  sendEvent(response, 'message_stop', {});
  response.end();
}

function jsonMessage(
  response: import('node:http').ServerResponse,
  requestNumber: number,
  model: string,
  text: string,
  inputTokens: number,
): void {
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(
    JSON.stringify({
      id: `msg_puppeteer_claude_${requestNumber}`,
      type: 'message',
      role: 'assistant',
      model,
      content: [{ type: 'text', text }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: {
        input_tokens: inputTokens,
        output_tokens: 7,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
    }),
  );
}

/**
 * Every key Claude may look the workspace's trust record up under. Claude keys `projects` by the normalized
 * working directory, and on Windows turns its backslashes into forward slashes first (2.1.308's project-path
 * key), so a record under the native `C:\…` spelling is never found there and the TUI stops at its workspace
 * trust prompt. `longName` is the same directory without 8.3 short names (a hosted runner's temp root is under
 * `RUNNER~1`); Claude keys whichever spelling its working directory has, so both are trusted.
 */
export function claudeTrustedProjectKeys(
  cwd: string,
  platform: NodeJS.Platform = process.platform,
  longName?: string,
): string[] {
  const spellings = longName && longName !== cwd ? [cwd, longName] : [cwd];
  if (platform !== 'win32') return spellings;
  const keys = spellings.flatMap((spelling) => {
    const forward = win32.normalize(spelling).replaceAll('\\', '/');
    const lowerDrive = forward.replace(/^[A-Z]:/u, (drive) => drive.toLowerCase());
    return [spelling, forward, lowerDrive];
  });
  return [...new Set(keys)];
}

function longPathName(path: string): string | undefined {
  try {
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
}

/** Build an isolated Claude state root without copying user settings or credentials. */
export function isolatedClaudeLiveEnvironment(
  root: string,
  configDir: string,
  cwd: string,
  baseUrl: string,
): Record<string, string> {
  const home = join(root, 'home');
  const temporary = join(root, 'tmp');
  const bin = join(root, 'bin');
  mkdirSync(home, { recursive: true });
  // On macOS Claude looks credentials up through `security(1)` found on PATH. The stub comes
  // first, so the proof never reads, writes or prompts for the owner's login keychain: the
  // placeholder bearer is its only credential.
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'security'), KEYCHAIN_STUB, { mode: 0o700 });
  mkdirSync(configDir, { recursive: true });
  mkdirSync(temporary, { recursive: true });
  const trusted = {
    hasTrustDialogAccepted: true,
    allowedTools: [],
    enabledMcpjsonServers: [],
    disabledMcpjsonServers: [],
    mcpContextUris: [],
    mcpServers: {},
  };
  writeFileSync(
    join(configDir, '.claude.json'),
    `${JSON.stringify({
      hasCompletedOnboarding: true,
      projects: Object.fromEntries(
        claudeTrustedProjectKeys(cwd, process.platform, longPathName(cwd)).map((key) => [key, trusted]),
      ),
    })}\n`,
    { mode: 0o600 },
  );
  return {
    PATH: [bin, process.env.PATH].filter((entry) => entry !== undefined && entry !== '').join(delimiter),
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    CLAUDE_CONFIG_DIR: configDir,
    TMPDIR: temporary,
    TMP: temporary,
    TEMP: temporary,
    ANTHROPIC_BASE_URL: baseUrl,
    ANTHROPIC_AUTH_TOKEN: CLAUDE_LIVE_AUTH_TOKEN,
    ANTHROPIC_API_KEY: '',
    ANTHROPIC_MODEL: CLAUDE_LIVE_MODEL,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
    CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: '1',
    CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1',
    CLAUDE_CODE_DISABLE_THINKING: '1',
    CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: '0',
    DISABLE_AUTOUPDATER: '1',
    DISABLE_ERROR_REPORTING: '1',
    DISABLE_TELEMETRY: '1',
    DISABLE_UPDATES: '1',
  };
}

/** Deterministic local implementation of Claude's streaming Messages API. */
export async function startClaudeLoopbackProvider(): Promise<ClaudeLiveModelProvider> {
  const requests: ClaudeLiveModelRequest[] = [];
  let requestNumber = 0;
  let held: Promise<void> = Promise.resolve();
  const server = createServer((request, response) => {
    let raw = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => (raw += chunk));
    request.on('end', () => {
      let body: unknown = raw;
      try {
        body = JSON.parse(raw);
      } catch {
        // Retain malformed input for diagnostics; unsupported input fails closed below.
      }
      const kind = requestKind(request.url, body);
      requests.push({ method: request.method, url: request.url, body, kind });
      if (request.method === 'HEAD' && kind === 'hello') {
        response.writeHead(200);
        response.end();
        return;
      }
      if (request.method !== 'POST' || kind === 'unsupported' || kind === 'hello') {
        response.writeHead(404, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'not found' } }));
        return;
      }
      if (kind === 'count-tokens') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ input_tokens: claudeLiveInputTokens(body) }));
        return;
      }

      const number = ++requestNumber;
      const requestedModel =
        body &&
        typeof body === 'object' &&
        !Array.isArray(body) &&
        typeof (body as { model?: unknown }).model === 'string'
          ? (body as { model: string }).model
          : CLAUDE_LIVE_MODEL;
      const text = kind === 'turn' ? CLAUDE_LIVE_RESPONSE_MARKER : 'Claude native TUI';
      // A non-streaming request (2.1.308's `/model` validation is one) gets one JSON message, as
      // the Messages API answers it.
      if ((body as { stream?: unknown } | null)?.stream !== true) {
        jsonMessage(response, number, requestedModel, text, claudeLiveInputTokens(body));
        return;
      }
      const answer = () => streamMessage(response, number, requestedModel, text, claudeLiveInputTokens(body));
      if (kind === 'turn') void held.then(answer);
      else answer();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Claude loopback provider did not bind a TCP port');
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    holdTurns: () => {
      let release: () => void = () => undefined;
      held = new Promise((resolve) => (release = resolve));
      return release;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
