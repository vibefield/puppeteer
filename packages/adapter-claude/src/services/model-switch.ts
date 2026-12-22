import type {
  AgentModelSwitchOffer,
  AgentModelSwitchReceipt,
  AgentModelSwitchRequest,
  AgentModelSwitchService,
} from '@vibefield/puppeteer-core';
import type { ModelSwitchAnswer, ModelSwitchAsk, ModelSwitchOutcome } from '../launch/model-switch-mod.js';

/**
 * Changing a running Claude session's model or effort through the mod its launch loaded
 * (`launch/model-switch-mod.ts`), and only through it. Nothing here writes to the terminal: Claude's own `/model` and
 * `/effort` typed there join whatever the person has half written, and the two are sent to the model as one message.
 *
 * The mod asks and this answers. It keeps one request open at the session's bridge; a change is put in the answer to
 * that request, and the mod's next request says how it went. So the offer stands exactly while the mod is heard: a
 * launch that could not load it, a session started before it existed, and one whose settings leave mods out all offer
 * no switch, and a host that restarted offers one again once the mod has found it.
 *
 * `sent` is Claude Code's own word that the change was made. For the model it is the answer of the setting the mod
 * wrote. For the effort the command answers the same whether or not it changed anything, so the status line must also
 * show the level. Claude Code keeps both as the person's default for new sessions, as its own commands do (the level
 * `max` alone it keeps for the session), so the offer says `default`.
 */

const OFFER: AgentModelSwitchOffer = { model: true, controls: ['effort'], persistence: 'default' };
/** The id of the one control Claude's catalog gives a model (`services/models.ts`). */
const EFFORT_CONTROL = 'effort';
/** An alias or a full model name as Claude's catalog writes them: `opus`, `sonnet[1m]`, `claude-opus-4-1-20250805`. */
const MODEL_WORD = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]{0,255}$/;
const EFFORT_WORD = /^[a-z][a-z0-9-]{0,31}$/;
/** `/effort` words that name no level: one prints, one is a mode of its own, two hand the choice back to Claude. */
const EFFORT_VERBS: ReadonlySet<string> = new Set(['status', 'ultracode', 'auto', 'unset']);
const NONCE = /^[\w-]{1,128}$/;

/** How long a request with nothing to answer is held open. */
export const CLAUDE_MODEL_SWITCH_HOLD_MS = 60_000;
/** How long the offer outlives the last open request: longer than the mod waits between two (`RETRY_LIMIT_MS`). */
export const CLAUDE_MODEL_SWITCH_LAPSE_MS = 10_000;
/** How long the mod is given to take a change and say how it went. It takes some 50 ms. */
export const CLAUDE_MODEL_SWITCH_ANSWER_MS = 4_000;
/** How long the status line is given to show an effort the command was run for. */
export const CLAUDE_MODEL_SWITCH_SHOWN_MS = 3_000;
const MAX_REASON_CHARS = 300;
const DISPOSED = 'the agent binding is disposed';

export interface ClaudeModelSwitchOptions {
  /** Why an effort may not be asked for now (a prompt injection in flight, a native dialog pending), or undefined. */
  blocked(): string | undefined;
  /** The offer came (the mod was heard) or went (it is heard no more). */
  onOfferChange(): void;
}

export interface ClaudeModelSwitch {
  /** The switch, while the mod is heard; undefined otherwise, and then a host offers none. */
  service(): AgentModelSwitchService | undefined;
  /** Answer one request of the mod's: at once when a change waits, else when one comes or the hold is over. */
  answer(poll: Readonly<Record<string, unknown>>, closed: AbortSignal): Promise<ModelSwitchAnswer>;
  /** The effort level Claude's status line shows; null when it shows none. */
  effortShown(level: string | null): void;
  /** The binding or its bridge is gone: the offer goes, and whatever is open is ended. */
  dispose(): void;
}

function askFor(request: AgentModelSwitchRequest): ModelSwitchAsk | undefined {
  if (request.kind === 'model') return MODEL_WORD.test(request.modelId) ? { model: request.modelId } : undefined;
  if (request.controlId !== EFFORT_CONTROL) return undefined;
  if (!EFFORT_WORD.test(request.value) || EFFORT_VERBS.has(request.value)) return undefined;
  return { effort: request.value };
}

/** Claude Code's words for a refusal as one clause: on one line, without the call an error names, without a period. */
function clause(reason: unknown): string {
  const text = typeof reason === 'string' ? reason.replace(/\s+/g, ' ').trim() : '';
  const said = text.replace(/^.*?\$\.(?:config\.set|command\.run): /, '').replace(/\.$/, '');
  return said.length === 0 ? 'Claude Code gave no reason' : said.slice(0, MAX_REASON_CHARS);
}

