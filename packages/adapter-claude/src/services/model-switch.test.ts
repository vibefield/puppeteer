import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentModelSwitchReceipt, AgentModelSwitchRequest } from '@vibefield/puppeteer-core';
import type { SessionModAnswer, SessionModOutcome } from '../launch/session-mod.js';
import { CLAUDE_MODEL_SWITCH_SHOWN_MS, createClaudeModelSwitch } from './model-switch.js';
import {
  CLAUDE_SESSION_MOD_ANSWER_MS,
  CLAUDE_SESSION_MOD_HOLD_MS,
  CLAUDE_SESSION_MOD_LAPSE_MS,
  createClaudeSessionMod,
} from './session-mod.js';

const model = (modelId: string): AgentModelSwitchRequest => ({ kind: 'model', modelId });
const effort = (value: string): AgentModelSwitchRequest => ({ kind: 'control', controlId: 'effort', value });
const ultracode = (value: string): AgentModelSwitchRequest => ({ kind: 'control', controlId: 'ultracode', value });

/** One switch, with the test as the mod that asks it. */
function claude() {
  let blocked: string | undefined;
  let nonces = 0;
  const offered: boolean[] = [];
  const mod = createClaudeSessionMod({ onChange: () => offered.push(modelSwitch.service() !== undefined) });
  const modelSwitch = createClaudeModelSwitch({ mod, blocked: () => blocked });
  return {
    mod,
    modelSwitch,
    dispose: () => {
      mod.dispose();
      modelSwitch.dispose();
    },
    /** Whether the switch was offered, each time it was said to have changed. */
    offered,
    block: (reason: string | undefined) => (blocked = reason),
    submit: (request: AgentModelSwitchRequest): Promise<AgentModelSwitchReceipt> =>
      modelSwitch.service()!.submit(request),
    /** One request of the mod's, saying how the last change went when there was one. */
    poll: (outcome?: SessionModOutcome, isUltracode?: boolean | null) => {
      nonces += 1;
      const nonce = `nonce-${nonces}`;
      const connection = new AbortController();
      const answer = mod.answer(
        { session_id: 'session', nonce, ultracode: isUltracode, ...(outcome === undefined ? {} : { outcome }) },
        connection.signal,
      );
      let answered: SessionModAnswer | undefined;
      void answer.then((value) => (answered = value));
      return { nonce, answer, close: () => connection.abort(), answered: () => answered };
    },
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('createClaudeModelSwitch', () => {
  it('is offered once the mod is heard, and says Claude keeps a switch as its default', () => {
    const { modelSwitch, offered, poll } = claude();
    expect(modelSwitch.service()).toBeUndefined();
    poll();
    expect(modelSwitch.service()?.offer).toEqual({ model: true, controls: ['effort'], persistence: 'default' });
    expect(offered).toEqual([true]);
  });

  it('offers Ultracode once the mod speaks of it, and says whether it is on where that is known', () => {
    const { modelSwitch, poll } = claude();
    const service = () => modelSwitch.service()!;
    const offer = { model: true, controls: ['effort', 'mode'], persistence: 'default' };
    poll(undefined, null);
    expect(service().offer).toEqual(offer);
    poll(undefined, true);
    expect(service().offer).toEqual({ ...offer, now: { mode: 'on' } });
    poll(undefined, false);
    expect(service().offer).toEqual({ ...offer, now: { mode: 'off' } });
  });

  it('turns Ultracode on and off, with nothing of the status line to wait for', async () => {
    const { modelSwitch, submit, poll } = claude();
    let open = poll(undefined, false);
    for (const [value, isOn] of [
      ['on', true],
      ['off', false],
    ] as const) {
      const receipt = submit(ultracode(value));
      await expect(open.answer).resolves.toEqual({ ask: { ultracode: value } });
      open = poll({ nonce: open.nonce, took: true }, isOn);
      await expect(receipt).resolves.toEqual({ status: 'sent' });
      expect(modelSwitch.service()!.offer.now).toEqual({ mode: value });
    }
    const refused = submit(ultracode('on'));
    await open.answer;
    poll({ nonce: open.nonce, took: false, reason: "Ultracode isn't available on claude-haiku-4-5" }, false);
    await expect(refused).resolves.toEqual({
      status: 'rejected',
      reason: "Ultracode isn't available on claude-haiku-4-5",
    });
    expect(modelSwitch.service()!.offer.now).toEqual({ mode: 'off' });
  });

  it('answers the open request with the change, and `sent` only once Claude took it', async () => {
    const { submit, poll } = claude();
    const open = poll();
    const receipt = submit(model('sonnet[1m]'));
    const settled = vi.fn();
    void receipt.then(settled);
    await expect(open.answer).resolves.toEqual({ ask: { model: 'sonnet[1m]' } });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(settled).not.toHaveBeenCalled();
    poll({ nonce: open.nonce, took: true });
    await expect(receipt).resolves.toEqual({ status: 'sent' });
  });

  it('gives a change to the next request when none is open', async () => {
    const { submit, poll } = claude();
    const first = poll();
    first.close();
    const receipt = submit(model('opus'));
    await vi.advanceTimersByTimeAsync(CLAUDE_SESSION_MOD_ANSWER_MS - 100);
    const second = poll();
    await expect(second.answer).resolves.toEqual({ ask: { model: 'opus' } });
    poll({ nonce: second.nonce, took: true });
    await expect(receipt).resolves.toEqual({ status: 'sent' });
    expect(first.answered()).toEqual({});
  });

  it('says an effort is sent once the status line shows it, before or after Claude answered the command', async () => {
    const { modelSwitch, submit, poll } = claude();
    modelSwitch.effortShown('high');
    const first = poll();
    const after = submit(effort('low'));
    await expect(first.answer).resolves.toEqual({ ask: { effort: 'low' } });
    const second = poll({ nonce: first.nonce, took: true });
    const settled = vi.fn();
    void after.then(settled);
    await vi.advanceTimersByTimeAsync(CLAUDE_MODEL_SWITCH_SHOWN_MS - 1);
    expect(settled).not.toHaveBeenCalled();
    modelSwitch.effortShown('low');
    await expect(after).resolves.toEqual({ status: 'sent' });

    const before = submit(effort('max'));
    await second.answer;
    modelSwitch.effortShown('max');
    poll({ nonce: second.nonce, took: true });
    await expect(before).resolves.toEqual({ status: 'sent' });
  });

  it('says so when Claude ran the effort command and shows another level, or none', async () => {
    const { modelSwitch, submit, poll } = claude();
    let open = poll();
    for (const [shown, reason] of [
      [undefined, 'Claude Code shows no effort level'],
      ['high', 'Claude Code still shows effort high'],
      [null, 'Claude Code shows no effort level'],
    ] as const) {
      if (shown !== undefined) modelSwitch.effortShown(shown);
      const receipt = submit(effort('low'));
      await open.answer;
      open = poll({ nonce: open.nonce, took: true });
      await vi.advanceTimersByTimeAsync(CLAUDE_MODEL_SWITCH_SHOWN_MS);
      await expect(receipt).resolves.toEqual({ status: 'rejected', reason });
    }
  });

  it("carries Claude Code's refusal as one clause", async () => {
    const { submit, poll } = claude();
    let open = poll();
    for (const [reason, said] of [
      ['takes one of: default,\n  sonnet.', 'takes one of: default, sonnet'],
      ['HooksError: puppeteer-session: $.command.run: no command named /effort', 'no command named /effort'],
      ['working', 'working'],
      ['x'.repeat(400), 'x'.repeat(300)],
      ['  ', 'Claude Code gave no reason'],
      [undefined, 'Claude Code gave no reason'],
    ] as const) {
      const receipt = submit(model('opus'));
      await open.answer;
      open = poll({ nonce: open.nonce, took: false, reason });
      await expect(receipt).resolves.toEqual({ status: 'rejected', reason: said });
    }
  });

  it('takes a change back when no request came for it', async () => {
    const { submit, poll } = claude();
    poll().close();
    const receipt = submit(model('opus'));
    await vi.advanceTimersByTimeAsync(CLAUDE_SESSION_MOD_ANSWER_MS);
    await expect(receipt).resolves.toEqual({
      status: 'rejected',
      reason: 'Claude Code is not listening now',
    });
    const late = poll();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(late.answered()).toBeUndefined();
  });

  it('says a change that was handed over and not answered may still be made, and takes its late answer for no other', async () => {
    const { submit, poll } = claude();
    const open = poll();
    const receipt = submit(model('opus'));
    await vi.advanceTimersByTimeAsync(CLAUDE_SESSION_MOD_ANSWER_MS);
    await expect(receipt).resolves.toEqual({
      status: 'rejected',
      reason: 'Claude Code did not answer in time, and may still make the change',
    });
    const second = submit(model('haiku'));
    const settled = vi.fn();
    void second.then(settled);
    const late = poll({ nonce: open.nonce, took: true });
    await expect(late.answer).resolves.toEqual({ ask: { model: 'haiku' } });
    await vi.advanceTimersByTimeAsync(100);
    expect(settled).not.toHaveBeenCalled();
    poll({ nonce: late.nonce, took: true });
    await expect(second).resolves.toEqual({ status: 'sent' });
  });

  it('asks for one change at a time', async () => {
    const { submit, poll } = claude();
    const open = poll();
    const first = submit(model('opus'));
    await expect(submit(effort('low'))).resolves.toEqual({
      status: 'rejected',
      reason: 'another model switch is active',
    });
    poll({ nonce: open.nonce, took: true });
    await expect(first).resolves.toEqual({ status: 'sent' });
  });

  it('asks for the model whatever stands in the session, and for the rest only with nothing in its way', async () => {
    const { modelSwitch, submit, poll, block } = claude();
    const open = poll();
    expect(modelSwitch.service()!.takesWhileBusy!(model('opus'))).toBe(true);
    block('native permission dialog pending');
    for (const request of [effort('low'), ultracode('on')]) {
      expect(modelSwitch.service()!.takesWhileBusy!(request)).toBe(false);
      await expect(submit(request)).resolves.toEqual({
        status: 'rejected',
        reason: 'native permission dialog pending',
      });
    }
    expect(open.answered()).toBeUndefined();
    const receipt = submit(model('opus'));
    await expect(open.answer).resolves.toEqual({ ask: { model: 'opus' } });
    poll({ nonce: open.nonce, took: true });
    await expect(receipt).resolves.toEqual({ status: 'sent' });
  });

  it('asks nothing for a word that is not a model, a level, or a control it knows', async () => {
    const { submit, poll } = claude();
    const open = poll();
    const refused = {
      status: 'rejected',
      reason: 'not a model, an effort level or a mode Claude can be asked for',
      retryable: false,
    };
    for (const modelId of ['', 'opus\r/exit', 'opus now', '-opus', 'opus;ls'])
      await expect(submit(model(modelId))).resolves.toEqual(refused);
    for (const value of ['', 'High', 'status', 'ultracode', 'auto', 'unset', 'high\r', 'max on'])
      await expect(submit(effort(value))).resolves.toEqual(refused);
    for (const value of ['', 'On', 'true', 'on low', 'off\r'])
      await expect(submit(ultracode(value))).resolves.toEqual(refused);
    await expect(submit({ kind: 'control', controlId: 'thinking', value: 'on' })).resolves.toEqual(refused);
    await vi.advanceTimersByTimeAsync(0);
    expect(open.answered()).toBeUndefined();
  });

  it('holds a request, ends it empty, and stops offering once the mod has not come back', async () => {
    const { modelSwitch, offered, poll } = claude();
    const open = poll();
    await vi.advanceTimersByTimeAsync(CLAUDE_SESSION_MOD_HOLD_MS - 1);
    expect(open.answered()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(open.answered()).toEqual({});
    await vi.advanceTimersByTimeAsync(CLAUDE_SESSION_MOD_LAPSE_MS - 1);
    poll().close();
    await vi.advanceTimersByTimeAsync(CLAUDE_SESSION_MOD_LAPSE_MS - 1);
    expect(offered).toEqual([true]);
    await vi.advanceTimersByTimeAsync(1);
    expect(modelSwitch.service()).toBeUndefined();
    poll();
    expect(offered).toEqual([true, false, true]);
  });

  it('answers the newest request: Claude Code loads a changed mod again and may leave the older one asking', async () => {
    const { submit, poll } = claude();
    const older = poll();
    const newer = poll();
    await expect(older.answer).resolves.toEqual({});
    // The older one's connection ending says nothing of the newer.
    older.close();
    void submit(model('opus'));
    await expect(newer.answer).resolves.toEqual({ ask: { model: 'opus' } });
  });

  it('answers what is not a request of the mod with nothing, and offers nothing for it', async () => {
    const { mod, offered } = claude();
    const { signal } = new AbortController();
    for (const nonce of [undefined, 7, '', 'two\nlines', 'x'.repeat(129)])
      await expect(mod.answer({ session_id: 'session', nonce }, signal)).resolves.toEqual({});
    await expect(mod.answer({ nonce: 'gone' }, AbortSignal.abort())).resolves.toEqual({});
    expect(offered).toEqual([]);
  });

  it('ends whatever is open when the binding goes, offers nothing more, and leaves no timer', async () => {
    const { modelSwitch, offered, poll, dispose } = claude();
    const held = poll();
    const unasked = modelSwitch.service()!;
    dispose();
    await expect(held.answer).resolves.toEqual({});
    expect(modelSwitch.service()).toBeUndefined();
    const gone = { status: 'rejected', reason: 'the agent binding is disposed', retryable: false };
    await expect(unasked.submit(model('opus'))).resolves.toEqual(gone);
    await expect(poll().answer).resolves.toEqual({});
    expect(offered).toEqual([true]);
    expect(vi.getTimerCount()).toBe(0);

    for (const request of [model('opus'), effort('low')]) {
      const other = claude();
      const open = other.poll();
      const waiting = other.submit(request);
      await open.answer;
      if (request.kind === 'control') other.poll({ nonce: open.nonce, took: true });
      await vi.advanceTimersByTimeAsync(0);
      other.dispose();
      await expect(waiting).resolves.toEqual(gone);
      expect(vi.getTimerCount()).toBe(0);
    }
  });
});
