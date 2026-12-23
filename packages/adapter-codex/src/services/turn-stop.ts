import type { AgentTurnStop, AgentTurnStopReceipt, AgentTurnStopService } from '@vibefield/puppeteer-core';
import { AppServerError, AppServerRequestTimeoutError } from '../transport/app-server-client.js';

/** The first 0.x release whose `turn/interrupt` refuses a turn that is not the running one. */
export const CODEX_TURN_STOP_SINCE = 126;

/**
 * Codex answered within 80 ms where it was measured, and in 246 ms once on a loaded machine. A person's own hooks for an
 * interrupted turn run before it answers.
 */
const ANSWER_WITHIN_MS = 5_000;
const DISPOSED = 'the agent binding is disposed';
const UNANSWERED = 'Codex has not answered the stop yet';

export interface CodexTurnStopServiceOptions {
  /** A request on a connection to the session's app-server. */
  request(method: string, params: Record<string, unknown>): Promise<unknown>;
  /** The observed thread, once one is. */
  threadId(): string | undefined;
  isDisposed(): boolean;
  /** How long a press waits for Codex's answer. Default: 5 seconds. */
  answerWithinMs?: number | undefined;
}

/**
 * Codex's turn stop: `turn/interrupt {threadId, turnId}` on the session's own app-server, the request its TUI sends
 * for Esc. Nothing is typed, so what the person has written in the composer stays as it was.
 *
 * Codex compares the turn it is given with the one that runs and refuses any other (-32600 `expected active turn id …
 * but found …`, `no active turn to interrupt`). So a stop that crosses the turn's end, or the next turn's start, stops
 * nothing. It has done so since {@link CODEX_TURN_STOP_SINCE}; before that it stopped whatever ran, so a session on an
 * older Codex names no stop. Two rules keep that true from this side:
 *
 * - The turn asked for is the one this connection heard start, or the one the thread was already running when the
 *   connection joined it (`learn`). With none known nothing is sent: an empty id stops whatever is starting.
 * - A turn is asked to stop once. Codex answers when the turn has ended, and a second request before then can become a
 *   second interrupt inside it, which carries no turn and could reach the next one. A further press shares the first
 *   one's answer. Only a refusal, which stopped nothing, lets the turn be asked again.
 *
 * The stop ends the turn and not everything it started (0.179.0, findings C11): a command and a sub-agent go on to
 * their own end, a goal stays active. An approval closes unanswered and what it asked for never runs.
 */
export class CodexTurnStopService implements AgentTurnStopService {
  readonly stop: AgentTurnStop = { kind: 'native' };
  /** The running turn. A `/review` starts under its reviewer's turn and ends under its own, the start's `rootTurnId`. */
  private running: { readonly id: string; readonly root?: unknown } | undefined;
  /** A live turn boundary was heard on this thread, so its history says nothing newer. */
  private heard = false;
  private asked: { readonly turnId: string; readonly answer: Promise<AgentTurnStopReceipt> } | undefined;

  constructor(private readonly options: CodexTurnStopServiceOptions) {}

  /** Read one live notification for the observed thread's turn boundaries. */
  observe(method: string, params: Record<string, unknown>): void {
    const started = method === 'turn/started';
    if (!started && method !== 'turn/completed') return;
    const threadId = this.options.threadId();
    if (threadId === undefined || params.threadId !== threadId) return;
    const turn = params.turn as { id?: unknown; rootTurnId?: unknown } | null | undefined;
    if (typeof turn?.id !== 'string' || turn.id === '') return;
    this.heard = true;
    if (started) this.running = { id: turn.id, root: turn.rootTurnId };
    else if (turn.id === this.running?.id || turn.id === this.running?.root) this.running = undefined;
  }

  /** The turn the thread was already running when this connection joined it, whose start it never heard. */
  learn(turnId: string): void {
    if (!this.heard) this.running = { id: turnId };
  }

  /** Another thread is observed from here on. */
  reset(): void {
    this.running = undefined;
    this.heard = false;
  }

  async submit(): Promise<AgentTurnStopReceipt> {
    if (this.options.isDisposed()) return refused(DISPOSED);
    const threadId = this.options.threadId();
    const turnId = this.running?.id;
    if (threadId === undefined || turnId === undefined) return refused('no turn is running');
    const answer = this.asked?.turnId === turnId ? this.asked.answer : this.ask(threadId, turnId);
    return withinBound(answer, this.options.answerWithinMs ?? ANSWER_WITHIN_MS);
  }

  private ask(threadId: string, turnId: string): Promise<AgentTurnStopReceipt> {
    const answer: Promise<AgentTurnStopReceipt> = this.options.request('turn/interrupt', { threadId, turnId }).then(
      (): AgentTurnStopReceipt => ({ accepted: true }),
      (cause: unknown) => {
        if (cause instanceof AppServerError && this.asked?.answer === answer) this.asked = undefined;
        return refused(this.options.isDisposed() ? DISPOSED : reasonOf(cause));
      },
    );
    this.asked = { turnId, answer };
    return answer;
  }
}

function refused(reason: string): AgentTurnStopReceipt {
  return { accepted: false, reason };
}

function reasonOf(cause: unknown): string {
  if (cause instanceof AppServerRequestTimeoutError) return UNANSWERED;
  if (!(cause instanceof AppServerError)) return 'the connection to Codex closed before it answered';
  const { message } = cause.body;
  if (message.startsWith('no active turn to interrupt')) return 'the turn had already ended';
  if (message.startsWith('expected active turn id ')) return 'that turn had already ended, and another one is running';
  return `Codex refused the stop: ${message.slice(0, 200)}`;
}

/** The answer, or a refusal once Codex has taken `ms` over it. */
async function withinBound(answer: Promise<AgentTurnStopReceipt>, ms: number): Promise<AgentTurnStopReceipt> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<AgentTurnStopReceipt>((resolve) => {
    timer = setTimeout(() => resolve(refused(UNANSWERED)), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([answer, bound]);
  } finally {
    clearTimeout(timer);
  }
}
