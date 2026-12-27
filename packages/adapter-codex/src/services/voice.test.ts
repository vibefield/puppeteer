import type { AgentVoiceEvent, AgentVoiceService, AgentVoiceStartReceipt } from '@vibefield/puppeteer-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Transport } from '../transport/app-server-client.js';
import { createCodexVoice } from './voice.js';

type Params = Record<string, unknown>;
type Tell = (method: string, params?: Params) => void;
type Answer = { result: unknown } | { error: { code: number; message: string } };
/** What Codex does with a request. What it tells is heard after its answer; undefined is no answer at all. */
type Served = (params: Params, tell: Tell) => Answer | undefined | Promise<Answer>;
type Script = Record<string, Served>;

const THREAD = 'thread-1';
const START = 'thread/realtime/start';
const STOP = 'thread/realtime/stop';
const STARTED = 'thread/realtime/started';
const ANSWER = 'thread/realtime/sdp';
const ERROR = 'thread/realtime/error';
const CLOSED = 'thread/realtime/closed';
const SAID = 'thread/realtime/transcript/done';
const HOLDS_A_CALL = 'realtime session is temporarily unavailable; retry the operation';
const TAKEN: Answer = { result: {} };

const pause = (ms = 10): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * For a test of a time that runs out: from here on time passes only while `passes` lets it, so what a slow machine
 * takes for its answers is not counted. The answers themselves need none.
 */
function clock() {
  vi.useFakeTimers();
  return {
    /** What `asked` comes to within `ms`. */
    async passes<T>(ms: number, asked?: Promise<T>): Promise<T | undefined> {
      await vi.advanceTimersByTimeAsync(ms);
      return asked;
    },
  };
}

interface Setup {
  readonly script?: Script;
  readonly account?: unknown;
  readonly requestTimeoutMs?: number;
  readonly answerMs?: number;
  readonly closeMs?: number;
  readonly leaveMs?: number;
}

/**
 * One app-server and its connections, holding calls as the measured Codex does. A thread holds one, and it is the
 * thread's: the connection that placed it can go. A request for one is answered at once with nothing, and what becomes
 * of it is told to every connection that subscribed to the thread.
 */
function codex({ script = {}, account = { type: 'chatgpt', planType: 'pro' }, ...bounds }: Setup = {}) {
  /** The threads that hold a call. */
  const calls = new Set<unknown>();
  /** What is asked, on which connection, and what is told, in the order it happens. */
  const wire: string[] = [];
  const requests: { readonly method: string; readonly params: Params }[] = [];
  const replies: unknown[] = [];
  const connections: {
    readonly subscribed: Set<unknown>;
    deliver(message: unknown): void;
    drop(): void;
  }[] = [];
  let signedIn = account;
  let gone = false;
  let thread: string | undefined = THREAD;

  const tell: Tell = (method, params = {}) => {
    const told = { threadId: THREAD, ...params };
    wire.push(`told ${method}`);
    for (const { subscribed, deliver } of connections) {
      if (subscribed.has(told.threadId)) deliver({ jsonrpc: '2.0', method, params: told });
    }
  };
  const serves: Script = {
    'account/read': () => ({ result: { account: signedIn, requiresOpenaiAuth: true } }),
    [START]: ({ threadId, transport }, told) => {
      if (calls.has(threadId)) {
        told(ERROR, { threadId, message: HOLDS_A_CALL });
        return TAKEN;
      }
      calls.add(threadId);
      told(STARTED, { threadId, version: 'v3' });
      if ((transport as Params).type === 'webrtc') told(ANSWER, { threadId, sdp: 'the answer' });
      return TAKEN;
    },
    [STOP]: ({ threadId }, told) => {
      calls.delete(threadId);
      told(CLOSED, { threadId, reason: 'requested' });
      return TAKEN;
    },
    ...script,
  };

  const connect = (): Transport => {
    if (gone) throw new Error('nothing listens at the address');
    const on = connections.length;
    const subscribed = new Set<unknown>();
    let hear: (message: unknown) => void = () => undefined;
    let closed: (info: { code: number | null; signal: string | null }) => void = () => undefined;
    let open = true;
    const deliver = (message: unknown): void => {
      if (open) hear(message);
    };
    connections.push({
      subscribed,
      deliver,
      drop() {
        open = false;
        closed({ code: null, signal: null });
      },
    });
    return {
      send(message) {
        const { id, method, params = {} } = message as { id?: number; method?: string; params?: Params };
        if (method === undefined) return void replies.push(message);
        wire.push(`${on} ${method}`);
        requests.push({ method, params });
        if (id === undefined) return;
        setTimeout(async () => {
          const after: Parameters<Tell>[] = [];
          const answer = await (serves[method] ?? (() => TAKEN))(params, (...told) => void after.push(told));
          if (method === 'thread/resume') subscribed.add(params.threadId);
          if (answer) deliver({ jsonrpc: '2.0', id, ...answer });
          for (const told of after) tell(...told);
        });
      },
      onMessage: (handler) => void (hear = handler),
      onClose: (handler) => void (closed = handler),
      close() {
        open = false;
        wire.push(`${on} closes`);
        // A socket says that it closed a moment later, whoever closed it.
        setTimeout(() => closed({ code: null, signal: null }));
      },
    };
  };

  const { service, leave, dispose } = createCodexVoice({ connect, threadId: () => thread, ...bounds });
  const heard: AgentVoiceEvent[] = [];
  service.subscribe((event) => void heard.push(event));
  return {
    voice: service,
    leave,
    dispose,
    heard,
    calls,
    wire,
    requests,
    replies,
    tell,
    /** What a request was asked with, each time. */
    asked: (name: string) => requests.filter(({ method }) => method === name).map(({ params }) => params),
    /** What happens on the wire while `action` runs. */
    async during(action: () => unknown): Promise<string[]> {
      const from = wire.length;
      await action();
      return wire.slice(from);
    },
    /** A message to the last connection, whatever it subscribed to. */
    send: (message: Params) => connections.at(-1)!.deliver({ jsonrpc: '2.0', ...message }),
    /** The last connection goes; the app-server and its calls stay. */
    drop: () => connections.at(-1)!.drop(),
    /** The app-server goes, and the last connection with it. */
    exit() {
      gone = true;
      connections.at(-1)!.drop();
    },
    observe: (threadId: string | undefined) => void (thread = threadId),
    signIn: (as: unknown) => void (signedIn = as),
  };
}

