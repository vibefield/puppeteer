import type { AcpAgent } from '@vibefield/puppeteer-adapter-acp';
import type { AgentModelSwitchReceipt, AgentModelSwitchService } from '@vibefield/puppeteer-core';
import { askGrok } from '../transport/control-request.js';

/**
 * A running Grok session's model and reasoning effort, changed over the ACP connection its control already holds. To
 * Grok both are options of the session: `session/set_config_option`, `model` and `reasoning_effort` (its user guide,
 * 15-agent-mode.md, 1.0.116; public source 1.0.45). Nothing is typed into the pane.
 *
 * Grok answers with the options as they now stand, and tells every client of the leader, its own TUI among them. What
 * it serves afterwards is that word (`model_changed`) and its summary's, never this receipt. A leader keeps a change
 * for the session alone (`agent/handlers/model_switch.rs`), so the offer says `session`.
 *
 * An effort is a setting of the next request, so a turn takes it. A model is not: in the middle of a turn Grok
 * rewrites the conversation's system prompt under it, leaves out the compaction that a model of another family needs,
 * and refuses a model that needs another harness (`session/acp_session_impl/model_switch.rs`).
 */

/** The id of the one control Grok's catalog gives a model (`services/models.ts`). */
const EFFORT_CONTROL = 'effort';
/** Long, because Grok compacts the conversation before it answers a change to a model of another family. */
const ANSWER_MS = 120_000;

function rejected(reason: string, retryable?: false): AgentModelSwitchReceipt {
  return { status: 'rejected', reason, ...(retryable === undefined ? {} : { retryable }) };
}

export function createGrokModelSwitch(
  agent: Pick<Required<AcpAgent>, 'setSessionConfigOption'>,
  sessionId: string,
  answerMs = ANSWER_MS,
): AgentModelSwitchService {
  let active = false;
  return {
    offer: { model: true, controls: [EFFORT_CONTROL], persistence: 'session' },
    takesWhileBusy: (request) => request.kind === 'control',
    async submit(request) {
      if (request.kind === 'control' && request.controlId !== EFFORT_CONTROL) {
        return rejected('Grok has no such control', false);
      }
      if (active) return rejected('another model switch is active');
      active = true;
      const change =
        request.kind === 'model'
          ? { configId: 'model', value: request.modelId }
          : { configId: 'reasoning_effort', value: request.value };
      const answer = await askGrok(() => agent.setSessionConfigOption({ sessionId, ...change }), answerMs);
      active = false;
      if (answer.outcome === 'unanswered') return rejected('Grok did not answer, and may still make the change');
      if (answer.outcome === 'refused') {
        return answer.unsupported
          ? rejected('this Grok does not take a change of its options', false)
          : rejected(`Grok refused the change: ${answer.reason}`);
      }
      // Grok drops an effort its model does not take, and answers as if it had not: the options say what stands.
      if (request.kind === 'control') {
        const effort = answer.result.configOptions?.find(({ id }) => id === change.configId)?.currentValue;
        if (effort === undefined) return rejected('the model Grok runs takes no effort level');
        if (effort !== change.value) return rejected(`Grok still runs effort ${effort}`);
      }
      return { status: 'sent' };
    },
  };
}
