import type {
  AgentVoiceEvent,
  AgentVoiceReceipt,
  AgentVoiceRefusal,
  AgentVoiceService,
  AgentVoiceStartReceipt,
} from '@vibefield/puppeteer-core';
import { rec, str } from '../normalization/types.js';
import { AppServerError, AppServerRequestTimeoutError, type Transport } from '../transport/app-server-client.js';
import { createCodexThreadRail, unserved } from '../transport/thread-rail.js';

/**
 * Spoken calls on a Codex thread. The person's device holds a WebRTC line to the model's own service, and Codex joins
 * it through the app-server the session already owns: it writes down what both sides say, and a turn of the thread
 * does what the voice passes on. Measured with the installed 0.179.0 and 0.180.0 (findings C16):
 *
 * - A dial (`thread/realtime/start`, with the device's offer) is answered at once with nothing. The answer is told
 *   afterwards, as everything of a call is, and only to a subscribed connection that opted in to `experimentalApi`. So
 *   the calls have a connection of their own (`transport/thread-rail.ts`). The first call opens it: a run that nobody
 *   talks to has none.
 * - A thread holds one call, and what Codex tells of it names the thread and never the call. So a call is over at
 *   Codex's own `closed` and not before. A dial goes out once the call before it is, and is refused while that word is
 *   missing.
 * - The call is the thread's, not the connection's: when its connection goes it stands on, with nobody listening. It
 *   is let go of over the next connection, before the next dial or at the host's `stop`.
 *
 * What Codex says of an error can quote what it was sent or what was said. So its words stay here, and a reason names
 * the request and Codex's own code for it.
 */

/**
 * The first Codex minor a call was held on. `thread/realtime/*` is in the wire of older ones (0.177.3 is the oldest
 * read), but no call was tried there, so none is offered.
 */
export const CODEX_VOICE_SINCE = 179;

/** How long a dial may take, from the connection to the answer. The slowest of 153 offers was answered after 8.2 s. */
const ANSWER_MS = 10_000;
/**
 * How long Codex may take to say that it let go of a call. The slowest took 3.3 s. A dial that still waits for its
 * answer is let go of after that answer (findings C16), which can take longer than this.
 */
const CLOSE_MS = 5_000;
/** The same for a thread that is left and for a run that ends, which somebody waits for. */
const LEAVE_MS = 1_000;

export interface CodexVoiceOptions {
  /** A new connection to the session's private app-server. */
  connect(): Transport;
  /** The thread a call can be placed on; undefined while there is none. */
  threadId(): string | undefined;
  requestTimeoutMs?: number | undefined;
  answerMs?: number | undefined;
  closeMs?: number | undefined;
  leaveMs?: number | undefined;
}

export interface CodexVoice {
  readonly service: AgentVoiceService;
  /** The TUI left the thread. A call stays with the thread it was placed on, so it ends. */
  leave(): void;
  /** The run ends, and its call with it: Codex is asked to let go before the connection goes. */
  dispose(): Promise<void>;
}

type Refused = Extract<AgentVoiceStartReceipt, { status: 'rejected' }>;

const DISPOSED = 'the agent binding is disposed';
/** Codex's words for a thread that holds a call. Trying again does not help; a stop does. */
const HOLDS_A_CALL = /temporarily unavailable/iu;
/** A word of Codex's protocol, as `closed` gives for its reason. A sentence is none. */
const PROTOCOL_WORD = /^[a-z_]{1,40}$/u;

const refused = (code: AgentVoiceRefusal, reason: string): Refused => ({ status: 'rejected', code, reason });

function why(cause: unknown): string {
  if (cause instanceof AppServerError) return `Codex refused the request (${cause.body.code})`;
  if (cause instanceof AppServerRequestTimeoutError) return `Codex did not answer ${cause.method} in time`;
  return 'Codex cannot be reached';
}

/**
 * Codex holds calls for a ChatGPT sign-in. Asked before each: a person can sign in or out in the TUI at any time.
 * Only `account: null` says that nobody is signed in, and not on a provider that needs no sign-in to OpenAI. An answer
 * without an account at all is one this adapter does not know (`codexProfileIdentityFrom` reads it so too).
 */
function barred(answer: unknown): Refused | undefined {
  const read = rec(answer);
  const account = rec(read?.account);
  if (account?.type === 'chatgpt') return undefined;
  if (account || read?.requiresOpenaiAuth === false) {
    return refused('unsupported', 'Codex holds calls for a ChatGPT sign-in alone');
  }
  if (read?.account === null) return refused('signed-out', 'Codex is signed out');
  return refused('unavailable', 'Codex did not say who is signed in');
}

interface Call {
  /** A device's offer, which Codex answers, or a line that stands already, which Codex says it `started` on. */
  readonly on: 'offer' | 'line';
  /** The answer, empty for a line, or the refusal. */
  readonly settle: (outcome: string | Refused) => void;
  /** The dial left: whatever Codex makes of it has to be let go of. */
  dialled: boolean;
  /** Codex took the line: what is said is told, and so is the end. */
  stands: boolean;
  timer?: ReturnType<typeof setTimeout> | undefined;
}

