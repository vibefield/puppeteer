import { randomUUID } from 'node:crypto';
import type { PromptReceipt, PromptSubmission } from '@vibefield/puppeteer-core';
import { AppServerRequestTimeoutError } from '../transport/app-server-client.js';
import { asCodexModelProviderRefusal } from '../transport/model-provider-error.js';

/**
 * The first 0.x release whose native TUI can share its thread with prompts handed over by `turn/start`. Its TUI
 * - tells the thread at once what a person changes in it, the model, effort, plan mode and permissions (0.133.0), so a
 *   turn that names none of them runs as the person chose;
 * - hears a message back with the `clientId` it was sent under (0.136.0), which is what confirms it;
 * - takes control characters out of a message before it draws it (0.144.0). A paste is cleaned on its way in, but what
 *   is handed over is not, and an older TUI would write an escape sequence in it to the person's terminal.
 */
export const CODEX_HAND_OVER_SINCE = 144;

/** Codex's refusal during a turn that takes no message. Read for its words alone: any other text is passed on as it is. */
const NOT_STEERABLE = /ActiveTurnNotSteerable \{ turn_kind: (\w+)/u;
const NOT_STEERABLE_TURNS: ReadonlyMap<string | undefined, string> = new Map([
  ['Review', 'Codex takes no message while a review is running'],
  ['Compact', 'Codex takes no message while it compacts the conversation'],
]);

const rec = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

interface PendingPrompt {
  resolve: (receipt: PromptReceipt) => void;
  timer?: ReturnType<typeof setTimeout>;
}

export interface CodexPromptServiceOptions {
  request(method: string, params: Record<string, unknown>): Promise<unknown>;
  runtimeSessionId(): string;
  isDisposed(): boolean;
  /** What a turn the words start asks for beside them. Everything left out stays as the thread has it. */
  turnSettings?(): Promise<Record<string, unknown>>;
}

/**
 * Hands a prompt to Codex's thread with `turn/start`, and answers with what became of it:
 * - `confirmed` when the thread recorded it, by the client id it was sent under, with the turn that took it.
 * - `rejected` when Codex refused it. A review and a compaction take no message, and nothing of it is kept.
 * - `uncertain` when Codex took it and has not recorded it in time. A running turn takes a message at its next step,
 *   after the model's answer or an open question, and one that is stopped first drops it (0.179.0, findings C12).
 */
export class CodexPromptService {
  private readonly pending = new Map<string, PendingPrompt>();

  constructor(private readonly options: CodexPromptServiceOptions) {}

  /** A notification as the connection hears it, never one read from a thread's history. */
  observe(method: string, params: Record<string, unknown>): void {
    const item = rec(params.item);
    if (method !== 'item/completed' || item?.type !== 'userMessage' || typeof item.clientId !== 'string') return;
    this.confirm(item.clientId, typeof params.turnId === 'string' ? params.turnId : undefined);
  }

  confirm(clientUserMessageId: string, turnId?: string): void {
    this.settle(clientUserMessageId, { status: 'confirmed', turnId });
  }

  transportClosed(): void {
    this.settleAll('app-server transport closed before matching clientUserMessageId arrived');
  }

  dispose(): void {
    this.settleAll('codex session disposed before matching clientUserMessageId arrived');
  }

  async submit(submission: PromptSubmission): Promise<PromptReceipt> {
    // The thread these words are for: a TUI can move to another one while its settings are read.
    const threadId = this.options.runtimeSessionId();
    const settings = await this.options.turnSettings?.();
    if (this.options.isDisposed()) return { status: 'rejected', reason: 'codex session is disposed', retryable: false };
    // Never an id another session of this thread gave: a resumed thread still holds the messages of the ones before.
    const clientUserMessageId = `puppeteer-${randomUUID()}`;
    let resolveReceipt!: (receipt: PromptReceipt) => void;
    const receipt = new Promise<PromptReceipt>((resolve) => {
      resolveReceipt = resolve;
    });
    this.pending.set(clientUserMessageId, { resolve: resolveReceipt });

    try {
      await this.options.request('turn/start', {
        threadId,
        input: [{ type: 'text', text: submission.text }],
        clientUserMessageId,
        ...settings,
      });
      const pending = this.pending.get(clientUserMessageId);
      if (pending) {
        const timeoutMs = submission.confirmationTimeoutMs ?? 5000;
        pending.timer = setTimeout(() => {
          this.settle(clientUserMessageId, {
            status: 'uncertain',
            reason: `Codex took the message and has not recorded it within ${timeoutMs}ms: a running turn reads it at its next step, and drops it if it is stopped first`,
          });
        }, timeoutMs);
        pending.timer.unref?.();
      }
      return await receipt;
    } catch (error) {
      // A provider admission refusal (0.166.0) is read from its structured data and says what to change.
      const refused = asCodexModelProviderRefusal(error);
      const message = refused instanceof Error ? refused.message : String(refused);
      const reason = NOT_STEERABLE_TURNS.get(NOT_STEERABLE.exec(message)?.[1]) ?? message;
      this.settle(
        clientUserMessageId,
        refused instanceof AppServerRequestTimeoutError
          ? { status: 'uncertain', reason }
          : { status: 'rejected', reason },
      );
      return await receipt;
    }
  }

  private settle(clientUserMessageId: string, receipt: PromptReceipt): void {
    const pending = this.pending.get(clientUserMessageId);
    if (!pending) return;
    this.pending.delete(clientUserMessageId);
    if (pending.timer) clearTimeout(pending.timer);
    pending.resolve(receipt);
  }

  private settleAll(reason: string): void {
    for (const clientUserMessageId of [...this.pending.keys()]) {
      this.settle(clientUserMessageId, { status: 'uncertain', reason });
    }
  }
}
