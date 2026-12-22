import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppServerError, AppServerRequestTimeoutError } from '../transport/app-server-client.js';
import { CodexTurnStopService } from './turn-stop.js';

const THREAD = 'th-1';

/** A stop over a Codex the test answers by hand, one request at a time. */
function scripted(options: { answerWithinMs?: number } = {}) {
  const asked: Array<{
    method: string;
    params: Record<string, unknown>;
    answer(): void;
    refuse(message: string): void;
    fail(error: Error): void;
  }> = [];
  const state = { threadId: THREAD as string | undefined, disposed: false };
  const service = new CodexTurnStopService({
    request: (method, params) =>
      new Promise((resolve, reject) => {
        asked.push({
          method,
          params,
          answer: () => resolve({}),
          refuse: (message) => reject(new AppServerError({ code: -32600, message })),
          fail: reject,
        });
      }),
    threadId: () => state.threadId,
    isDisposed: () => state.disposed,
    ...options,
  });
  const boundary =
    (method: string) =>
    (turnId: string, threadId: string | undefined = THREAD) =>
      service.observe(method, { ...(threadId === undefined ? {} : { threadId }), turn: { id: turnId } });
  return {
    service,
    state,
    asked,
    /** The turns Codex was asked to stop, in order. */
    turns: () => asked.map(({ params }) => params.turnId),
    started: boundary('turn/started'),
    ended: boundary('turn/completed'),
  };
}

const NONE_RUNS = { accepted: false, reason: 'no turn is running' };

