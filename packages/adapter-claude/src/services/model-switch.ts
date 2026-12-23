import type {
  AgentModelSwitchOffer,
  AgentModelSwitchReceipt,
  AgentModelSwitchRequest,
  AgentModelSwitchService,
} from '@vibefield/puppeteer-core';
import type { SessionModAsk } from '../launch/session-mod.js';
import type { ClaudeSessionMod } from './session-mod.js';

/**
 * Changing a running Claude session's model or effort through the mod its launch loaded
 * (`launch/session-mod.ts`), and only through it. Nothing here writes to the terminal: Claude's own `/model` and
 * `/effort` typed there join whatever the person has half written, and the two are sent to the model as one message.
 *
 * The offer stands exactly while the mod is heard (`session-mod.ts`), so a session without one offers no switch.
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

/** How long the status line is given to show an effort the command was run for. */
export const CLAUDE_MODEL_SWITCH_SHOWN_MS = 3_000;
const DISPOSED = 'the agent binding is disposed';

export interface ClaudeModelSwitchOptions {
  /** What makes the change. */
  mod: Pick<ClaudeSessionMod, 'heard' | 'ask'>;
  /** Why an effort may not be asked for now (a prompt injection in flight, a native dialog pending), or undefined. */
  blocked(): string | undefined;
}

export interface ClaudeModelSwitch {
  /** The switch, while the mod is heard; undefined otherwise, and then a host offers none. */
  service(): AgentModelSwitchService | undefined;
  /** The effort level Claude's status line shows; null when it shows none. */
  effortShown(level: string | null): void;
  /** The binding or its bridge is gone: a switch still waiting for the status line waits no longer. */
  dispose(): void;
}

function askFor(request: AgentModelSwitchRequest): SessionModAsk | undefined {
  if (request.kind === 'model') return MODEL_WORD.test(request.modelId) ? { model: request.modelId } : undefined;
  if (request.controlId !== EFFORT_CONTROL) return undefined;
  if (!EFFORT_WORD.test(request.value) || EFFORT_VERBS.has(request.value)) return undefined;
  return { effort: request.value };
}

function rejected(reason: string, retryable?: false): AgentModelSwitchReceipt {
  return { status: 'rejected', reason, ...(retryable === undefined ? {} : { retryable }) };
}

export function createClaudeModelSwitch(options: ClaudeModelSwitchOptions): ClaudeModelSwitch {
  let disposed = false;
  let shown: string | null | undefined;
  let onShown: (() => void) | undefined;
  let active = false;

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
        const reply = await options.mod.ask(ask);
        if (reply.took && ask.effort !== undefined) await settledOn(ask.effort);
        if (disposed) return rejected(DISPOSED, false);
        if (!reply.took) {
          return rejected(reply.unanswered ? `${reply.reason}, and may still make the change` : reply.reason);
        }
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
    service: () => (options.mod.heard() ? service : undefined),

    effortShown(level) {
      shown = level;
      onShown?.();
    },

    dispose() {
      disposed = true;
      onShown?.();
    },
  };
}
