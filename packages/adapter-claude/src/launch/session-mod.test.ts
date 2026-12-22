/** The mod outside Claude Code: the test is the session it runs in, the clock, and the bridge that answers it. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeClaudeSession } from '../test-support/claude-mod.js';
import {
  register,
  type SessionModAnswer,
  type SessionModAsk,
  type SessionModOutcome,
  type SessionModPoll,
} from './session-mod.js';

const ENDPOINT = 'http://127.0.0.1:4242/session-mod/v1';

interface Request {
  url: string;
  authorization: string | undefined;
  poll: SessionModPoll;
  answer(answer: SessionModAnswer | string, status?: number): void;
  fail(): void;
}

/** A session whose timers run at once, each one's wait kept, and whose requests stand until the test answers them. */
function session(env?: Record<string, string | undefined>) {
  const waits: number[] = [];
  const requests: Request[] = [];
  const claude = new FakeClaudeSession({
    ...(env === undefined ? {} : { env }),
    after: (ms, run) => {
      waits.push(ms);
      setImmediate(run);
    },
    fetch: (url, { headers, body }) =>
      new Promise((resolve, reject) => {
        requests.push({
          url,
          authorization: headers.authorization,
          poll: JSON.parse(body) as SessionModPoll,
          answer: (answer, status = 200) =>
            resolve({ status, text: typeof answer === 'string' ? answer : JSON.stringify(answer) }),
          fail: () => reject(new Error('connection refused')),
        });
      }),
  });
  return {
    claude,
    waits,
    /** The mod's next request, once it has made it. */
    request: async (): Promise<Request> => {
      await vi.waitFor(() => expect(requests).not.toEqual([]), { interval: 1 });
      return requests.shift()!;
    },
    /** Nothing is asked, and no timer is left that would. */
    silent: async (): Promise<void> => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(requests).toEqual([]);
      expect(waits).toEqual([0]);
    },
  };
}

/** Every field a value has, once: `servers[].name`. */
function fields(value: unknown, at = ''): string[] {
  if (Array.isArray(value)) return [...new Set(value.flatMap((one) => fields(one, `${at}[]`)))];
  if (typeof value !== 'object' || value === null) return [at];
  return Object.entries(value).flatMap(([name, one]) => fields(one, at ? `${at}.${name}` : name));
}