function rejected(reason: string, retryable?: false): AgentModelSwitchReceipt {
  return { status: 'rejected', reason, ...(retryable === undefined ? {} : { retryable }) };
}

export function createClaudeModelSwitch(options: ClaudeModelSwitchOptions): ClaudeModelSwitch {
  let heard = false;
  let disposed = false;
  let lapse: NodeJS.Timeout | undefined;
  /** The mod's open request. Claude Code replaces a mod it reloads, so a newer request always stands for an older. */
  let open: { nonce: string; end(answer: ModelSwitchAnswer): void } | undefined;
  /** The change the mod is to make, and the request it was handed to once there was one. */
  let change:
    | { ask: ModelSwitchAsk; nonce?: string; end(outcome: Pick<ModelSwitchOutcome, 'took' | 'reason'>): void }
    | undefined;
  let shown: string | null | undefined;
  let onShown: (() => void) | undefined;
  let active = false;

  const setHeard = (next: boolean): void => {
    if (heard === next) return;
    heard = next;
    if (!disposed) options.onOfferChange();
  };

  /** Hand the waiting change to the open request, when there are both. */
  const handOver = (): void => {
    if (open === undefined || change === undefined || change.nonce !== undefined) return;
    change.nonce = open.nonce;
    open.end({ ask: change.ask });
  };

  const made = (ask: ModelSwitchAsk): Promise<Pick<ModelSwitchOutcome, 'took' | 'reason'>> =>
    new Promise((resolve) => {
      const timer = setTimeout(() => {
        change?.end({
          took: false,
          reason:
            change.nonce === undefined
              ? 'Claude Code is not listening for a change now'
              : 'Claude Code did not answer in time, and may still make the change',
        });
      }, CLAUDE_MODEL_SWITCH_ANSWER_MS);
      change = {
        ask,
        end: (outcome) => {
          clearTimeout(timer);
          change = undefined;
          resolve(outcome);
        },
      };
      handOver();
    });

  /** Resolves once the status line shows `level`, or its time to is up. */
  const settledOn = (level: string): Promise<void> =>
    new Promise((resolve) => {
      const end = (): void => {
        clearTimeout(timer);
        onShown = undefined;
        resolve();
      };
      const timer = setTimeout(end, CLAUDE_MODEL_SWITCH_SHOWN_MS);
      onShown = () => {
        if (disposed || shown === level) end();
      };
      onShown();
    });

  const service: AgentModelSwitchService = {
    offer: OFFER,
    // The model is a setting, so nothing of the session's stands in its way: not a turn, a dialog or a draft.
    takesWhileBusy: (request) => request.kind === 'model',
    async submit(request) {
      if (disposed) return rejected(DISPOSED, false);
      const ask = askFor(request);
      if (ask === undefined) return rejected('not a model or an effort level Claude can be asked for', false);
      if (active) return rejected('another model switch is active');
      const blocked = ask.effort === undefined ? undefined : options.blocked();
      if (blocked !== undefined) return rejected(blocked);
      active = true;
      try {
        const outcome = await made(ask);
        if (outcome.took && ask.effort !== undefined) await settledOn(ask.effort);
        if (disposed) return rejected(DISPOSED, false);
        if (!outcome.took) return rejected(clause(outcome.reason));
        if (ask.effort !== undefined && shown !== ask.effort) {
          return rejected(shown ? `Claude Code still shows effort ${shown}` : 'Claude Code shows no effort level');
        }
        return { status: 'sent' };
      } finally {
        active = false;
      }
    },
  };

  return {
    service: () => (heard ? service : undefined),

    answer(poll, closed) {
      const { nonce, outcome } = poll as { nonce?: unknown; outcome?: Partial<ModelSwitchOutcome> | null };
      if (disposed || closed.aborted || typeof nonce !== 'string' || !NONCE.test(nonce)) return Promise.resolve({});
      if (change?.nonce !== undefined && outcome?.nonce === change.nonce) {
        change.end({ took: outcome.took === true, reason: outcome.reason });
      }
      open?.end({});
      return new Promise((resolve) => {
        const end = (answer: ModelSwitchAnswer): void => {
          clearTimeout(hold);
          closed.removeEventListener('abort', gone);
          open = undefined;
          lapse = setTimeout(() => setHeard(false), CLAUDE_MODEL_SWITCH_LAPSE_MS);
          resolve(answer);
        };
        const gone = (): void => end({});
        const hold = setTimeout(() => end({}), CLAUDE_MODEL_SWITCH_HOLD_MS);
        closed.addEventListener('abort', gone);
        clearTimeout(lapse);
        open = { nonce, end };
        setHeard(true);
        handOver();
      });
    },

    effortShown(level) {
      shown = level;
      onShown?.();
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      open?.end({});
      clearTimeout(lapse);
      heard = false;
      change?.end({ took: false });
      onShown?.();
    },
  };
}
