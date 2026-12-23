import type { SessionModAnswer, SessionModAsk, SessionModOutcome } from '../launch/session-mod.js';

/**
 * The host's end of the session mod (`launch/session-mod.ts`): what reaches the running session beside its terminal
 * goes through here, and each service says what it asks for.
 *
 * The mod asks and this answers. It keeps one request open at the session's bridge; what a host wants is put in the
 * answer to that request, and the mod's next request says how it went. So the mod is heard exactly while it asks: one a
 * launch could not load, or that a session's settings leave out, never is, a session started before it existed has
 * none, and a host that restarted hears it again once the mod has found it.
 */

const NONCE = /^[\w-]{1,128}$/;

/** How long a request with nothing to answer is held open. */
export const CLAUDE_SESSION_MOD_HOLD_MS = 60_000;
/** How long the mod stays heard after its last open request: longer than it waits between two (`RETRY_LIMIT_MS`). */
export const CLAUDE_SESSION_MOD_LAPSE_MS = 10_000;
/** How long the mod is given to do what it is asked and say how it went. It takes some 50 ms. */
export const CLAUDE_SESSION_MOD_ANSWER_MS = 4_000;
const MAX_REASON_CHARS = 300;

/** How one ask went. A reason is one clause: on one line, without a period. */
export type SessionModReply =
  | {
      took: true;
      /** A draft was set aside, and the mod waits to hear what became of the words it made way for. */
      aside?: true;
      /** What the window holds, when that was asked: as it came, for the asker to check (`context.ts`). */
      context?: unknown;
    }
  | {
      took: false;
      reason: string;
      /** The mod was handed the ask and did not say how it went, so it may still be done. */
      unanswered?: true;
    };

export interface ClaudeSessionModOptions {
  /** The mod came (it was heard) or went (it is heard no more), or says something else of Ultracode. */
  onChange(): void;
}

export interface ClaudeSessionMod {
  /** Whether the mod is heard, so whether there is anything to ask. */
  heard(): boolean;
  /**
   * The window Claude Code measures by, as the mod said it last: with each request it makes, so at least once a minute.
   * None until Claude has answered in this process.
   */
  window(): number | undefined;
  /**
   * Whether Claude Code's Ultracode is on, as the mod said it last: at each change and with each request. Null where it
   * does not know, undefined where it has said nothing of it.
   */
  ultracode(): boolean | null | undefined;
  /** Ask the mod for one thing. It does one at a time, so an ask waits for the reply to the one before it. */
  ask(ask: SessionModAsk): Promise<SessionModReply>;
  /** Answer one request of the mod's: at once when an ask waits, else when one comes or the hold is over. */
  answer(poll: Readonly<Record<string, unknown>>, closed: AbortSignal): Promise<SessionModAnswer>;
  /** The binding or its bridge is gone: the mod is heard no more, and whatever is open is ended. */
  dispose(): void;
}

/** Claude Code's words for a refusal, without the call an error names. */
function clause(reason: unknown): string {
  const text = typeof reason === 'string' ? reason.replace(/\s+/g, ' ').trim() : '';
  const said = text.replace(/^.*?\$\.[a-z]+\.[a-z]+: /, '').replace(/\.$/, '');
  return said.length === 0 ? 'Claude Code gave no reason' : said.slice(0, MAX_REASON_CHARS);
}

const DISPOSED: SessionModReply = { took: false, reason: 'the agent binding is disposed' };

export function createClaudeSessionMod(options: ClaudeSessionModOptions): ClaudeSessionMod {
  let heard = false;
  let window: number | undefined;
  let ultracode: boolean | null | undefined;
  let disposed = false;
  let lapse: NodeJS.Timeout | undefined;
  /** The mod's open request. Claude Code replaces a mod it reloads, so a newer request always stands for an older. */
  let open: { nonce: string; end(answer: SessionModAnswer): void } | undefined;
  /** What the mod is asked for, and the request it was handed to once there was one. */
  let asked: { ask: SessionModAsk; nonce?: string; end(reply: SessionModReply): void } | undefined;
  let last: Promise<unknown> = Promise.resolve();

  const setHeard = (next: boolean): void => {
    if (heard === next) return;
    heard = next;
    if (!disposed) options.onChange();
  };

  const hearOfUltracode = (said: unknown): void => {
    if ((said !== null && typeof said !== 'boolean') || said === ultracode) return;
    ultracode = said;
    if (heard) options.onChange();
  };

  /** Hand the waiting ask to the open request, when there are both. */
  const handOver = (): void => {
    if (open === undefined || asked === undefined || asked.nonce !== undefined) return;
    asked.nonce = open.nonce;
    open.end({ ask: asked.ask });
  };

  const replyTo = (ask: SessionModAsk): Promise<SessionModReply> => {
    if (disposed) return Promise.resolve(DISPOSED);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        asked?.end(
          asked.nonce === undefined
            ? { took: false, reason: 'Claude Code is not listening now' }
            : { took: false, reason: 'Claude Code did not answer in time', unanswered: true },
        );
      }, CLAUDE_SESSION_MOD_ANSWER_MS);
      asked = {
        ask,
        end: (reply) => {
          clearTimeout(timer);
          asked = undefined;
          resolve(reply);
        },
      };
      handOver();
    });
  };

  return {
    heard: () => heard,

    window: () => window,

    ultracode: () => ultracode,

    ask(ask) {
      const reply = last.then(() => replyTo(ask));
      last = reply;
      return reply;
    },

    answer(poll, closed) {
      const { nonce, outcome } = poll as { nonce?: unknown; outcome?: Partial<SessionModOutcome> | null };
      if (disposed || closed.aborted) return Promise.resolve({});
      hearOfUltracode(poll.ultracode);
      if (typeof nonce !== 'string' || !NONCE.test(nonce)) return Promise.resolve({});
      if (Number.isSafeInteger(poll.window) && Number(poll.window) > 0) window = Number(poll.window);
      const aside = outcome?.aside === true;
      const waiting = asked?.nonce !== undefined && asked.nonce === outcome?.nonce ? asked : undefined;
      waiting?.end(
        outcome?.took === true
          ? { took: true, ...(aside ? { aside } : {}), ...(outcome.context ? { context: outcome.context } : {}) }
          : { took: false, reason: clause(outcome?.reason) },
      );
      open?.end({});
      return new Promise((resolve) => {
        const end = (answer: SessionModAnswer): void => {
          clearTimeout(hold);
          closed.removeEventListener('abort', gone);
          open = undefined;
          lapse = setTimeout(() => setHeard(false), CLAUDE_SESSION_MOD_LAPSE_MS);
          resolve(answer);
        };
        const gone = (): void => end({});
        const hold = setTimeout(() => end({}), CLAUDE_SESSION_MOD_HOLD_MS);
        closed.addEventListener('abort', gone);
        clearTimeout(lapse);
        open = { nonce, end };
        setHeard(true);
        // Set aside for a message nobody waits to send any more: the ask was given up, or an earlier host's.
        if (aside && waiting === undefined) end({ ask: { draft: 'back' } });
        else handOver();
      });
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      open?.end({});
      clearTimeout(lapse);
      heard = false;
      asked?.end(DISPOSED);
    },
  };
}
