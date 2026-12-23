import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ClaudeMod, register, SessionModContext } from '../launch/session-mod.js';
import recorded from './claude-context-2.1.354.json' with { type: 'json' };

type Register = typeof register;
type Hook = ($: ClaudeMod, event: object, next: (event: object) => Promise<unknown>) => unknown;

export interface FakeClaudeSessionOptions {
  env?: Readonly<Record<string, string | undefined>>;
  fetch: ClaudeMod['http']['fetch'];
  after: ClaudeMod['clock']['after'];
}

/**
 * A running Claude Code session as a mod reaches it: what the mod does to it is kept, and nothing else happens. Its
 * prompt takes a fill as Claude Code's was measured to (2.1.346 and 2.1.354).
 */
export class FakeClaudeSession {
  sessionId = '00000000-0000-4000-8000-00000000cafe';
  /** `idle`, `busy` or `waiting`; undefined is a Claude Code that does not say. */
  status: string | undefined = 'idle';
  /** Why the next change is not made: a setting's refusal, or an error the command throws. */
  refusal: string | undefined;
  readonly did: Array<{ model: string } | { effort: string }> = [];
  prompt = { text: '', cursor: 0 };
  /** What keeps a mod from writing into the prompt, when something does. */
  covered: 'dialog' | 'no_composer' | undefined;
  /** How many of the next calls to the prompt fail. */
  failing = 0;
  /** Every fill that changed the prompt. */
  readonly fills: string[] = [];
  /** What was sent, each message whole. */
  readonly sent: string[] = [];
  /** What it says of its window: a whole answer of Claude Code 2.1.354, from a session made to hold one of everything. */
  usage: Awaited<ReturnType<ClaudeMod['session']['usage']>> = recorded.usage;
  /** Its MCP servers, from the same session. Undefined is a Claude Code that does not let a mod read them. */
  servers: SessionModContext['servers'] = recorded.servers;
  readonly $: ClaudeMod;
  private readonly hooks: Array<{ event: string; match: string; hook: Hook }> = [];

  constructor(options: FakeClaudeSessionOptions) {
    const env = options.env ?? { PUPPETEER_HOOK_TOKEN: 'bearer' };
    this.$ = {
      env: { get: (name) => Promise.resolve(env[name]) },
      http: { fetch: options.fetch },
      clock: { after: options.after },
      session: {
        id: () => Promise.resolve(this.sessionId),
        info: () => Promise.resolve({ state: this.status === undefined ? null : { status: this.status } }),
        usage: () => Promise.resolve(this.usage),
      },
      state: {
        get: () =>
          this.servers === undefined
            ? Promise.reject(new Error('this mod may not read it'))
            : Promise.resolve({ value: this.servers, version: 1 }),
      },
      config: {
        set: ({ key, value }) => {
          if (key !== 'model') return Promise.resolve({ deny: `no setting ${key}` });
          if (this.refusal !== undefined) return Promise.resolve({ deny: this.refusal });
          this.did.push({ model: value });
          return Promise.resolve({});
        },
      },
      command: {
        run: ({ command, args }) => {
          if (command !== 'effort') return Promise.reject(new Error(`no command ${command}`));
          if (this.refusal !== undefined) return Promise.reject(new Error(this.refusal));
          this.did.push({ effort: args });
          return Promise.resolve();
        },
      },
      prompt: {
        read: () => (this.fails() ? Promise.reject(new Error('no answer')) : Promise.resolve({ ...this.prompt })),
        fill: ({ text, mode = 'replace', cursor }) => {
          if (this.fails()) return Promise.reject(new Error('no answer'));
          if (this.covered !== undefined)
            return Promise.resolve({ ...this.prompt, isFilled: false, refusal: this.covered });
          const { text: old, cursor: at } = this.prompt;
          const [head, tail] =
            mode === 'replace' ? ['', ''] : mode === 'append' ? [old, ''] : [old.slice(0, at), old.slice(at)];
          this.prompt = { text: `${head}${text}${tail}`, cursor: cursor ?? head.length + text.length };
          if (this.prompt.text !== old) this.fills.push(this.prompt.text);
          return Promise.resolve({ ...this.prompt, isFilled: true });
        },
      },
    };
  }

  /** Load a mod and start the session; answers what the session's start returned. */
  start(load: Register): Promise<unknown> {
    load(((event: string, ...rest: unknown[]) => {
      this.hooks.push({ event, match: JSON.stringify(rest.length > 1 ? rest[0] : {}), hook: rest.at(-1) as Hook });
    }) as Parameters<Register>[0]);
    if (!this.hooks.some(({ event }) => event === 'session.start')) throw new Error('the mod hooks no session start');
    return this.raise('session.start', {}, { type: 'session.start' });
  }

  /** Keys at the terminal, where the caret stands. */
  type(keys: string): void {
    const { text, cursor } = this.prompt;
    this.prompt = { text: `${text.slice(0, cursor)}${keys}${text.slice(cursor)}`, cursor: cursor + keys.length };
  }

  /** Enter: what stands in the prompt is sent, whoever wrote it. */
  async enter(): Promise<void> {
    if (this.prompt.text === '') return;
    this.sent.push(this.prompt.text);
    await this.clear();
  }

  /** The prompt is emptied, and the mod told of it. */
  async clear(): Promise<void> {
    this.prompt = { text: '', cursor: 0 };
    await this.raise('prompt.change', { origin: { kind: 'clear' } }, { ...this.prompt, origin: { kind: 'clear' } });
  }

  /** Draw the line below the prompt, where Claude Code says whether it is in shell mode. */
  async drawHint(isShellMode: boolean): Promise<void> {
    await this.raise('ui.render', { component: 'PromptHint' }, { component: 'PromptHint', props: { isShellMode } });
  }

  private fails(): boolean {
    this.failing -= 1;
    return this.failing >= 0;
  }

  private async raise(event: string, match: object, input: object): Promise<unknown> {
    const hook = this.hooks.find((entry) => entry.event === event && entry.match === JSON.stringify(match))?.hook;
    return hook?.(this.$, input, (passed) => Promise.resolve({ started: passed }));
  }
}

/** The mod as one launch staged it: its own file, with that run's values. */
export async function stagedSessionMod(folder: string): Promise<Register> {
  const { register: load } = (await import(pathToFileURL(join(folder, 'hooks', 'register.js')).href)) as {
    register: Register;
  };
  return load;
}