/** The calls of one thread, one at a time, over one connection. */
function createThreadCalls(threadId: string, options: CodexVoiceOptions, publish: (event: AgentVoiceEvent) => void) {
  let call: Call | undefined;
  /** A call that was placed here may still stand beside `call`: Codex never said that it let go of it. */
  let owed = false;
  /** The last dial met a call that was not placed here. */
  let met = false;
  let releasing: Promise<void> | undefined;
  let released: (() => void) | undefined;

  const rail = createCodexThreadRail({
    name: 'puppeteer-voice',
    connect: () => options.connect(),
    threadId: () => threadId,
    onNotification: (method, params) => {
      if (params.threadId === threadId) hear(method, params);
    },
    onClosed: () => {
      released?.();
      lose('the connection to Codex closed');
    },
    requestTimeoutMs: options.requestTimeoutMs,
  });

  /** Ask Codex to let go of the thread's call, and wait for its word that it has. Everybody who asks waits together. */
  function release(): Promise<void> {
    owed = true;
    releasing ??= new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        // Cleared here and not a moment later: whoever hears that the connection went can ask right there, and Codex
        // has to be asked again. The request that went with it fails after that, when the next wait may stand.
        if (released === done) {
          releasing = undefined;
          released = undefined;
        }
        resolve();
      };
      const timer = setTimeout(done, options.closeMs ?? CLOSE_MS);
      timer.unref?.();
      released = done;
      rail
        .open()
        .then((client) => client.request('thread/realtime/stop', { threadId }))
        .catch(done);
    });
    return releasing;
  }

  function end(reason: 'asked' | 'lost' | 'failed', detail?: string): void {
    call = undefined;
    publish({ type: 'ended', reason, ...(detail === undefined ? {} : { detail }) });
  }

  /** The dial came to nothing. What Codex may have made of it is let go of before anybody hears. */
  function giveUp(mine: Call, refusal: Refused): void {
    if (call !== mine || mine.stands) return;
    call = undefined;
    clearTimeout(mine.timer);
    if (mine.dialled && owed) void release().then(() => mine.settle(refusal));
    else mine.settle(refusal);
  }

  /** The call's connection, its thread or its run went, or a dial was called off. Codex may hold it all the same. */
  function lose(reason: string): void {
    const mine = call;
    if (!mine) return;
    if (mine.dialled) owed = true;
    if (mine.stands) end('lost');
    else giveUp(mine, refused('unavailable', reason));
  }

  function answered(mine: Call, answer: string): void {
    if (!mine.dialled || mine.stands) return;
    clearTimeout(mine.timer);
    mine.stands = true;
    met = false;
    mine.settle(answer);
  }

  function hear(method: string, params: Record<string, unknown>): void {
    switch (method) {
      case 'thread/realtime/closed': {
        owed = false;
        met = false;
        // Codex says it of a thread without a call too, when it is asked to let go of one. So an end can be told twice,
        // and one that is told before the answer to a dial is the end of the call before.
        if (call?.stands) {
          const reason = str(params.reason) ?? '';
          if (reason === 'requested') end('asked');
          else if (reason === 'transport_closed') end('lost');
          else end('failed', PROTOCOL_WORD.test(reason) ? reason : undefined);
        }
        released?.();
        return;
      }
      case 'thread/realtime/sdp': {
        const answer = str(params.sdp);
        if (call?.on === 'offer' && answer !== undefined) answered(call, answer);
        return;
      }
      case 'thread/realtime/started':
        // Codex says it before every answer as well.
        if (call?.on === 'line') answered(call, '');
        return;
      case 'thread/realtime/error':
        // One that is told while a call stands is followed by its end.
        if (!call?.dialled || call.stands) return;
        if (HOLDS_A_CALL.test(str(params.message) ?? '')) {
          met = true;
          return giveUp(call, refused('busy', 'the thread already holds a call'));
        }
        return lose('Codex could not place the call');
      case 'thread/realtime/transcript/delta':
        return say('saying', params.role, str(params.delta));
      case 'thread/realtime/transcript/done':
        return say('said', params.role, str(params.text)?.trim());
      case 'thread/realtime/itemAdded': {
        const item = rec(params.item);
        const text = item?.type === 'handoff_request' ? str(item.input_transcript)?.trim() : undefined;
        if (text && call?.stands) publish({ type: 'handed-over', text });
        return;
      }
      default:
    }
  }

  function say(type: 'saying' | 'said', role: unknown, text: string | undefined): void {
    const who = role === 'user' ? 'person' : role === 'assistant' ? 'agent' : undefined;
    if (who && text && call?.stands) publish({ type, who, text });
  }

  async function dial(mine: Call, params: Record<string, unknown>): Promise<void> {
    // A dial over a call that stands is refused. One that leaves while Codex still works on another can be handed the
    // answer to that one, as an answer names no offer (findings C16).
    if (owed) await release();
    if (call !== mine) return;
    mine.timer = setTimeout(() => {
      if (call === mine) lose('Codex did not answer the call in time');
    }, options.answerMs ?? ANSWER_MS);
    mine.timer.unref?.();
    const client = await rail.open();
    // Codex is there, was asked and waited for, and has not said that it let go.
    if (owed) return giveUp(mine, refused('unavailable', 'Codex has not let go of the call before'));
    if (mine.on === 'offer') {
      const bar = barred(await client.request('account/read', { refreshToken: false }));
      if (bar) return giveUp(mine, bar);
    }
    // Called off meanwhile: no offer leaves for a call that nobody waits for.
    if (call !== mine) return;
    mine.dialled = true;
    await client.request('thread/realtime/start', {
      threadId,
      version: 'v3',
      outputModality: 'audio',
      includeStartupContext: false,
      ...params,
    });
  }

  return {
    async place(on: Call['on'], params: Record<string, unknown>): Promise<string | Refused> {
      if (call) return refused('busy', 'the thread already holds a call');
      return new Promise<string | Refused>((settle) => {
        const mine: Call = { on, settle, dialled: false, stands: false };
        call = mine;
        dial(mine, params).catch((cause: unknown) => {
          const unserving = cause instanceof AppServerError && unserved(cause);
          giveUp(
            mine,
            unserving ? refused('unsupported', 'this Codex serves no calls') : refused('unavailable', why(cause)),
          );
        });
      });
    },
    async append(method: string, params: Record<string, unknown>): Promise<AgentVoiceReceipt> {
      // Words that reach Codex after the call become an error of the thread's own, which the terminal is told too
      // (findings C16). So none leave once Codex was asked to let go, or once it said that the call is over.
      const over = (): boolean => !call?.stands || releasing !== undefined;
      const none = { status: 'rejected', reason: 'no call stands' } as const;
      if (over()) return none;
      try {
        const client = await rail.open();
        if (over()) return none;
        await client.request(method, { threadId, ...params });
        return { status: 'sent' };
      } catch (cause) {
        return { status: 'rejected', reason: why(cause) };
      }
    },
    async stop(): Promise<void> {
      if (!call?.stands) lose('the call was stopped before it was answered');
      if (!call && !owed && !met) return;
      const mine = call;
      await release();
      // Codex never said that it did. Nothing more of the call is heard here either way.
      if (mine && call === mine) end('asked');
    },
    async leave(reason: string): Promise<void> {
      lose(reason);
      if (owed) {
        const enough = new Promise<void>((resolve) => {
          setTimeout(resolve, options.leaveMs ?? LEAVE_MS).unref?.();
        });
        await Promise.race([release(), enough]);
      }
      await rail.dispose();
      released?.();
    },
  };
}

