import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ClaudeMod, register } from '../launch/model-switch-mod.js';

type Register = typeof register;
type SessionStart = Parameters<Parameters<Register>[0]>[1];

export interface FakeClaudeSessionOptions {
  env?: Readonly<Record<string, string | undefined>>;
  fetch: ClaudeMod['http']['fetch'];
  after: ClaudeMod['clock']['after'];
}

/** A running Claude Code session as a mod reaches it: what the mod does to it is kept, and nothing else happens. */
export class FakeClaudeSession {
  sessionId = '00000000-0000-4000-8000-00000000cafe';
  /** `idle`, `busy` or `waiting`; undefined is a Claude Code that does not say. */
  status: string | undefined = 'idle';
  /** Why the next change is not made: a setting's refusal, or an error the command throws. */
  refusal: string | undefined;
  readonly did: Array<{ model: string } | { effort: string }> = [];
  readonly $: ClaudeMod;

  constructor(options: FakeClaudeSessionOptions) {
    const env = options.env ?? { PUPPETEER_HOOK_TOKEN: 'bearer' };
    this.$ = {
      env: { get: (name) => Promise.resolve(env[name]) },
      http: { fetch: options.fetch },
      clock: { after: options.after },
      session: {
        id: () => Promise.resolve(this.sessionId),
        info: () => Promise.resolve({ state: this.status === undefined ? null : { status: this.status } }),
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
    };
  }

  /** Load a mod and start the session; answers what the session's start returned. */
  start(load: Register): Promise<unknown> {
    let sessionStart: SessionStart | undefined;
    load((event, hook) => {
      if (event === 'session.start') sessionStart = hook;
    });
    if (sessionStart === undefined) throw new Error('the mod hooks no session start');
    return sessionStart(this.$, { type: 'session.start' }, (event) => Promise.resolve({ started: event }));
  }
}

/** The mod as one launch staged it: its own file, with that run's values. */
export async function stagedModelSwitchMod(folder: string): Promise<Register> {
  const { register: load } = (await import(pathToFileURL(join(folder, 'hooks', 'register.js')).href)) as {
    register: Register;
  };
  return load;
}
