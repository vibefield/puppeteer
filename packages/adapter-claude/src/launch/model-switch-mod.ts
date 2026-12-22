/**
 * The mod a managed launch loads into Claude Code (`--plugin-dir`), so that changing the running session's model or
 * effort never goes through its prompt: what a person has half written there is theirs. Claude Code runs this text in
 * its own hooks worker, and a mod reaches the session only through the `$` it is handed.
 *
 * It asks and is never called. It holds one request open at the session's loopback bridge (`services/model-switch.ts`
 * answers it), acts on the one change an answer names, and says how it went with its next request. So it opens no
 * port, reads no file, and there is nothing of it for another program to call.
 *
 * It takes whoever answers at that port for the host, as Claude's hooks do there: the bearer says who asks, never who
 * answers. So an answer can ask for a model or an effort and for nothing else (docs/guides/spawn-through-hosts.md, §8).
 *
 * Self-contained by design: no import, no Node, no DOM. It is transpiled into the text a launch stages
 * (`generated/model-switch-mod-source.ts`) and imported by tests. A mod staged by one build is answered by a later
 * one once its host has updated in place, so the bridge's path carries a version: a shipped version keeps its shapes,
 * and a change is a new version.
 */

/** One change, as the host asks it: exactly one of the two. */
export interface ModelSwitchAsk {
  /** A row of Claude Code's own model setting (`sonnet`, `opus[1m]`, `default`). */
  model?: string | undefined;
  /** The argument of `/effort`. */
  effort?: string | undefined;
}

/** How an ask went, carried by the request after the one that brought it. */
export interface ModelSwitchOutcome {
  /** The nonce of the request the ask answered. */
  nonce: string;
  took: boolean;
  /** Why it did not take, in Claude Code's words, or `working` / `blocked` for a session that is not idle. */
  reason?: string | undefined;
}

/** One request of the mod's. `session_id` is what the bridge knows a session by, as on its other routes. */
export interface ModelSwitchPoll {
  session_id: string;
  nonce: string;
  outcome?: ModelSwitchOutcome | undefined;
}

/** The bridge's answer: the change it asks for, or `{}` when there is none. */
export interface ModelSwitchAnswer {
  ask?: ModelSwitchAsk | undefined;
}

/** Where to ask. Set by the launch, in the staged text alone (`launch/model-switch-staging.ts`). */
declare const MODEL_SWITCH_ENDPOINT: string;

/** What Claude Code hands a mod, narrowed to what this one uses. */
export interface ClaudeMod {
  env: { get(name: string): Promise<string | undefined> };
  http: {
    fetch(
      url: string,
      init: {
        method: 'POST';
        headers: Record<string, string>;
        body: string;
        timeoutMs: number;
        redirect: 'manual';
      },
    ): Promise<{ status: number; text: string }>;
  };
  clock: { after(ms: number, run: () => unknown): unknown };
  session: {
    id(): Promise<string>;
    info(): Promise<{ state?: { status?: string | undefined } | null | undefined }>;
  };
  config: { set(change: { key: string; value: string }): Promise<{ deny?: string | undefined }> };
  command: { run(command: { command: string; args: string }): Promise<unknown> };
}

type ClaudeModOn = (
  event: 'session.start',
  hook: ($: ClaudeMod, event: unknown, next: (event: unknown) => Promise<unknown>) => Promise<unknown>,
) => unknown;

/** Longer than the bridge holds a request, so the bridge is always the one that ends it. */
const REQUEST_TIMEOUT_MS = 120_000;
/** The first wait after a request that failed, or that was answered with nothing before the bridge had held it. */
const RETRY_MS = 1_000;
/** The longest wait: how soon a host that restarted under a running session is found again. */
const RETRY_LIMIT_MS = 5_000;
const MAX_REASON_CHARS = 500;

/**
 * Whether Claude Code would send a request for this machine's own address to a proxy: `$.http.fetch` follows the
 * proxy variables, and the request carries the session's bearer. (A name in `$.env.get` must be spelled out.)
 */