export function createCodexVoice(options: CodexVoiceOptions): CodexVoice {
  const listeners = new Set<(event: AgentVoiceEvent) => void>();
  let calls: ReturnType<typeof createThreadCalls> | undefined;
  let left: Promise<unknown> = Promise.resolve();
  let closed = false;

  function publish(event: AgentVoiceEvent): void {
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {
        // A consumer's fault costs the call nothing.
      }
    }
  }

  async function place(on: Call['on'], params: Record<string, unknown>): Promise<string | Refused> {
    if (closed) return refused('unavailable', DISPOSED);
    const threadId = options.threadId();
    if (!threadId) return refused('unavailable', 'no Codex thread is attached');
    calls ??= createThreadCalls(threadId, options, publish);
    return calls.place(on, params);
  }

  const append = async (method: string, params: Record<string, unknown>): Promise<AgentVoiceReceipt> =>
    calls?.append(method, params) ?? { status: 'rejected', reason: 'no call stands' };

  function leave(reason: string): void {
    left = Promise.all([left, calls?.leave(reason)]);
    calls = undefined;
  }

  return {
    service: {
      async start({ offer, items }): Promise<AgentVoiceStartReceipt> {
        const placed = await place('offer', {
          prompt: null,
          initialItems: items.map(({ role, text }) => ({ role, text })),
          transport: { type: 'webrtc', sdp: offer },
        });
        return typeof placed === 'string' ? { status: 'answered', answer: placed } : placed;
      },
      async rejoin(lineId): Promise<AgentVoiceReceipt> {
        const placed = await place('line', { transport: { type: 'existingCall', callId: lineId } });
        return typeof placed === 'string' ? { status: 'sent' } : { status: 'rejected', reason: placed.reason };
      },
      tell: (text) => append('thread/realtime/appendText', { role: 'developer', text }),
      speak: (text) => append('thread/realtime/appendSpeech', { text }),
      async stop(): Promise<void> {
        await Promise.all([left, calls?.stop()]);
      },
      subscribe(listener): () => void {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
    },
    leave: () => leave('the terminal left the thread'),
    async dispose(): Promise<void> {
      closed = true;
      leave(DISPOSED);
      await left;
    },
  };
}
