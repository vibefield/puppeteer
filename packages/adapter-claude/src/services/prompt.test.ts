import { describe, expect, it, vi } from 'vitest';
import { createPromptInjector, type PromptReceipt, type PromptSubmission } from './prompt.js';
import type { SessionModReply } from './session-mod.js';
import type { TerminalAutomationOperation, TerminalAutomationResult } from '@vibefield/puppeteer-core';

function harness(defaults?: { defaultConfirmationTimeoutMs?: number; accepted?: boolean }) {
  const operations: TerminalAutomationOperation[] = [];
  const injector = createPromptInjector({
    automate: async (operation) => {
      operations.push(operation);
      return defaults?.accepted === false ? { accepted: false, reason: 'human-input-conflict' } : { accepted: true };
    },
    defaultConfirmationTimeoutMs: defaults?.defaultConfirmationTimeoutMs,
  });
  return { operations, injector };
}

describe('createPromptInjector', () => {
  it('submits one atomic semantic paste-and-submit operation', async () => {
    const { operations, injector } = harness();
    const receiptPromise = injector.submit({ text: 'run the tests' });
    expect(operations).toEqual([{ kind: 'paste', text: 'run the tests', submit: true }]);

    injector.handleTurnStarted('prompt-1', 'run the tests');
    expect(await receiptPromise).toEqual({ status: 'confirmed', turnId: 'prompt-1' });
  });

  it('does NOT misattribute someone else’s turn: mismatched prompts keep waiting', async () => {
    const { injector } = harness({ defaultConfirmationTimeoutMs: 60 });
    const receiptPromise = injector.submit({ text: 'my injected prompt' });

    injector.handleTurnStarted('prompt-user', 'something the human typed');
    // Still active — the mismatch was ignored rather than claimed.
    expect(injector.isActive()).toBe(true);

    const receipt = await receiptPromise;
    expect(receipt.status).toBe('uncertain'); // timed out honestly
  });

  it('normalizes line endings for matching but preserves inner newlines', async () => {
    const { operations, injector } = harness();
    const receiptPromise = injector.submit({ text: 'line one\r\nline two\n' });
    expect(operations[0]).toEqual({ kind: 'paste', text: 'line one\nline two', submit: true });

    injector.handleTurnStarted('p', 'line one\nline two');
    expect((await receiptPromise).status).toBe('confirmed');
  });

  describe('a long paste Claude Code wraps before UserPromptSubmit (2.1.332)', () => {
    const LONG = Array.from(
      { length: 10 },
      (_, index) =>
        `Step ${index + 1}: read the failing test, find the cause, fix it, and run the package suite again.`,
    ).join('\n');
    const wrapped = (text: string, id = 'd2c1') =>
      `\n\n<pasted_content id="${id}">\n${text}\n</pasted_content id="${id}">\n`;

    it('confirms when the whole prompt is our text in one wrapper', async () => {
      const { injector } = harness();
      const receipt = injector.submit({ text: LONG });
      injector.handleTurnStarted('p-long', wrapped(LONG));
      expect(await receipt).toEqual({ status: 'confirmed', turnId: 'p-long' });
    });

    it('confirms across CRLF line endings inside and around the wrapper', async () => {
      const { injector } = harness();
      const receipt = injector.submit({ text: `${LONG}\n` });
      const crlf = LONG.replace(/\n/g, '\r\n');
      injector.handleTurnStarted(
        'p-crlf',
        `\r\n<pasted_content id="7e0b">\r\n${crlf}\r\n</pasted_content id="7e0b">\r\n`,
      );
      expect(await receipt).toEqual({ status: 'confirmed', turnId: 'p-crlf' });
    });

    it('confirms a paste whose own text carries the tag', async () => {
      const { injector } = harness();
      const text = `${LONG}\nThe hook showed </pasted_content id="d2c1"> and <pasted_content id="ab12"> in it.`;
      const receipt = injector.submit({ text });
      injector.handleTurnStarted('p-tags', wrapped(text));
      expect(await receipt).toEqual({ status: 'confirmed', turnId: 'p-tags' });
    });

    it('does not confirm a wrapper around different text', async () => {
      const { injector } = harness({ defaultConfirmationTimeoutMs: 60 });
      const receipt = injector.submit({ text: LONG });
      injector.handleTurnStarted('p-other', wrapped(`${LONG}\nand one more line`));
      expect(injector.isActive()).toBe(true);
      expect((await receipt).status).toBe('uncertain');
    });

    it('does not confirm tags that name two pastes', async () => {
      const { injector } = harness({ defaultConfirmationTimeoutMs: 60 });
      const receipt = injector.submit({ text: LONG });
      injector.handleTurnStarted('p-ids', `\n\n<pasted_content id="d2c1">\n${LONG}\n</pasted_content id="a64d">\n`);
      expect((await receipt).status).toBe('uncertain');
    });

    it('does not confirm our paste joined to a draft: the prompt holds someone else’s text', async () => {
      const { injector } = harness({ defaultConfirmationTimeoutMs: 60 });
      const receipt = injector.submit({ text: LONG });
      injector.handleTurnStarted('p-draft', `a draft already typed\n\n${wrapped(LONG, 'a64d').trimStart()}`);
      expect(injector.isActive()).toBe(true);
      expect((await receipt).status).toBe('uncertain');
    });
  });

  it('rejects concurrent injections instead of interleaving', async () => {
    const { injector } = harness({ defaultConfirmationTimeoutMs: 60 });
    const first = injector.submit({ text: 'first' });
    const second = await injector.submit({ text: 'second' });
    expect(second).toEqual({ status: 'rejected', reason: 'another injection is active' });
    injector.handleTurnStarted('t1', 'first');
    expect((await first).status).toBe('confirmed');
  });

  it('rejects while a native permission dialog is pending', async () => {
    const { operations, injector } = harness();
    injector.setPermissionPending(true);
    expect((await injector.submit({ text: 'blocked' })).status).toBe('rejected');
    expect(operations).toHaveLength(0);

    injector.setPermissionPending(false);
    const receipt = injector.submit({ text: 'now ok' });
    injector.handleTurnStarted('t', 'now ok');
    expect((await receipt).status).toBe('confirmed');
  });

  it('tracks a native question gate independently from permission state', async () => {
    const { operations, injector } = harness();
    injector.setQuestionPending(true);
    expect(await injector.submit({ text: 'cannot bypass the chooser' })).toEqual({
      status: 'rejected',
      reason: 'native question dialog pending',
    });
    expect(operations).toHaveLength(0);

    injector.setPermissionPending(true);
    injector.setQuestionPending(false);
    expect((await injector.submit({ text: 'permission still blocks' })).status).toBe('rejected');
    injector.setPermissionPending(false);

    const receipt = injector.submit({ text: 'both clear' });
    injector.handleTurnStarted('t-clear', 'both clear');
    expect(await receipt).toEqual({ status: 'confirmed', turnId: 't-clear' });
  });

  it('rejects when accepted human input won the daemon ordering race', async () => {
    const { injector } = harness({ accepted: false });
    const receipt = await injector.submit({ text: 'automation prompt' });
    expect(receipt).toEqual({ status: 'rejected', reason: 'human-input-conflict' });
    expect(injector.isActive()).toBe(false);
  });

  it('paste-only stages without Enter and confirms immediately', async () => {
    const { operations, injector } = harness();
    const receipt = await injector.submit({ text: 'staged', mode: 'paste-only' });
    expect(receipt.status).toBe('confirmed');
    expect(operations).toEqual([{ kind: 'paste', text: 'staged', submit: false }]);
  });

  it('rejects empty prompts for good, before touching the terminal', async () => {
    const { operations, injector } = harness();
    expect(await injector.submit({ text: '\n' })).toEqual({
      status: 'rejected',
      reason: 'empty prompt',
      retryable: false,
    });
    expect(operations).toHaveLength(0);
  });

  it('times out as uncertain, never as a false confirmation', async () => {
    const { injector } = harness();
    const receipt: PromptReceipt = await injector.submit({ text: 'lost', confirmationTimeoutMs: 40 });
    expect(receipt.status).toBe('uncertain');
    expect((receipt as { reason: string }).reason).toContain('no matching UserPromptSubmit');
  });

  describe('beside what a person has half written', () => {
    /** A submission through the session's mod: what was asked of it and typed, in order. */
    async function submit(
      options: { heard?: boolean; reply?: SessionModReply; paste?: () => TerminalAutomationResult } = {},
      submission: Partial<PromptSubmission> = {},
    ) {
      const did: string[] = [];
      const injector = createPromptInjector({
        mod: {
          heard: () => options.heard ?? true,
          ask: async ({ draft }) => {
            did.push(`${draft}`);
            return draft === 'aside' ? (options.reply ?? { took: true, aside: true }) : { took: true };
          },
        },
        automate: async (operation) => {
          did.push(operation.kind);
          const result = options.paste?.() ?? { accepted: true };
          if (result.accepted) setTimeout(() => injector.handleTurnStarted('turn', 'from the host'));
          return result;
        },
      });
      const receipt = await injector.submit({ text: 'from the host', ...submission });
      return { did, receipt };
    }

    it('has the draft set aside first, and says when the words went in', async () => {
      await expect(submit()).resolves.toEqual({
        did: ['aside', 'paste', 'sent'],
        receipt: { status: 'confirmed', turnId: 'turn' },
      });
    });

    it('says nothing more to the mod where the prompt was empty', async () => {
      const { did, receipt } = await submit({ reply: { took: true } });
      expect(did).toEqual(['aside', 'paste']);
      expect(receipt.status).toBe('confirmed');
    });

    it('types nothing while a draft stands that cannot be set aside, and carries the reason', async () => {
      const reason = 'the prompt is in shell mode';
      await expect(submit({ reply: { took: false, reason } })).resolves.toEqual({
        did: ['aside'],
        receipt: { status: 'rejected', reason },
      });
    });

    it('has the draft put back at once when the terminal refused the words', async () => {
      const paste = () => ({ accepted: false as const, reason: 'human-input-conflict' });
      await expect(submit({ paste })).resolves.toEqual({
        did: ['aside', 'paste', 'back'],
        receipt: { status: 'rejected', reason: 'human-input-conflict' },
      });
    });

    it('takes words the terminal did not answer for as gone in: they may have', async () => {
      const paste = () => {
        throw new Error('the terminal did not answer');
      };
      await expect(submit({ paste })).resolves.toEqual({
        did: ['aside', 'paste', 'sent'],
        receipt: { status: 'rejected', reason: 'the terminal did not answer' },
      });
    });

    it('pastes as it is where no mod is heard, and where nothing is submitted', async () => {
      await expect(submit({ heard: false })).resolves.toMatchObject({ did: ['paste'] });
      await expect(submit({}, { mode: 'paste-only' })).resolves.toMatchObject({ did: ['paste'] });
    });

    it('asks nothing of the mod before its own gates are passed', async () => {
      const ask = vi.fn();
      const injector = createPromptInjector({ mod: { heard: () => true, ask }, automate: vi.fn() });
      injector.setPermissionPending(true);
      expect((await injector.submit({ text: 'from the host' })).status).toBe('rejected');
      expect(ask).not.toHaveBeenCalled();
    });
  });
});