beforeEach(() => vi.stubGlobal('SESSION_MOD_ENDPOINT', ENDPOINT));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the session mod', () => {
  it('lets the session start first, then asks its bridge as the session it runs in', async () => {
    const { claude, waits, request } = session();
    await expect(claude.start(register)).resolves.toEqual({ started: { type: 'session.start' } });
    expect(waits).toEqual([0]);

    const first = await request();
    expect(first).toMatchObject({ url: ENDPOINT, authorization: 'Bearer bearer' });
    expect(first.poll).toEqual({ session_id: claude.sessionId, nonce: expect.any(String), window: 400_000 });

    // `/clear` starts another session in the same process.
    claude.sessionId = '00000000-0000-4000-8000-0000000000c1';
    first.answer({});
    const second = await request();
    expect(second.poll.session_id).toBe('00000000-0000-4000-8000-0000000000c1');
    expect(second.poll.nonce).not.toBe(first.poll.nonce);
  });

  it('writes the asked model as a setting, whatever the session is doing, and says so with its next request', async () => {
    const { claude, request } = session();
    await claude.start(register);
    for (const status of ['idle', 'busy', 'waiting', undefined]) {
      claude.status = status;
      const { poll, answer } = await request();
      answer({ ask: { model: 'opus[1m]' } });
      const next = await request();
      expect(next.poll.outcome).toEqual({ nonce: poll.nonce, took: true });
      next.answer({});
    }
    expect(claude.did).toEqual(Array.from({ length: 4 }, () => ({ model: 'opus[1m]' })));
  });

  it('runs the effort command in a session that says it is idle, and in no other', async () => {
    const { claude, request } = session();
    await claude.start(register);
    const outcomes: unknown[] = [];
    for (const status of ['idle', undefined, 'busy', 'waiting']) {
      claude.status = status;
      const { poll, answer } = await request();
      answer({ ask: { effort: 'low' } });
      const next = await request();
      const { took, reason } = next.poll.outcome!;
      outcomes.push(reason ?? took);
      next.answer({});
    }
    expect(outcomes).toEqual([true, 'Claude Code does not say whether it is idle', 'working', 'blocked']);
    expect(claude.did).toEqual([{ effort: 'low' }]);
  });

  it("carries Claude Code's own refusal, of a setting or of a command", async () => {
    const { claude, request } = session();
    await claude.start(register);
    claude.refusal = 'takes one of: default, sonnet';
    const first = await request();
    first.answer({ ask: { model: 'gpt' } });
    const second = await request();
    expect(second.poll.outcome).toEqual({ nonce: first.poll.nonce, took: false, reason: claude.refusal });
    second.answer({ ask: { effort: 'low' } });
    const third = await request();
    expect(third.poll.outcome).toEqual({
      nonce: second.poll.nonce,
      took: false,
      reason: 'Error: takes one of: default, sonnet',
    });
    third.answer({ ask: {} });
    expect((await request()).poll.outcome).toMatchObject({ took: false, reason: 'the ask names no change' });
    expect(claude.did).toEqual([]);
  });

  it('says what the window holds, in the middle of a turn too: these figures and names, and nothing else', async () => {
    const { claude, request } = session();
    await claude.start(register);
    claude.status = 'busy';
    claude.prompt = { text: 'half a draft', cursor: 4 };
    const { tokens, breakdown } = claude.usage.context;
    const memoryFiles = breakdown!.memoryFiles.map((file) => ({ ...file, text: 'what a later one might add' }));
    claude.usage = { context: { tokens, breakdown: { ...breakdown!, memoryFiles } } };
    const { poll, answer } = await request();
    answer({ ask: { context: true } });
    const { outcome } = (await request()).poll;
    expect(outcome).toMatchObject({
      nonce: poll.nonce,
      took: true,
      context: { tokens: 25_038, rawMaxTokens: 400_000 },
    });
    expect(fields(outcome!.context)).toEqual([
      'tokens',
      'rawMaxTokens',
      'autoCompactThreshold',
      'categories[].id',
      'categories[].tokens',
      'messageBreakdown.toolCallTokens',
      'messageBreakdown.toolResultTokens',
      'messageBreakdown.assistantMessageTokens',
      'messageBreakdown.userMessageTokens',
      'messageBreakdown.attachmentsByType[].name',
      'messageBreakdown.attachmentsByType[].tokens',
      'memoryFiles[].path',
      'memoryFiles[].type',
      'memoryFiles[].tokens',
      'skills[].name',
      'skills[].source',
      'skills[].tokens',
      'skills[].pluginName',
      'servers[].name',
      'servers[].state',
      // The bridge keeps the beginning of a body that is too large.
      'mcpTools[].name',
      'mcpTools[].tokens',
    ]);
    // What a tool would take once it is asked for is not in the window yet.
    expect(outcome!.context!.mcpTools).toContainEqual({ name: 'mcp__eager__eager_read', tokens: 88 });
    expect(outcome!.context!.mcpTools).toContainEqual({ name: 'mcp__probe__probe_read' });
    expect(claude.fills).toEqual([]);
    expect(claude.did).toEqual([]);
  });

  it('says with each request which window Claude Code measures by, and asks on where that is not to be had', async () => {
    const { claude, request } = session();
    const { context, promptCache } = claude.usage;
    // It settles on one with its first answer in a process, also in a conversation that was resumed with its tokens.
    claude.usage = { context: { ...context, breakdown: { ...context.breakdown!, rawMaxTokens: 1_000_000 } } };
    await claude.start(register);
    const first = await request();
    expect(first.poll).toEqual({ session_id: claude.sessionId, nonce: expect.any(String) });
    claude.usage = { context, promptCache };
    first.answer({});
    const second = await request();
    expect(second.poll.window).toBe(400_000);
    claude.usage = { context: {}, promptCache };
    second.answer({ ask: { model: 'opus' } });
    const third = await request();
    expect(third.poll).toEqual({
      session_id: claude.sessionId,
      nonce: expect.any(String),
      outcome: { nonce: second.poll.nonce, took: true },
    });
    vi.spyOn(claude.$.session, 'usage').mockRejectedValue(new Error('no session is bound'));
    third.answer({});
    expect((await request()).poll).toEqual({ session_id: claude.sessionId, nonce: expect.any(String) });
  });

  it('leaves out what Claude Code does not say of the window, and says so where it says nothing', async () => {
    const { claude, request } = session();
    await claude.start(register);
    const { categories, rawMaxTokens } = claude.usage.context.breakdown!;
    claude.servers = undefined;
    claude.usage = { context: { breakdown: { categories, rawMaxTokens, memoryFiles: [], mcpTools: [] } } };
    const first = await request();
    first.answer({ ask: { context: true } });
    const second = await request();
    expect(Object.keys(second.poll.outcome!.context!)).toEqual([
      'rawMaxTokens',
      'categories',
      'memoryFiles',
      'skills',
      'mcpTools',
    ]);
    claude.usage = { context: {} };
    second.answer({ ask: { context: true } });
    expect((await request()).poll.outcome).toEqual({
      nonce: second.poll.nonce,
      took: false,
      reason: 'Claude Code gives no figures for the session',
    });
  });

  it('asks again while no host answers, and says how a change went until a host has heard it', async () => {
    const { claude, waits, request } = session();
    await claude.start(register);
    const { poll, answer } = await request();
    answer({ ask: { model: 'opus' } });
    const outcome = { nonce: poll.nonce, took: true };
    const untold = await request();
    expect(untold.poll.outcome).toEqual(outcome);
    untold.fail();
    for (const status of [401, 403, 404, 500]) {
      const refused = await request();
      expect(refused.poll.outcome).toEqual(outcome);
      refused.answer({}, status);
    }
    const garbled = await request();
    expect(garbled.poll.outcome).toEqual(outcome);
    garbled.answer('not JSON');
    const told = await request();
    expect(told.poll.outcome).toEqual(outcome);
    expect(waits.slice(3)).toEqual([1_000, 2_000, 4_000, 5_000, 5_000, 5_000]);

    told.answer({});
    const after = await request();
    expect(after.poll).not.toHaveProperty('outcome');
    // Heard again, it starts over from the shortest wait.
    after.fail();
    await request();
    expect(waits.slice(-2)).toEqual([1_000, 1_000]);
    expect(claude.did).toHaveLength(1);
  });

  it('asks at once after a request the bridge held, and waits a second after one it did not', async () => {
    const { claude, waits, request } = session();
    const now = vi.spyOn(performance, 'now').mockReturnValue(0);
    await claude.start(register);
    const early = await request();
    now.mockReturnValue(20);
    early.answer({});
    const held = await request();
    expect(waits.at(-1)).toBe(1_000);
    now.mockReturnValue(60_020);
    held.answer({});
    await request();
    expect(waits.at(-1)).toBe(0);
  });

  it('asks nothing without a bearer, or where a proxy would be sent it', async () => {
    const bearer = { PUPPETEER_HOOK_TOKEN: 'bearer' };
    const quiet: Array<Record<string, string>> = [
      {},
      { ...bearer, HTTPS_PROXY: 'http://proxy:8080' },
      { ...bearer, http_proxy: 'http://proxy:8080' },
      { ...bearer, ALL_PROXY: 'socks5://proxy:1080', NO_PROXY: 'localhost,example.com' },
    ];
    for (const env of quiet) {
      const { claude, silent } = session(env);
      await claude.start(register);
      await silent();
    }
    for (const NO_PROXY of ['*', 'localhost, 127.0.0.1', '127.0.0.1 ::1']) {
      const { claude, request } = session({ ...bearer, HTTPS_PROXY: 'http://proxy:8080', NO_PROXY });
      await claude.start(register);
      expect((await request()).url).toBe(ENDPOINT);
    }
  });
});