describe('CodexTurnStopService', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is the agent's own control, and no key", () => {
    expect(scripted().service.stop).toEqual({ kind: 'native' });
  });

  it('asks Codex to interrupt the running turn, by its thread and its id', async () => {
    const { service, asked, started } = scripted();
    started('t1');
    const stopped = service.submit();
    expect(asked.map(({ method, params }) => ({ method, params }))).toEqual([
      { method: 'turn/interrupt', params: { threadId: THREAD, turnId: 't1' } },
    ]);
    asked[0]!.answer();
    await expect(stopped).resolves.toEqual({ accepted: true });
  });

  it('asks nothing while no turn of its thread runs', async () => {
    const { service, state, asked, started, ended } = scripted();
    await expect(service.submit()).resolves.toEqual(NONE_RUNS);
    // Another thread's turn, a sub-agent's say, is not this one's.
    started('t-child', 'th-child');
    await expect(service.submit()).resolves.toEqual(NONE_RUNS);
    started('t1');
    // Neither is the end of another turn, whichever thread it is on.
    ended('t-child', 'th-child');
    ended('t0');
    state.threadId = undefined;
    await expect(service.submit()).resolves.toEqual(NONE_RUNS);
    state.threadId = THREAD;
    ended('t1');
    await expect(service.submit()).resolves.toEqual(NONE_RUNS);
    started('t2');
    service.reset();
    await expect(service.submit()).resolves.toEqual(NONE_RUNS);
    expect(asked).toEqual([]);
  });

  it('takes no boundary for its own before a thread is observed', async () => {
    const { service, state, asked } = scripted();
    state.threadId = undefined;
    service.observe('turn/started', { turn: { id: 't-unnamed' } });
    state.threadId = THREAD;
    await expect(service.submit()).resolves.toEqual(NONE_RUNS);
    expect(asked).toEqual([]);
  });

  it("hears a review end, which starts under its reviewer's turn and ends under its own", async () => {
    // `/review` at 0.179.0: the two ids meet only in the start's `rootTurnId` (findings C11).
    const { service, asked, turns } = scripted();
    service.observe('turn/started', { threadId: THREAD, turn: { id: 't-reviewer', rootTurnId: 't-review' } });
    const stopped = service.submit();
    expect(turns()).toEqual(['t-reviewer']);
    asked[0]!.answer();
    await expect(stopped).resolves.toEqual({ accepted: true });
    service.observe('turn/completed', { threadId: THREAD, turn: { id: 't-review', rootTurnId: 't-review' } });
    await expect(service.submit()).resolves.toEqual(NONE_RUNS);
  });

  it('keeps the running turn when the end of another one is heard late', async () => {
    const { service, turns, started, ended } = scripted();
    started('t1');
    started('t2');
    ended('t1');
    void service.submit();
    expect(turns()).toEqual(['t2']);
  });

  it('says so when the turn ended before the stop reached Codex, and stops nothing else', async () => {
    const { service, asked, started, turns } = scripted();
    started('t1');
    const late = service.submit();
    asked[0]!.refuse('no active turn to interrupt');
    await expect(late).resolves.toEqual({ accepted: false, reason: 'the turn had already ended' });
    const overtaken = service.submit();
    asked[1]!.refuse('expected active turn id t1 but found t2');
    await expect(overtaken).resolves.toEqual({
      accepted: false,
      reason: 'that turn had already ended, and another one is running',
    });
    // The turn Codex named instead is never asked for: nobody asked to stop that one.
    expect(turns()).toEqual(['t1', 't1']);
  });

  it('asks once however often the stop is pressed, and every press gets the answer', async () => {
    const { service, asked, started, ended, turns } = scripted();
    started('t1');
    const presses = [service.submit(), service.submit()];
    asked[0]!.answer();
    await expect(Promise.all(presses)).resolves.toEqual([{ accepted: true }, { accepted: true }]);
    // Codex answered and the end is still on its way: the turn is not asked again.
    await expect(service.submit()).resolves.toEqual({ accepted: true });
    expect(turns()).toEqual(['t1']);
    ended('t1');
    await expect(service.submit()).resolves.toEqual(NONE_RUNS);
  });

  it('gives the next turn a stop of its own', async () => {
    const { service, asked, started, ended, turns } = scripted();
    started('t1');
    const first = service.submit();
    ended('t1');
    started('t2');
    const second = service.submit();
    expect(turns()).toEqual(['t1', 't2']);
    asked[0]!.answer();
    asked[1]!.refuse('expected active turn id t2 but found t3');
    await expect(first).resolves.toEqual({ accepted: true });
    await expect(second).resolves.toMatchObject({ accepted: false });
  });

  it("answers within its bound, and a later press gets the first one's answer", async () => {
    vi.useFakeTimers();
    const { service, asked, started, turns } = scripted({ answerWithinMs: 1_000 });
    started('t1');
    const slow = service.submit();
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(slow).resolves.toEqual({ accepted: false, reason: 'Codex has not answered the stop yet' });
    const again = service.submit();
    asked[0]!.answer();
    await expect(again).resolves.toEqual({ accepted: true });
    expect(turns()).toEqual(['t1']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('never sends a second request while the first is unanswered, however long that is', async () => {
    const { service, asked, started, turns } = scripted();
    started('t1');
    const unanswered = { accepted: false, reason: 'Codex has not answered the stop yet' };
    const lost = service.submit();
    asked[0]!.fail(new AppServerRequestTimeoutError('turn/interrupt', 30_000));
    await expect(lost).resolves.toEqual(unanswered);
    await expect(service.submit()).resolves.toEqual(unanswered);
    expect(turns()).toEqual(['t1']);
  });

  it('gives any other refusal in the words of Codex, cut short', async () => {
    const { service, asked, started } = scripted();
    started('t1');
    const refused = service.submit();
    asked[0]!.refuse(`thread runtime is no longer accepting interrupts${'.'.repeat(400)}`);
    const receipt = await refused;
    expect(receipt).toMatchObject({
      accepted: false,
      reason: expect.stringMatching(/^Codex refused the stop: thread runtime is no longer accepting interrupts\.+$/),
    });
    expect(JSON.stringify(receipt).length).toBeLessThan(300);
  });

  it('says what became of a stop whose connection or session went away', async () => {
    const { service, state, asked, started } = scripted();
    started('t1');
    const cut = service.submit();
    asked[0]!.fail(new Error('app-server transport closed'));
    await expect(cut).resolves.toEqual({
      accepted: false,
      reason: 'the connection to Codex closed before it answered',
    });
    started('t2');
    const disposing = service.submit();
    state.disposed = true;
    asked[1]!.fail(new Error('client closed'));
    const disposed = { accepted: false, reason: 'the agent binding is disposed' };
    await expect(disposing).resolves.toEqual(disposed);
    await expect(service.submit()).resolves.toEqual(disposed);
  });

  describe('a turn whose start this connection was not there to hear', () => {
    it('is the one its thread was already running', async () => {
      const { service, asked, turns } = scripted();
      service.learn('t-running');
      const stopped = service.submit();
      asked[0]!.answer();
      await expect(stopped).resolves.toEqual({ accepted: true });
      expect(turns()).toEqual(['t-running']);
    });

    it('is not taken over what was heard meanwhile', async () => {
      const finished = scripted();
      finished.ended('t-running');
      finished.service.learn('t-running');
      await expect(finished.service.submit()).resolves.toEqual(NONE_RUNS);
      const next = scripted();
      next.ended('t-running');
      next.started('t-next');
      next.service.learn('t-running');
      void next.service.submit();
      expect(next.turns()).toEqual(['t-next']);
    });

    it('is asked for anew on each thread', async () => {
      const { service, started, ended, turns } = scripted();
      started('t1');
      ended('t1');
      service.reset();
      service.learn('t-moved');
      void service.submit();
      expect(turns()).toEqual(['t-moved']);
    });
  });
});
