import { describe, expect, it } from 'vitest';
import type { PromptReceipt } from '@vibefield/puppeteer-core';
import { AppServerError } from '../transport/app-server-client.js';
import { CodexPromptService, type CodexPromptServiceOptions } from './prompt.js';

function service(options: Partial<CodexPromptServiceOptions> = {}) {
  const asked: { method: string; params: Record<string, unknown> }[] = [];
  const prompts = new CodexPromptService({
    request: async (method, params) => {
      asked.push({ method, params });
      return {};
    },
    runtimeSessionId: () => 'thread-1',
    isDisposed: () => false,
    ...options,
  });
  return { prompts, asked, id: (at = 0) => asked[at]?.params.clientUserMessageId as string };
}

/** Codex's own record of a message, as the connection hears it. */
const recorded = (clientId: string | null, turnId = 'turn-1') => ({
  threadId: 'thread-1',
  turnId,
  item: { type: 'userMessage', id: 'item-1', clientId, content: [{ type: 'text', text: 'hello' }] },
});
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('CodexPromptService', () => {
  it('refuses a disposed session for good, without asking the app-server', async () => {
    const { prompts, asked } = service({ isDisposed: () => true });

    await expect(prompts.submit({ text: 'hello' })).resolves.toEqual({
      status: 'rejected',
      reason: 'codex session is disposed',
      retryable: false,
    });
    expect(asked).toEqual([]);
  });

  it('gives a message an id no other session of the thread ever gave one', async () => {
    const earlier = service();
    const later = service();
    void earlier.prompts.submit({ text: 'hello' });
    const waiting = later.prompts.submit({ text: 'hello', confirmationTimeoutMs: 20 });
    await flush();

    expect(earlier.id()).toMatch(/^puppeteer-[0-9a-f-]{36}$/);
    expect(later.id()).not.toBe(earlier.id());
    // The thread says an older message of the same words again: it is not this one.
    later.prompts.observe('item/completed', recorded(earlier.id()));
    await expect(waiting).resolves.toMatchObject({ status: 'uncertain' });
    earlier.prompts.dispose();
  });

  it("confirms a message on Codex's own record of it alone, with the turn that took it", async () => {
    const { prompts, id } = service();
    let receipt: PromptReceipt | undefined;
    void prompts.submit({ text: 'hello' }).then((settled) => (receipt = settled));
    await flush();

    prompts.observe('item/started', recorded(id()));
    prompts.observe('item/completed', recorded(null));
    prompts.observe('item/completed', recorded('typed-in-the-terminal'));
    prompts.observe('item/completed', { ...recorded(id()), item: { type: 'agentMessage', clientId: id() } });
    prompts.observe('turn/completed', { turn: { id: 'turn-1' } });
    await flush();
    expect(receipt).toBeUndefined();

    prompts.observe('item/completed', recorded(id(), 'turn-7'));
    await flush();
    expect(receipt).toEqual({ status: 'confirmed', turnId: 'turn-7' });
  });

  it.each([
    ['Review', 'Codex takes no message while a review is running'],
    ['Compact', 'Codex takes no message while it compacts the conversation'],
    // A kind this adapter has no words for keeps Codex's own.
    ['Later', 'failed to submit turn input: ActiveTurnNotSteerable { turn_kind: Later }'],
  ])(
    'says why Codex refused a message during a turn that takes none (%s), and leaves it retryable',
    async (kind, reason) => {
      const message = `failed to submit turn input: ActiveTurnNotSteerable { turn_kind: ${kind} }`;
      const { prompts } = service({ request: () => Promise.reject(new AppServerError({ code: -32603, message })) });
      await expect(prompts.submit({ text: 'hello' })).resolves.toEqual({ status: 'rejected', reason });
    },
  );

  it('says a message Codex took and has not recorded waits in the running turn', async () => {
    const { prompts } = service();
    await expect(prompts.submit({ text: 'hello', confirmationTimeoutMs: 10 })).resolves.toEqual({
      status: 'uncertain',
      reason:
        'Codex took the message and has not recorded it within 10ms: a running turn reads it at its next step, and drops it if it is stopped first',
    });
  });

  it('asks for the settings its owner names, and sends nothing for a session disposed while they were read', async () => {
    // The thread the words are for stays theirs, though another one is observed by the time the settings are read.
    let thread = 'thread-1';
    const named = service({
      runtimeSessionId: () => thread,
      turnSettings: async () => {
        thread = 'thread-2';
        return { summary: 'auto' };
      },
    });
    void named.prompts.submit({ text: 'hello' });
    await flush();
    expect(named.asked).toEqual([
      {
        method: 'turn/start',
        params: {
          threadId: 'thread-1',
          input: [{ type: 'text', text: 'hello' }],
          clientUserMessageId: named.id(),
          summary: 'auto',
        },
      },
    ]);
    named.prompts.dispose();

    let disposed = false;
    const gone = service({
      isDisposed: () => disposed,
      turnSettings: async () => {
        disposed = true;
        return {};
      },
    });
    await expect(gone.prompts.submit({ text: 'hello' })).resolves.toMatchObject({ status: 'rejected' });
    expect(gone.asked).toEqual([]);
  });
});