const call = { offer: 'the offer', items: [{ role: 'developer', text: 'You are Vela.' }] } as const;
const ANSWERED: AgentVoiceStartReceipt = { status: 'answered', answer: 'the answer' };
const OPENING = ['initialize', 'initialized', 'thread/resume'];
const opening = (on: number): string[] => OPENING.map((method) => `${on} ${method}`);

describe('createCodexVoice', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('opts a connection of its own in at the first call, reads the sign-in, then hands over the offer', async () => {
    const { voice, requests } = codex();
    expect(requests).toEqual([]);
    await expect(voice.start(call)).resolves.toEqual(ANSWERED);
    expect(requests).toEqual([
      {
        method: 'initialize',
        params: {
          clientInfo: { name: 'puppeteer-voice', version: expect.any(String) },
          capabilities: { experimentalApi: true },
        },
      },
      { method: 'initialized', params: {} },
      { method: 'thread/resume', params: { threadId: THREAD, excludeTurns: true } },
      { method: 'account/read', params: { refreshToken: false } },
      {
        method: START,
        params: {
          threadId: THREAD,
          version: 'v3',
          outputModality: 'audio',
          includeStartupContext: false,
          prompt: null,
          initialItems: [{ role: 'developer', text: 'You are Vela.' }],
          transport: { type: 'webrtc', sdp: 'the offer' },
        },
      },
    ]);
  });

  describe('what is said', () => {
    it('is told once, whichever side says it, and so is what the voice passes on', async () => {
      const { voice, heard, tell } = codex();
      await voice.start(call);
      tell('thread/realtime/transcript/delta', { role: 'user', delta: 'What are my ' });
      // Codex says each piece a second time, under the item it belongs to.
      tell('thread/realtime/item/transcript/delta', { itemId: 'i-1', delta: 'What are my ' });
      tell('thread/realtime/itemAdded', { item: { type: 'message' } });
      tell('thread/realtime/itemAdded', { item: { type: 'handoff_request', input_transcript: 'What do they do? ' } });
      tell(SAID, { role: 'user', text: ' What are my agents doing?' });
      tell(SAID, { role: 'assistant', text: ' One moment.' });
      expect(heard).toEqual([
        { type: 'saying', who: 'person', text: 'What are my ' },
        { type: 'handed-over', text: 'What do they do?' },
        { type: 'said', who: 'person', text: 'What are my agents doing?' },
        { type: 'said', who: 'agent', text: 'One moment.' },
      ]);
    });

    it('is not told when it is blank, or when neither the person nor the voice said it', async () => {
      const { voice, heard, tell } = codex();
      await voice.start(call);
      tell('thread/realtime/transcript/delta', { role: 'assistant', delta: '' });
      tell(SAID, { role: 'assistant', text: ' ' });
      tell(SAID, { role: 'user' });
      tell(SAID, { role: 'developer', text: 'You are Vela.' });
      tell('thread/realtime/itemAdded', { item: { type: 'handoff_request', input_transcript: '' } });
      expect(heard).toEqual([]);
    });

    it("is not told of another thread, and another thread's end is not this one's", async () => {
      const { voice, heard, send } = codex();
      await voice.start(call);
      const threadId = 'thread-2';
      send({ method: SAID, params: { threadId, role: 'user', text: 'elsewhere' } });
      send({ method: CLOSED, params: { threadId, reason: 'requested' } });
      expect(heard).toEqual([]);
      await expect(voice.tell('news')).resolves.toEqual({ status: 'sent' });
    });

    it('is not told outside a call', async () => {
      const { voice, heard, tell } = codex();
      await voice.start(call);
      await voice.stop();
      tell(SAID, { role: 'assistant', text: 'Still here.' });
      tell('thread/realtime/itemAdded', { item: { type: 'handoff_request', input_transcript: 'late' } });
      tell(CLOSED, { reason: 'transport_closed' });
      expect(heard).toEqual([{ type: 'ended', reason: 'asked' }]);
    });

    it('reaches the other listeners when one throws, and nobody who left', async () => {
      const { voice, heard, tell } = codex();
      const others: AgentVoiceEvent[] = [];
      voice.subscribe(() => {
        throw new Error('a fault of the consumer');
      });
      const leave = voice.subscribe((event) => void others.push(event));
      await voice.start(call);
      tell(SAID, { role: 'user', text: 'Hello.' });
      leave();
      await voice.stop();
      const hello = { type: 'said', who: 'person', text: 'Hello.' };
      expect(others).toEqual([hello]);
      expect(heard).toEqual([hello, { type: 'ended', reason: 'asked' }]);
    });
  });

  describe('a dial', () => {
    it('is refused while another is under way or a call stands, and nothing is asked for it', async () => {
      const { voice, heard, asked, during } = codex();
      const busy = { status: 'rejected', code: 'busy', reason: 'the thread already holds a call' };
      const first = voice.start(call);
      await expect(voice.start(call)).resolves.toEqual(busy);
      await expect(first).resolves.toEqual(ANSWERED);
      await expect(
        during(async () => {
          await expect(voice.start(call)).resolves.toEqual(busy);
          await expect(voice.rejoin('line-1')).resolves.toEqual({ status: 'rejected', reason: busy.reason });
        }),
      ).resolves.toEqual([]);
      expect(asked(START)).toHaveLength(1);
      expect(heard).toEqual([]);
    });

    it("is refused as busy over a call of somebody else's until a stop lets go of that one", async () => {
      const { voice, calls, asked, during, heard } = codex();
      calls.add(THREAD);
      await expect(voice.start(call)).resolves.toMatchObject({ status: 'rejected', code: 'busy' });
      await expect(voice.start(call)).resolves.toMatchObject({ status: 'rejected', code: 'busy' });
      expect(asked(STOP)).toEqual([]);
      await expect(during(() => voice.stop())).resolves.toEqual([`0 ${STOP}`, `told ${CLOSED}`]);
      await expect(during(() => voice.stop())).resolves.toEqual([]);
      await expect(voice.start(call)).resolves.toEqual(ANSWERED);
      expect(heard).toEqual([]);
    });

    it('is refused without an offer when nobody is signed in, or not to ChatGPT, and asks each time', async () => {
      const { voice, asked, signIn } = codex({ account: null });
      await expect(voice.start(call)).resolves.toEqual({
        status: 'rejected',
        code: 'signed-out',
        reason: 'Codex is signed out',
      });
      signIn({ type: 'apiKey' });
      await expect(voice.start(call)).resolves.toMatchObject({ status: 'rejected', code: 'unsupported' });
      expect(asked(START)).toEqual([]);
      signIn({ type: 'chatgpt' });
      await expect(voice.start(call)).resolves.toEqual(ANSWERED);
    });

    it.each([
      ['unsupported', 'needs no sign-in to OpenAI', { account: null, requiresOpenaiAuth: false }],
      ['unavailable', 'does not say who is signed in', {}],
    ])('is refused as %s, and not as signed out, by a Codex that %s', async (code, _, result) => {
      const { voice, asked } = codex({ script: { 'account/read': () => ({ result }) } });
      await expect(voice.start(call)).resolves.toMatchObject({ status: 'rejected', code });
      expect(asked(START)).toEqual([]);
    });

    it('that was refused at once does not end the next call when its time is up', async () => {
      const time = clock();
      const { voice, heard, signIn } = codex({ account: null, answerMs: 40 });
      expect(await time.passes(20, voice.start(call))).toMatchObject({ status: 'rejected', code: 'signed-out' });
      signIn({ type: 'chatgpt' });
      expect(await time.passes(10, voice.start(call))).toEqual(ANSWERED);
      await time.passes(60);
      expect(heard).toEqual([]);
    });

    it.each([
      ['unsupported', -32601, 'Method not found'],
      ['unsupported', -32600, 'Invalid request: unknown variant `thread/realtime/start`'],
      ['unsupported', -32600, 'thread/realtime/start requires experimentalApi capability'],
      ['unavailable', -32600, 'Invalid request: missing field `transport`'],
      ['unavailable', -32603, 'internal error'],
    ])('says %s when Codex refuses the request with %i, %s', async (code, refusal, message) => {
      const { voice, asked } = codex({ script: { [START]: () => ({ error: { code: refusal, message } }) } });
      await expect(voice.start(call)).resolves.toMatchObject({ status: 'rejected', code });
      // Codex made nothing of it: there is nothing to let go of.
      expect(asked(STOP)).toEqual([]);
    });

    it.each([
      [
        'that Codex gives up',
        (_: Params, tell: Tell) => {
          tell(STARTED);
          tell(ERROR, { message: 'the model is overloaded' });
          return TAKEN;
        },
      ],
      ['that Codex never answers', () => TAKEN],
    ])('%s is let go of before it is said to have failed', async (_, start) => {
      const time = clock();
      const { voice, wire, heard } = codex({ script: { [START]: start }, answerMs: 40 });
      const receipt = await time.passes(60, voice.start(call));
      expect(receipt).toMatchObject({ status: 'rejected', code: 'unavailable' });
      expect(wire.filter((each) => each.endsWith(STOP))).toHaveLength(1);
      expect(wire.at(-1)).toBe(`told ${CLOSED}`);
      expect(heard).toEqual([]);
    });

    it('is given up in the same time when Codex does not even take the connection', async () => {
      const { voice, wire } = codex({ script: { initialize: () => undefined }, answerMs: 20 });
      await expect(voice.start(call)).resolves.toEqual({
        status: 'rejected',
        code: 'unavailable',
        reason: 'Codex did not answer the call in time',
      });
      expect(wire).toEqual(['0 initialize']);
    });

    it('is not lost with the connection of the dial before it, which Codex refused and which closes late', async () => {
      let refusing = true;
      const { voice, heard, wire } = codex({
        script: { initialize: () => (refusing ? { error: { code: -32603, message: 'not now' } } : TAKEN) },
      });
      await expect(voice.start(call)).resolves.toEqual({
        status: 'rejected',
        code: 'unavailable',
        reason: 'Codex refused the request (-32603)',
      });
      refusing = false;
      await expect(voice.start(call)).resolves.toEqual(ANSWERED);
      expect(wire.slice(0, 3)).toEqual(['0 initialize', '0 closes', '1 initialize']);
      expect(heard).toEqual([]);
    });

    it('lets no offer leave once it was stopped while the sign-in was read', async () => {
      let read: ((answer: Answer) => void) | undefined;
      const { voice, asked } = codex({
        script: { 'account/read': () => new Promise<Answer>((resolve) => void (read = resolve)) },
      });
      const starting = voice.start(call);
      await vi.waitFor(() => expect(read).toBeDefined());
      await voice.stop();
      await expect(starting).resolves.toMatchObject({ status: 'rejected', code: 'unavailable' });
      read!({ result: { account: { type: 'chatgpt' } } });
      await pause();
      expect(asked(START)).toEqual([]);
      expect(asked(STOP)).toEqual([]);
    });

    it('is not given up with the one that was called off before it, whose sign-in is read late', async () => {
      const reads: ((answer: Answer) => void)[] = [];
      const { voice } = codex({
        script: { 'account/read': () => new Promise<Answer>((resolve) => void reads.push(resolve)) },
      });
      const calledOff = voice.start(call);
      await vi.waitFor(() => expect(reads).toHaveLength(1));
      await voice.stop();
      const starting = voice.start(call);
      await vi.waitFor(() => expect(reads).toHaveLength(2));
      reads[0]!({ result: { account: null } });
      reads[1]!({ result: { account: { type: 'chatgpt' } } });
      await expect(starting).resolves.toEqual(ANSWERED);
      await expect(calledOff).resolves.toMatchObject({ status: 'rejected', code: 'unavailable' });
    });

    it.each([
      ['the answer', ANSWER, { sdp: 'an answer to somebody else' }],
      ['the failure', ERROR, { message: 'the model is overloaded' }],
    ])("does not take %s of somebody else's for its own while it reads the sign-in", async (_, method, params) => {
      let read: ((answer: Answer) => void) | undefined;
      const { voice, tell } = codex({
        script: { 'account/read': () => new Promise<Answer>((resolve) => void (read = resolve)) },
      });
      const starting = voice.start(call);
      await vi.waitFor(() => expect(read).toBeDefined());
      tell(method, params);
      read!({ result: { account: { type: 'chatgpt' } } });
      await expect(starting).resolves.toEqual(ANSWERED);
    });

    it('keeps its call when Codex answers the offer and never the request', async () => {
      const time = clock();
      const { voice } = codex({
        requestTimeoutMs: 40,
        script: {
          [START]: (_, tell) => {
            tell(ANSWER, { sdp: 'the answer' });
            return undefined;
          },
        },
      });
      expect(await time.passes(20, voice.start(call))).toEqual(ANSWERED);
      await time.passes(60);
      expect(await time.passes(20, voice.tell('news'))).toEqual({ status: 'sent' });
    });

    it('is refused while Codex may still answer the one before it, as it would take that answer for its own', async () => {
      // This Codex does one thing after another, so a stop waits for the answer to the dial before it. It is at the first
      // answer for longer than a stop is waited for: until the next dial leaves, or the test lets it catch up.
      const work: ((tell: Tell) => void)[] = [];
      const catchUp = (told: Tell): void => {
        for (const each of work.splice(0)) each(told);
      };
      const { voice, heard, asked, tell } = codex({
        closeMs: 20,
        script: {
          [START]: ({ transport }, told) => {
            work.push((say) => say(ANSWER, { sdp: `the answer to ${(transport as Params).sdp}` }));
            if (asked(START).length > 1) catchUp(told);
            return TAKEN;
          },
          [STOP]: () => {
            work.push((say) => say(CLOSED, { reason: 'requested' }));
            return TAKEN;
          },
        },
      });
      const first = voice.start({ ...call, offer: 'the first offer' });
      await vi.waitFor(() => expect(asked(START)).toHaveLength(1));
      const stopping = voice.stop();
      // Somebody dials again at once, and does not wait for the stop.
      await expect(voice.start({ ...call, offer: 'the second offer' })).resolves.toEqual({
        status: 'rejected',
        code: 'unavailable',
        reason: 'Codex has not let go of the call before',
      });
      // It waited for the stop that was under way, and has nothing of its own to be let go of.
      expect(asked(STOP)).toHaveLength(1);
      await stopping;
      await expect(first).resolves.toMatchObject({ status: 'rejected', code: 'unavailable' });
      catchUp(tell);
      await expect(voice.start({ ...call, offer: 'the third offer' })).resolves.toEqual({
        status: 'answered',
        answer: 'the answer to the third offer',
      });
      expect(heard).toEqual([]);
    });

    it('is not ended by the end of the call before it, told once more before the answer', async () => {
      const { voice, heard } = codex({
        script: {
          [START]: (_, tell) => {
            tell(CLOSED, { reason: 'requested' });
            tell(STARTED);
            tell(ANSWER, { sdp: 'the answer' });
            return TAKEN;
          },
        },
      });
      await expect(voice.start(call)).resolves.toEqual(ANSWERED);
      expect(heard).toEqual([]);
      await expect(voice.tell('news')).resolves.toEqual({ status: 'sent' });
    });

    it('is answered though its call ends in the same breath, and that end is told', async () => {
      const { voice, heard } = codex({
        script: {
          [START]: (_, tell) => {
            tell(ANSWER, { sdp: 'the answer' });
            tell(CLOSED, { reason: 'transport_closed' });
            return TAKEN;
          },
        },
      });
      await expect(voice.start(call)).resolves.toEqual(ANSWERED);
      expect(heard).toEqual([{ type: 'ended', reason: 'lost' }]);
    });
  });

  describe('a stop', () => {
    it('is over once Codex said it let go, and the call with it', async () => {
      let letGo: (() => void) | undefined;
      const { voice, tell, heard, asked } = codex({
        script: {
          [STOP]: () => {
            letGo = () => tell(CLOSED, { reason: 'requested' });
            return TAKEN;
          },
        },
      });
      await voice.start(call);
      const stopped = vi.fn();
      // Two askers wait for one stop.
      const stopping = Promise.all([voice.stop().then(stopped), voice.stop()]);
      await vi.waitFor(() => expect(letGo).toBeDefined());
      await pause();
      expect(stopped).not.toHaveBeenCalled();
      expect(heard).toEqual([]);
      letGo!();
      await stopping;
      expect(heard).toEqual([{ type: 'ended', reason: 'asked' }]);
      expect(asked(STOP)).toEqual([{ threadId: THREAD }]);
    });

    it('is given up when Codex says nothing, and asked again before the next dial', async () => {
      let silent = true;
      const { voice, heard, calls, during } = codex({
        closeMs: 20,
        script: {
          [STOP]: ({ threadId }, tell) => {
            if (silent) return undefined;
            calls.delete(threadId);
            tell(CLOSED, { reason: 'requested' });
            return TAKEN;
          },
        },
      });
      await voice.start(call);
      await voice.stop();
      expect(heard).toEqual([{ type: 'ended', reason: 'asked' }]);
      silent = false;
      await expect(during(() => expect(voice.start(call)).resolves.toEqual(ANSWERED))).resolves.toEqual([
        `0 ${STOP}`,
        `told ${CLOSED}`,
        '0 account/read',
        `0 ${START}`,
        `told ${STARTED}`,
        `told ${ANSWER}`,
      ]);
      expect(heard).toHaveLength(1);
    });

    it('asks nothing where nothing was dialled', async () => {
      const { voice, wire, during } = codex();
      await voice.stop();
      expect(wire).toEqual([]);
      await voice.start(call);
      await voice.stop();
      await expect(during(() => voice.stop())).resolves.toEqual([]);
    });

    it('settles a dial that waits for its answer, once Codex let go of it', async () => {
      const { voice, asked, wire } = codex({ script: { [START]: () => TAKEN } });
      const starting = voice.start(call);
      await vi.waitFor(() => expect(asked(START)).toHaveLength(1));
      await voice.stop();
      await expect(starting).resolves.toEqual({
        status: 'rejected',
        code: 'unavailable',
        reason: 'the call was stopped before it was answered',
      });
      expect(wire.slice(-2)).toEqual([`0 ${STOP}`, `told ${CLOSED}`]);
    });
  });

  it.each([
    ['its line went', 'transport_closed', { type: 'ended', reason: 'lost' }],
    ['somebody else stopped it', 'requested', { type: 'ended', reason: 'asked' }],
    ['Codex gave it up', 'error', { type: 'ended', reason: 'failed', detail: 'error' }],
    ['Codex gave it up in a sentence', 'You asked: what are my agents doing?', { type: 'ended', reason: 'failed' }],
    ['Codex gave no reason', undefined, { type: 'ended', reason: 'failed' }],
  ])('says how a call ended by itself: %s', async (_, reason, ended) => {
    const { voice, calls, tell, heard, asked } = codex();
    await voice.start(call);
    calls.clear();
    tell(CLOSED, { reason });
    expect(heard).toEqual([ended]);
    await expect(voice.tell('news')).resolves.toEqual({ status: 'rejected', reason: 'no call stands' });
    await expect(voice.start(call)).resolves.toEqual(ANSWERED);
    expect(asked(STOP)).toEqual([]);
  });

  describe('a call whose connection drops', () => {
    it('is lost, and what still stands of it is let go of before the next dial', async () => {
      const { voice, heard, calls, drop, during } = codex();
      await voice.start(call);
      drop();
      expect(heard).toEqual([{ type: 'ended', reason: 'lost' }]);
      expect(calls.has(THREAD)).toBe(true);
      await expect(during(() => expect(voice.start(call)).resolves.toEqual(ANSWERED))).resolves.toEqual([
        ...opening(1),
        `1 ${STOP}`,
        `told ${CLOSED}`,
        '1 account/read',
        `1 ${START}`,
        `told ${STARTED}`,
        `told ${ANSWER}`,
      ]);
      expect(heard).toHaveLength(1);
    });

    it("is let go of by its host's stop too, once", async () => {
      const { voice, heard, calls, drop, during } = codex();
      await voice.start(call);
      drop();
      await expect(during(() => voice.stop())).resolves.toEqual([...opening(1), `1 ${STOP}`, `told ${CLOSED}`]);
      expect(calls.size).toBe(0);
      await expect(voice.start(call)).resolves.toEqual(ANSWERED);
      await expect(during(() => undefined)).resolves.toEqual([]);
      expect(heard).toEqual([{ type: 'ended', reason: 'lost' }]);
    });

    it('costs the next call nothing when a dial that waited for its end was called off', async () => {
      const time = clock();
      const { voice, heard, drop, asked } = codex({ answerMs: 40 });
      expect(await time.passes(20, voice.start(call))).toEqual(ANSWERED);
      drop();
      const calledOff = voice.start(call);
      await time.passes(20, voice.stop());
      await expect(calledOff).resolves.toMatchObject({ status: 'rejected', code: 'unavailable' });
      expect(await time.passes(20, voice.start(call))).toEqual(ANSWERED);
      await time.passes(60);
      expect(heard).toEqual([{ type: 'ended', reason: 'lost' }]);
      expect(asked('account/read')).toHaveLength(2);
      expect(asked(START)).toHaveLength(2);
    });

    it('is let go of when it was not answered yet, before the dial is said to have failed', async () => {
      const { voice, asked, calls, drop, heard } = codex({
        script: {
          [START]: ({ threadId }) => {
            calls.add(threadId);
            return TAKEN;
          },
        },
      });
      const starting = voice.start(call);
      await vi.waitFor(() => expect(calls.size).toBe(1));
      drop();
      await expect(starting).resolves.toMatchObject({ status: 'rejected', code: 'unavailable' });
      expect(calls.size).toBe(0);
      expect(asked(STOP)).toHaveLength(1);
      expect(heard).toEqual([]);
    });

    it('ends a stop that waits for its end', async () => {
      const { voice, asked, drop, heard } = codex({ script: { [STOP]: () => TAKEN } });
      await voice.start(call);
      const stopping = voice.stop();
      await vi.waitFor(() => expect(asked(STOP)).toHaveLength(1));
      drop();
      await stopping;
      expect(heard).toEqual([{ type: 'ended', reason: 'lost' }]);
    });

    it.each([
      ['a stop', (voice: AgentVoiceService) => voice.stop(), undefined],
      ['a dial', (voice: AgentVoiceService) => voice.start(call), ANSWERED],
    ])('is let go of by %s as soon as its end is told, while another stop waits', async (_, ask, outcome) => {
      let silent = true;
      const { voice, calls, asked, drop } = codex({
        script: {
          [STOP]: ({ threadId }, tell) => {
            if (silent) return undefined;
            calls.delete(threadId);
            tell(CLOSED, { reason: 'requested' });
            return TAKEN;
          },
        },
      });
      await voice.start(call);
      const stopping = voice.stop();
      await vi.waitFor(() => expect(asked(STOP)).toHaveLength(1));
      silent = false;
      const next = new Promise<unknown>((resolve) => voice.subscribe(() => resolve(ask(voice))));
      drop();
      await stopping;
      await expect(next).resolves.toEqual(outcome);
      expect(asked(STOP)).toHaveLength(2);
    });

    it('is lost with its app-server, and the next dial says that Codex cannot be reached', async () => {
      const { voice, heard, exit } = codex();
      await voice.start(call);
      exit();
      await expect(voice.start(call)).resolves.toEqual({
        status: 'rejected',
        code: 'unavailable',
        reason: 'Codex cannot be reached',
      });
      expect(heard).toEqual([{ type: 'ended', reason: 'lost' }]);
    });
  });

  describe('a thread the terminal leaves', () => {
    it('loses its call at once, and its connection once Codex let go; the next call is on the next thread', async () => {
      const { voice, heard, leave, observe, during, asked } = codex();
      await voice.start(call);
      await expect(
        during(async () => {
          leave();
          expect(heard).toEqual([{ type: 'ended', reason: 'lost' }]);
          await voice.stop();
        }),
      ).resolves.toEqual([`0 ${STOP}`, `told ${CLOSED}`, '0 closes']);
      observe('thread-2');
      await expect(voice.start(call)).resolves.toEqual(ANSWERED);
      expect(asked('thread/resume')).toEqual([
        { threadId: THREAD, excludeTurns: true },
        { threadId: 'thread-2', excludeTurns: true },
      ]);
      expect(asked(START).map(({ threadId }) => threadId)).toEqual([THREAD, 'thread-2']);
      expect(heard).toHaveLength(1);
    });

    it('takes a connection that holds no call with it, and asks nothing', async () => {
      const { voice, leave, during } = codex();
      await voice.start(call);
      await voice.stop();
      await expect(
        during(async () => {
          leave();
          await voice.stop();
        }),
      ).resolves.toEqual(['0 closes']);
    });
  });

  describe('a line that is taken back', () => {
    it('is joined by its id, with no offer and no sign-in read, once Codex says it began', async () => {
      const { voice, heard, asked, tell } = codex();
      await expect(voice.rejoin('line-1')).resolves.toEqual({ status: 'sent' });
      expect(asked('account/read')).toEqual([]);
      expect(asked(START)).toEqual([
        {
          threadId: THREAD,
          version: 'v3',
          outputModality: 'audio',
          includeStartupContext: false,
          transport: { type: 'existingCall', callId: 'line-1' },
        },
      ]);
      tell(SAID, { role: 'user', text: 'Are you there?' });
      expect(heard).toEqual([{ type: 'said', who: 'person', text: 'Are you there?' }]);
    });

    it('is not joined when it is gone, and what Codex made of it is let go of', async () => {
      const { voice, asked } = codex({
        script: {
          [START]: (_, tell) => {
            tell(ERROR, { message: 'no such call' });
            return TAKEN;
          },
        },
      });
      await expect(voice.rejoin('line-1')).resolves.toEqual({
        status: 'rejected',
        reason: 'Codex could not place the call',
      });
      expect(asked(STOP)).toHaveLength(1);
    });
  });

  it('tells and speaks only while a call stands, and says when Codex refused it', async () => {
    let refusing = false;
    const append = (): Answer => (refusing ? { error: { code: -32600, message: 'not now' } } : TAKEN);
    const { voice, asked } = codex({
      script: { 'thread/realtime/appendText': append, 'thread/realtime/appendSpeech': append },
    });
    const none = { status: 'rejected', reason: 'no call stands' };
    await expect(voice.tell('early')).resolves.toEqual(none);
    const starting = voice.start(call);
    await expect(voice.speak('early')).resolves.toEqual(none);
    await starting;
    await expect(voice.tell('A task of yours is done.')).resolves.toEqual({ status: 'sent' });
    await expect(voice.speak('One moment.')).resolves.toEqual({ status: 'sent' });
    refusing = true;
    const refused = { status: 'rejected', reason: 'Codex refused the request (-32600)' };
    await expect(voice.tell('refused')).resolves.toEqual(refused);
    await expect(voice.speak('refused')).resolves.toEqual(refused);
    // Not while Codex is letting go of it either.
    const stopping = voice.stop();
    await expect(voice.tell('late')).resolves.toEqual(none);
    await expect(voice.speak('late')).resolves.toEqual(none);
    await stopping;
    await expect(voice.tell('later')).resolves.toEqual(none);
    expect(asked('thread/realtime/appendText')).toEqual([
      { threadId: THREAD, role: 'developer', text: 'A task of yours is done.' },
      { threadId: THREAD, role: 'developer', text: 'refused' },
    ]);
    expect(asked('thread/realtime/appendSpeech')).toEqual([
      { threadId: THREAD, text: 'One moment.' },
      { threadId: THREAD, text: 'refused' },
    ]);
  });

  it('sends no words once the end was told, though they were asked for before it', async () => {
    const { voice, tell, during } = codex();
    await voice.start(call);
    await expect(
      during(async () => {
        const telling = voice.tell('news');
        tell(CLOSED, { reason: 'transport_closed' });
        await expect(telling).resolves.toEqual({ status: 'rejected', reason: 'no call stands' });
      }),
    ).resolves.toEqual([`told ${CLOSED}`]);
  });

  it('opens no connection for words that no call is there for', async () => {
    const { voice, drop, during } = codex();
    await voice.start(call);
    drop();
    await expect(during(() => voice.tell('news'))).resolves.toEqual([]);
  });

  it('answers no request of the agent: the person does, in the terminal', async () => {
    const { voice, send, replies } = codex();
    await voice.start(call);
    send({ id: 7, method: 'item/commandExecution/requestApproval', params: { threadId: THREAD } });
    await pause();
    expect(replies).toEqual([]);
  });

  it('puts nothing of a call into a reason, a detail or a log, whatever Codex quotes of it', async () => {
    const written: unknown[] = [];
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation((...said) => void written.push(said));
    }
    for (const stream of [process.stdout, process.stderr]) {
      vi.spyOn(stream, 'write').mockImplementation((said) => written.push(said) > 0);
    }
    const quotes: Served = (params) => ({ error: { code: -32603, message: JSON.stringify(params) } });
    let start = quotes;
    const { voice, heard, tell } = codex({
      script: {
        [START]: (...asked) => start(...asked),
        'thread/realtime/appendText': quotes,
        'thread/realtime/appendSpeech': quotes,
      },
    });
    const secret = { offer: 'SECRET offer', items: [{ role: 'user', text: 'SECRET item' }] } as const;
    const outcomes = [await voice.start(secret), await voice.rejoin('SECRET line')];
    start = (params, told) => {
      told(ERROR, { message: JSON.stringify(params) });
      return TAKEN;
    };
    outcomes.push(await voice.start(secret), await voice.rejoin('SECRET line'));
    start = (_, told) => {
      told(ANSWER, { sdp: 'SECRET answer' });
      return TAKEN;
    };
    await expect(voice.start(secret)).resolves.toEqual({ status: 'answered', answer: 'SECRET answer' });
    outcomes.push(await voice.tell('SECRET news'), await voice.speak('SECRET words'));
    tell(ERROR, { message: 'SECRET line of the call' });
    tell(CLOSED, { reason: 'SECRET line of the call' });
    expect(outcomes.map(({ status }) => status)).toEqual(Array(6).fill('rejected'));
    expect(heard).toEqual([{ type: 'ended', reason: 'failed' }]);
    expect(JSON.stringify([outcomes, heard, written])).not.toContain('SECRET');
  });

  it('asks nothing while no thread is attached, or after the run ended', async () => {
    const { voice, observe, dispose, wire } = codex();
    observe(undefined);
    await expect(voice.start(call)).resolves.toEqual({
      status: 'rejected',
      code: 'unavailable',
      reason: 'no Codex thread is attached',
    });
    await dispose();
    observe(THREAD);
    const reason = 'the agent binding is disposed';
    await expect(voice.start(call)).resolves.toEqual({ status: 'rejected', code: 'unavailable', reason });
    await expect(voice.rejoin('line-1')).resolves.toEqual({ status: 'rejected', reason });
    await expect(voice.tell('late')).resolves.toMatchObject({ status: 'rejected' });
    await voice.stop();
    expect(wire).toEqual([]);
  });

  describe('a run that ends', () => {
    it('ends its call first: Codex lets go, then the connection closes', async () => {
      const { voice, heard, dispose, during } = codex();
      await voice.start(call);
      await expect(during(() => Promise.all([dispose(), dispose()]))).resolves.toEqual([
        `0 ${STOP}`,
        `told ${CLOSED}`,
        '0 closes',
      ]);
      expect(heard).toEqual([{ type: 'ended', reason: 'lost' }]);
    });

    it('waits a moment and no longer for a Codex that says nothing', async () => {
      const { voice, heard, dispose, during } = codex({ script: { [STOP]: () => undefined }, leaveMs: 20 });
      await voice.start(call);
      await expect(during(dispose)).resolves.toEqual([`0 ${STOP}`, '0 closes']);
      expect(heard).toEqual([{ type: 'ended', reason: 'lost' }]);
    });

    it('ends a stop that waits for its end', async () => {
      const { voice, asked, dispose } = codex({ script: { [STOP]: () => TAKEN }, closeMs: 60_000, leaveMs: 20 });
      await voice.start(call);
      const stopping = voice.stop();
      await vi.waitFor(() => expect(asked(STOP)).toHaveLength(1));
      await dispose();
      await stopping;
    });

    it('waits for the call of a thread that the terminal left just before', async () => {
      const { voice, leave, dispose, during } = codex();
      await voice.start(call);
      await expect(
        during(() => {
          leave();
          return dispose();
        }),
      ).resolves.toEqual([`0 ${STOP}`, `told ${CLOSED}`, '0 closes']);
    });

    it('settles a dial that is under way', async () => {
      const { voice, wire, dispose } = codex({ script: { initialize: () => undefined } });
      const starting = voice.start(call);
      await vi.waitFor(() => expect(wire).toEqual(['0 initialize']));
      await dispose();
      await expect(starting).resolves.toEqual({
        status: 'rejected',
        code: 'unavailable',
        reason: 'the agent binding is disposed',
      });
      expect(wire).toEqual(['0 initialize', '0 closes']);
    });
  });
});