async function leavesTheMachine($: ClaudeMod): Promise<boolean> {
  const proxy =
    (await $.env.get('https_proxy')) ||
    (await $.env.get('HTTPS_PROXY')) ||
    (await $.env.get('http_proxy')) ||
    (await $.env.get('HTTP_PROXY')) ||
    (await $.env.get('all_proxy')) ||
    (await $.env.get('ALL_PROXY'));
  if (!proxy) return false;
  const direct = (await $.env.get('no_proxy')) || (await $.env.get('NO_PROXY')) || '';
  return !direct.split(/[\s,]+/).some((host) => host === '*' || host === '127.0.0.1');
}

/**
 * The one change an ask names. The model is a setting, written whatever the session is doing: a turn's next request
 * already carries it. The effort has no setting a mod can write, only its command, which Claude Code queues until the
 * session is idle: asked of a session that does not say it is, it could land at a moment nobody chose. So it is refused
 * there.
 */
async function act($: ClaudeMod, ask: ModelSwitchAsk): Promise<Omit<ModelSwitchOutcome, 'nonce'>> {
  if (typeof ask.model === 'string') {
    const { deny } = await $.config.set({ key: 'model', value: ask.model });
    return deny === undefined ? { took: true } : { took: false, reason: deny };
  }
  if (typeof ask.effort !== 'string') return { took: false, reason: 'the ask names no change' };
  const status = (await $.session.info()).state?.status;
  if (status === 'busy') return { took: false, reason: 'working' };
  if (status === 'waiting') return { took: false, reason: 'blocked' };
  if (status !== 'idle') return { took: false, reason: 'Claude Code does not say whether it is idle' };
  await $.command.run({ command: 'effort', args: ask.effort });
  return { took: true };
}

async function listen($: ClaudeMod, endpoint: string): Promise<void> {
  const token = await $.env.get('PUPPETEER_HOOK_TOKEN');
  if (!token || (await leavesTheMachine($))) return;

  let retry = RETRY_MS;
  let outcome: ModelSwitchOutcome | undefined;

  /** One request, and what its answer asked; resolves to how long to wait before the next. */
  const exchange = async (): Promise<number> => {
    const nonce = crypto.randomUUID();
    const poll: ModelSwitchPoll = { session_id: await $.session.id(), nonce, ...(outcome ? { outcome } : {}) };
    const asked = performance.now();
    const response = await $.http.fetch(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(poll),
      timeoutMs: REQUEST_TIMEOUT_MS,
      redirect: 'manual',
    });
    if (response.status !== 200) throw new Error(`the bridge answered ${response.status}`);
    const answer = JSON.parse(response.text) as ModelSwitchAnswer;
    outcome = undefined;
    retry = RETRY_MS;
    if (answer.ask === undefined) return performance.now() - asked < RETRY_MS ? RETRY_MS : 0;
    const result = await act($, answer.ask).catch((cause: unknown) => ({
      took: false,
      reason: String(cause).slice(0, MAX_REASON_CHARS),
    }));
    outcome = { nonce, ...result };
    return 0;
  };

  /** Each request is a timer's own run, so none spends the time Claude Code gives one hook. */
  const next = (wait: number): void => {
    $.clock.after(wait, async () => {
      let after: number;
      try {
        after = await exchange();
      } catch {
        // No host, another program on its port, or a session this bridge does not hold: ask again, less often.
        after = retry;
        retry = Math.min(retry * 2, RETRY_LIMIT_MS);
      }
      next(after);
    });
  };
  next(0);
}

/**
 * What Claude Code calls when it loads the mod. It reads this module's text before it runs it, and takes `register`
 * only as a constant function whose hooks are spelled out: so it is one, and the run's own endpoint reaches it as a
 * constant the launch writes above this text, never as an argument.
 */
export const register = (on: ClaudeModOn): void => {
  on('session.start', async ($, event, next) => {
    const started = await next(event);
    // The session's first prompt waits for this hook, so the listening starts on a timer of its own.
    $.clock.after(0, () => listen($, MODEL_SWITCH_ENDPOINT).catch(() => undefined));
    return started;
  });
};
