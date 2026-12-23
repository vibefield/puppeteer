import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionModAnswer, SessionModOutcome } from '../launch/session-mod.js';
import { CLAUDE_SESSION_MOD_ANSWER_MS, createClaudeSessionMod, type SessionModReply } from './session-mod.js';

/** The host's end, with the test as the mod that asks it. The rest of it is told in `model-switch.test.ts`. */
function host() {
  let nonces = 0;
  const mod = createClaudeSessionMod({ onHeardChange: () => undefined });
  return {
    mod,
    poll: (outcome?: SessionModOutcome, window?: unknown) => {
      nonces += 1;
      const nonce = `nonce-${nonces}`;
      let answered: SessionModAnswer | undefined;
      void mod
        .answer(
          { session_id: 'session', nonce, window, ...(outcome === undefined ? {} : { outcome }) },
          new AbortController().signal,
        )
        .then((value) => (answered = value));
      return { nonce, answered: () => answered };
    },
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());
const settled = () => vi.advanceTimersByTimeAsync(0);

describe('createClaudeSessionMod', () => {
  it('asks for one thing after the other, each once the mod has said how the one before it went', async () => {
    const { mod, poll } = host();
    const replies: SessionModReply[] = [];
    for (const ask of [{ draft: 'aside' }, { model: 'opus' }, { draft: 'sent' }] as const)
      void mod.ask(ask).then((reply) => replies.push(reply));
    const first = poll();
    await settled();
    expect(first.answered()).toEqual({ ask: { draft: 'aside' } });
    const second = poll({ nonce: first.nonce, took: true, aside: true });
    await settled();
    expect(second.answered()).toEqual({ ask: { model: 'opus' } });
    const third = poll({ nonce: second.nonce, took: false, reason: 'no such model' });
    await settled();
    expect(third.answered()).toEqual({ ask: { draft: 'sent' } });
    expect(replies).toEqual([
      { took: true, aside: true },
      { took: false, reason: 'no such model' },
    ]);
  });

  it('hands on what the window holds as it came', async () => {
    const { mod, poll } = host();
    const { nonce } = poll();
    const reply = mod.ask({ context: true });
    await settled();
    const context = { rawMaxTokens: 400_000, categories: [], memoryFiles: [], skills: [], mcpTools: [] };
    poll({ nonce, took: true, context });
    await expect(reply).resolves.toEqual({ took: true, context });
  });

  it('keeps the window the mod said last', () => {
    const { mod, poll } = host();
    const said = [1_000_000, undefined, 0, 1.5, '400k', 400_000, undefined].map((window) => {
      poll(undefined, window);
      return mod.window();
    });
    expect(said).toEqual([1_000_000, 1_000_000, 1_000_000, 1_000_000, 1_000_000, 400_000, 400_000]);
  });

  it('has a draft put back that was set aside too late, before it asks for anything else', async () => {
    const { mod, poll } = host();
    const open = poll();
    const late = mod.ask({ draft: 'aside' });
    await vi.advanceTimersByTimeAsync(CLAUDE_SESSION_MOD_ANSWER_MS);
    await expect(late).resolves.toEqual({
      took: false,
      reason: 'Claude Code did not answer in time',
      unanswered: true,
    });
    void mod.ask({ draft: 'aside' });
    await settled();
    const back = poll({ nonce: open.nonce, took: true, aside: true });
    await settled();
    expect(back.answered()).toEqual({ ask: { draft: 'back' } });
    const next = poll({ nonce: back.nonce, took: true });
    await settled();
    expect(next.answered()).toEqual({ ask: { draft: 'aside' } });
  });

  it('has a draft put back that an earlier host had set aside', async () => {
    const { mod, poll } = host();
    const found = poll({ nonce: 'of-the-earlier-host', took: true, aside: true });
    await settled();
    expect(found.answered()).toEqual({ ask: { draft: 'back' } });
    expect(mod.heard()).toBe(true);
  });

  it('asks nothing once the binding is gone, and ends what waits', async () => {
    const { mod, poll } = host();
    const gone = { took: false, reason: 'the agent binding is disposed' };
    poll();
    const asked = mod.ask({ draft: 'aside' });
    const waiting = mod.ask({ draft: 'sent' });
    await settled();
    mod.dispose();
    await expect(asked).resolves.toEqual(gone);
    await expect(waiting).resolves.toEqual(gone);
    await expect(mod.ask({ draft: 'aside' })).resolves.toEqual(gone);
    expect(vi.getTimerCount()).toBe(0);
  });
});