describe('what a person has half written', () => {
  const DRAFT = 'half a draft';
  const pasted = 'the prompt holds a paste or a picture, which would be lost';

  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  /** A session with a draft in its prompt, on the test's own clock, and the mod's requests as they come. */
  async function drafting(text = DRAFT, cursor = 6) {
    const requests: Array<Request & { timeoutMs: number }> = [];
    const claude = new FakeClaudeSession({
      // The mod's own steps take no time here; only its waits do.
      after: (ms, run) => (ms === 0 ? queueMicrotask(() => void run()) : void setTimeout(run, ms)),
      fetch: (url, { headers, body, timeoutMs }) =>
        new Promise((resolve, reject) => {
          requests.push({
            url,
            authorization: headers.authorization,
            timeoutMs,
            poll: JSON.parse(body) as SessionModPoll,
            answer: (answer, status = 200) => resolve({ status, text: JSON.stringify(answer) }),
            fail: () => reject(new Error('connection refused')),
          });
        }),
    });
    claude.prompt = { text, cursor };
    await claude.start(register);
    const elapse = (ms: number) => vi.advanceTimersByTimeAsync(ms);
    await elapse(0);
    /** The bridge asks; answers how that went, as the mod says it with the request it then leaves open. */
    const ask = async (draft: NonNullable<SessionModAsk['draft']>): Promise<SessionModOutcome> => {
      requests.at(-1)!.answer({ ask: { draft } });
      await elapse(0);
      return requests.at(-1)!.poll.outcome!;
    };
    return {
      claude,
      requests,
      elapse,
      ask,
      /** The host's words, typed and entered as one. */
      message: async (words: string): Promise<void> => {
        claude.type(words);
        await claude.enter();
      },
    };
  }

  it('waits for nothing else before the host hears that it is aside', async () => {
    const { claude, requests, ask } = await drafting();
    const usage = vi.spyOn(claude.$.session, 'usage');
    expect(await ask('aside')).toMatchObject({ aside: true });
    expect(usage).not.toHaveBeenCalled();
    expect(requests.at(-1)!.poll.window).toBeUndefined();
    await ask('back');
    expect(requests.at(-1)!.poll.window).toBe(400_000);
  });

  it('is left alone where there is none: the prompt is looked at, and the host told there is nothing to wait for', async () => {
    const { claude, ask } = await drafting('', 0);
    const { nonce: _, ...outcome } = await ask('aside');
    expect(outcome).toEqual({ took: true });
    expect(claude.fills).toEqual([]);
  });

  it('steps aside for a message, and is back with its caret once the words have left and the host has said they went', async () => {
    for (const first of ['the words leave', 'the host says so']) {
      const { claude, ask, elapse } = await drafting();
      expect(await ask('aside')).toEqual({ nonce: expect.any(String), took: true, aside: true });
      expect(claude.prompt).toEqual({ text: '', cursor: 0 });
      claude.type('from the host');
      if (first === 'the words leave') await claude.enter();
      else expect(await ask('sent')).toMatchObject({ took: true });
      await elapse(0);
      expect(claude.prompt.text, first).toBe(first === 'the words leave' ? '' : 'from the host');
      if (first === 'the words leave') await ask('sent');
      else await claude.enter();
      expect(claude.sent).toEqual(['from the host']);
      expect(claude.prompt, first).toEqual({ text: DRAFT, cursor: 6 });
    }
  });

  it('stays aside while the host asks what the window holds, and is back once the words have left', async () => {
    const { claude, requests, elapse, ask, message } = await drafting();
    await ask('aside');
    requests.at(-1)!.answer({ ask: { context: true } });
    await elapse(0);
    expect(requests.at(-1)!.poll.outcome).toMatchObject({ took: true, context: { tokens: 25_038 } });
    expect(claude.prompt).toEqual({ text: '', cursor: 0 });
    await message('from the host');
    await ask('sent');
    expect(claude.sent).toEqual(['from the host']);
    expect(claude.prompt).toEqual({ text: DRAFT, cursor: 6 });
  });

  it('is back at any caret, with nothing before it or nothing after it', async () => {
    for (const [text, cursor] of [
      [DRAFT, 0],
      [DRAFT, DRAFT.length],
      ['two\nlines and 日本 👩‍💻', 9],
    ] as const) {
      const { claude, ask, message } = await drafting(text, cursor);
      await ask('aside');
      await message('from the host');
      await ask('sent');
      expect(claude.prompt).toEqual({ text, cursor });
    }
  });

  it('keeps what was typed since, in its place', async () => {
    const { claude, ask, message } = await drafting();
    await ask('aside');
    await message('from the host');
    claude.type('xyz');
    claude.prompt.cursor = 2;
    await ask('sent');
    expect(claude.prompt).toEqual({ text: 'half axyz draft', cursor: 8 });
    expect(claude.sent).toEqual(['from the host']);
  });

  it('counts a key that comes while it goes back', async () => {
    const { claude, ask, message } = await drafting();
    await ask('aside');
    await message('from the host');
    claude.type('xyz');
    claude.prompt.cursor = 2;
    vi.spyOn(claude.$.prompt, 'read').mockImplementationOnce(() => {
      const read = { ...claude.prompt };
      claude.type('!');
      return Promise.resolve(read);
    });
    await ask('sent');
    expect(claude.prompt).toEqual({ text: 'half axy!z draft', cursor: 9 });
  });

  it('is back at once, around the key that came between, when the words did not go in', async () => {
    const { claude, ask } = await drafting();
    await ask('aside');
    claude.type('x');
    await ask('back');
    expect(claude.prompt).toEqual({ text: 'half ax draft', cursor: 7 });
  });

  it('comes back by itself two seconds after the host has gone, or answered with neither word', async () => {
    for (const end of ['goes', 'says nothing'] as const) {
      const { claude, requests, ask, elapse } = await drafting();
      expect(requests.at(-1)!.timeoutMs).toBe(120_000);
      await ask('aside');
      // The host has five seconds to say what became of its paste.
      expect(requests.at(-1)!.timeoutMs).toBe(5_000);
      claude.type('x');
      if (end === 'goes') requests.at(-1)!.fail();
      else requests.at(-1)!.answer({});
      await elapse(1_999);
      expect(claude.prompt.text, end).toBe('x');
      await elapse(1);
      expect(claude.prompt, end).toEqual({ text: 'half ax draft', cursor: 7 });
    }
  });

  it('waits while the words still stand in the prompt, and while shell mode does, which reads as empty', async () => {
    const { claude, ask, elapse } = await drafting();
    await ask('aside');
    claude.type('not sent');
    await ask('sent');
    await elapse(60_000);
    expect(claude.prompt.text).toBe('not sent');
    claude.prompt = { text: '', cursor: 0 };
    await claude.drawHint(true);
    await elapse(1_000);
    expect(claude.prompt.text).toBe('');
    await claude.drawHint(false);
    await elapse(500);
    expect(claude.prompt).toEqual({ text: DRAFT, cursor: 6 });
  });

  it('comes back where the words went elsewhere and the prompt stayed empty', async () => {
    const { claude, ask, elapse } = await drafting();
    await ask('aside');
    await ask('sent');
    await elapse(2_250);
    expect(claude.prompt).toEqual({ text: DRAFT, cursor: 6 });
  });

  it('does not go in ahead of words that are still on their way', async () => {
    const { claude, ask, elapse, message } = await drafting();
    await ask('aside');
    await ask('sent');
    // Claude Code stood still, and says that its prompt is empty before it reads its terminal.
    await elapse(2_000);
    await message('from the host');
    expect(claude.sent).toEqual(['from the host']);
    expect(claude.prompt).toEqual({ text: DRAFT, cursor: 6 });
  });

  it('waits for a dialog that came meanwhile', async () => {
    const { claude, ask, message, elapse } = await drafting();
    await ask('aside');
    await message('/cost');
    claude.covered = 'dialog';
    await ask('sent');
    await elapse(60_000);
    expect(claude.prompt.text).toBe('');
    claude.covered = undefined;
    await elapse(250);
    expect(claude.prompt).toEqual({ text: DRAFT, cursor: 6 });
    // Once, not once for each time it was tried.
    await claude.enter();
    await elapse(60_000);
    expect(claude.prompt.text).toBe('');
  });

  it('is not lost when Claude Code fails to answer while it goes back, or while it waits', async () => {
    const { claude, ask, message, elapse } = await drafting();
    await ask('aside');
    await message('from the host');
    claude.failing = 3;
    await ask('sent');
    await elapse(500);
    expect(claude.prompt).toEqual({ text: DRAFT, cursor: 6 });

    await ask('aside');
    claude.type('not sent');
    await ask('sent');
    claude.failing = 1;
    await elapse(2_000);
    claude.prompt = { text: '', cursor: 0 };
    await elapse(500);
    expect(claude.prompt).toEqual({ text: DRAFT, cursor: 6 });
  });

  it('goes back once, also when Claude Code fails to answer where its caret goes', async () => {
    const { claude, ask, message, elapse } = await drafting();
    await ask('aside');
    await message('from the host');
    claude.type('xyz');
    const { fill } = claude.$.prompt;
    vi.spyOn(claude.$.prompt, 'fill').mockImplementation((change) =>
      change.text === '' ? Promise.reject(new Error('no answer')) : fill(change),
    );
    await ask('sent');
    await elapse(60_000);
    expect(claude.prompt.text).toBe('half axyz draft');
  });

  it('makes way for one message at a time', async () => {
    const { claude, ask, elapse } = await drafting();
    await ask('aside');
    await ask('sent');
    // What leaves the prompt now is the first message, and would be taken for the second.
    expect(await ask('aside')).toMatchObject({ took: false, reason: 'the draft set aside before is not back yet' });
    await elapse(2_250);
    expect(claude.prompt).toEqual({ text: DRAFT, cursor: 6 });
  });

  it('is not joined by a message that finds the prompt empty just before it goes back there', async () => {
    const { claude, ask } = await drafting();
    await ask('aside');
    // The first message has left, and Claude Code tells of it only as the second looks at the prompt.
    await ask('sent');
    const { fill } = claude.$.prompt;
    vi.spyOn(claude.$.prompt, 'fill').mockImplementationOnce(async (change) => {
      const look = await fill(change);
      await claude.clear();
      return look;
    });
    expect(await ask('aside')).toMatchObject({ took: false, reason: 'the draft set aside before is not back yet' });
    expect(claude.prompt).toEqual({ text: DRAFT, cursor: 6 });
  });

  it('is not joined when the person has stashed it, and it comes back a moment after the last message', async () => {
    for (const last of ['by the host', 'by the person']) {
      const { claude, requests, ask, elapse, message } = await drafting('', 0);
      if (last === 'by the host') await ask('aside');
      else await message(last);
      requests.at(-1)!.answer({ ask: { draft: 'aside' } });
      await elapse(0);
      // The next one may ask before Claude Code has said that the host's last one left.
      if (last === 'by the host') await message(last);
      // In a turn it took up to 250 ms to bring a stashed draft back.
      setTimeout(() => (claude.prompt = { text: DRAFT, cursor: DRAFT.length }), 250);
      await elapse(500);
      expect(requests.at(-1)!.poll.outcome, last).toMatchObject({ took: true, aside: true });
      await message('from the host');
      await ask('sent');
      expect(claude.sent).toEqual([last, 'from the host']);
      expect(claude.prompt).toEqual({ text: DRAFT, cursor: DRAFT.length });
    }
  });

  it('is put back at once, and the message refused, when something is pasted just as it steps aside', async () => {
    const { claude, ask } = await drafting();
    const { fill } = claude.$.prompt;
    vi.spyOn(claude.$.prompt, 'fill').mockImplementationOnce(async (change) => {
      const look = await fill(change);
      claude.type('[Pasted text #1 +12 lines]');
      return look;
    });
    const { nonce: _, ...outcome } = await ask('aside');
    expect(outcome).toEqual({ took: false, reason: pasted });
    expect(claude.prompt).toEqual({ text: 'half a[Pasted text #1 +12 lines] draft', cursor: 32 });
  });

  it('is not touched where it could not be put back as it was, and the host is told why', async () => {
    const cases: Array<[string, (claude: FakeClaudeSession) => unknown, string]> = [
      ['', (claude) => claude.drawHint(true), 'the prompt is in shell mode'],
      [' ls', (claude) => claude.drawHint(true), 'the prompt is in shell mode'],
      [DRAFT, (claude) => (claude.covered = 'dialog'), 'a dialog is open'],
      ['', (claude) => (claude.covered = 'dialog'), 'a dialog is open'],
      [DRAFT, (claude) => (claude.covered = 'no_composer'), 'the prompt takes no text now'],
      ['see [Pasted text #1 +12 lines]', () => undefined, pasted],
      ['[Pasted text #21] and more', () => undefined, pasted],
      ['[Image #2] what is it', () => undefined, pasted],
      ['a[...Truncated text #1 +0 lines...]b', () => undefined, pasted],
      ['[\u2726 Team setup guide #1 +3 lines]', () => undefined, pasted],
      ['x'.repeat(10_001), () => undefined, 'the prompt holds a draft too long to be put back'],
    ];
    for (const [text, meanwhile, reason] of cases) {
      const { claude, ask, elapse } = await drafting(text, text.length);
      await meanwhile(claude);
      const { nonce: _, ...outcome } = await ask('aside');
      expect(outcome).toEqual({ took: false, reason });
      await elapse(60_000);
      expect(claude.prompt).toEqual({ text, cursor: text.length });
      expect(claude.fills).toEqual([]);
    }
    const { ask } = await drafting('x'.repeat(10_000), 0);
    expect(await ask('aside')).toMatchObject({ aside: true });
  });

  it('is told to nobody', async () => {
    const { requests, ask, elapse, message } = await drafting('a secret draft', 3);
    await ask('aside');
    await message('from the host');
    await ask('sent');
    await elapse(500);
    await ask('aside');
    await ask('back');
    expect(requests.length).toBeGreaterThan(4);
    expect(JSON.stringify(requests.map(({ poll }) => poll))).not.toMatch(/secret|draft/);
  });
});
