/**
 * The mod a managed launch loads into Claude Code (`--plugin-dir`), so that nothing a host does to the running session
 * touches what a person has half written in its prompt. A change of model, effort or Ultracode never goes through the
 * prompt; a message still does, by the terminal, and finds the prompt empty: the mod sets the draft aside for it and
 * puts it back once the words have left. Claude Code runs this text in its own hooks worker, and a mod reaches the
 * session only through the `$` it is handed.
 *
 * It asks and is never called. It holds one request open at the session's loopback bridge (`services/session-mod.ts`
 * answers it), does the one thing an answer names, and says how it went with its next request. So it opens no port,
 * reads no file, and there is nothing of it for another program to call.
 *
 * It takes whoever answers at that port for the host, as Claude's hooks do there: the bearer says who asks, never who
 * answers. So an answer can ask for a model, for an effort, for Ultracode on or off, for the draft to be set aside for
 * a moment, or for what the context window holds, in numbers and names, and for nothing else
 * (docs/guides/spawn-through-hosts.md, §8). It never carries words for Claude, and no words of a draft or of the
 * conversation leave Claude Code this way.
 *
 * Self-contained by design: no import, no Node, no DOM. It is transpiled into the text a launch stages
 * (`generated/session-mod-source.ts`) and imported by tests. A mod staged by one build is answered by a later one once
 * its host has updated in place, so the bridge's path carries a version: a shipped version keeps its shapes, and a
 * change is a new version.
 */

/** One thing the host asks for: exactly one of the five. */
export interface SessionModAsk {
  /** A row of Claude Code's own model setting (`sonnet`, `opus[1m]`, `default`). */
  model?: string | undefined;
  /** The argument of `/effort`. */
  effort?: string | undefined;
  /** Claude Code's Ultracode, turned on or off for the session alone. */
  ultracode?: 'on' | 'off' | undefined;
  /**
   * What the person has half written, around a message the host types and enters at the terminal: `aside` before it,
   * and after it what became of the words, `sent` (they went in) or `back` (they did not).
   */
  draft?: 'aside' | 'sent' | 'back' | undefined;
  /** What the context window holds. */
  context?: true | undefined;
}

/**
 * What the context window holds, by Claude Code's own names for it: the figures of its `/context` that the host folds
 * (`services/context.ts`), and nothing else of that answer, most of which is the grid that screen draws.
 */
export interface SessionModContext {
  /** What the model counted at its last answer. Absent before its first, and after a `/clear` or a compaction. */
  tokens?: number | undefined;
  /** The window the percent of the status line is a share of too: up to where Claude Code compacts, or all there is. */
  rawMaxTokens: number;
  autoCompactThreshold?: number | undefined;
  /** The rows, each by its id. */
  categories: Array<{ id?: string | undefined; tokens: number }>;
  /** The messages by kind, where Claude Code divides them. */
  messageBreakdown?:
    | {
        toolCallTokens: number;
        toolResultTokens: number;
        assistantMessageTokens: number;
        userMessageTokens: number;
        attachmentsByType: Array<{ name: string; tokens: number }>;
      }
    | undefined;
  memoryFiles: Array<{ path: string; type: string; tokens: number }>;
  skills: Array<{ name: string; source: string; pluginName?: string | undefined; tokens: number }>;
  /** Absent where Claude Code does not let a mod read them. */
  servers?: Array<{ name: string; state: string }> | undefined;
  /**
   * Each by its whole name (`mcp__linear__create_issue`), with no tokens where only that stands in the window until
   * the tool is asked for. Last, as the one list that can be very long: the bridge keeps the beginning of a body that
   * is too large.
   */
  mcpTools: Array<{ name: string; tokens?: number | undefined }>;
}

/** How an ask went, carried by the request after the one that brought it. */
export interface SessionModOutcome {
  /** The nonce of the request the ask answered. */
  nonce: string;
  took: boolean;
  /** Why it did not take, in Claude Code's words or this mod's, or `working` / `blocked` for a session not idle. */
  reason?: string | undefined;
  /** A draft was set aside, and waits to hear what became of the host's words. */
  aside?: true | undefined;
  /** What the window holds, when that was asked. */
  context?: SessionModContext | undefined;
}

/** One request of the mod's. `session_id` is what the bridge knows a session by, as on its other routes. */
export interface SessionModPoll {
  session_id: string;
  /** Absent from a request that only tells of Ultracode. It is answered at once, and stands for no other. */
  nonce?: string | undefined;
  /**
   * The window Claude Code measures by, `rawMaxTokens`. It settles on one, often smaller than its model's, with its first
   * answer in a process. Until then it gives the model's, also of a conversation it resumed, and none is said here.
   */
  window?: number | undefined;
  /** Whether Ultracode is on; null where that is not known. Absent where nothing is said of it. */
  ultracode?: boolean | null | undefined;
  outcome?: SessionModOutcome | undefined;
}

/** The bridge's answer: what it asks for, or `{}` when there is nothing. */
export interface SessionModAnswer {
  ask?: SessionModAsk | undefined;
}

/** Where to ask. Set by the launch, in the staged text alone (`launch/session-mod-staging.ts`). */
declare const SESSION_MOD_ENDPOINT: string;

/** The prompt: its text, and the caret as an offset into it. */
interface PromptBox {
  text: string;
  cursor: number;
}

interface PromptFilled extends PromptBox {
  isFilled: boolean;
  /** Claude Code's own cause (`dialog`, `no_composer`); absent when another mod refused. */
  refusal?: string | undefined;
}

/** What Claude Code hands a mod, narrowed to what this one uses. */
export interface ClaudeMod {
  env: { get(name: string): Promise<string | undefined> };
  http: {
    fetch(
      url: string,
      init: {
        method: 'POST';
        headers: Record<string, string>;
        body: string;
        timeoutMs: number;
        redirect: 'manual';
      },
    ): Promise<{ status: number; text: string }>;
  };
  clock: { after(ms: number, run: () => unknown): unknown };
  session: {
    id(): Promise<string>;
    info(): Promise<{ state?: { status?: string | undefined } | null | undefined }>;
    /** Estimated where Claude Code runs, with no request. The breakdown is absent where no session is bound yet. */
    usage(query: { breakdown: 'summary' }): Promise<{
      /** Absent before the first answer of the process. */
      promptCache?: object | undefined;
      context: {
        tokens?: number | undefined;
        breakdown?:
          | (Omit<SessionModContext, 'tokens' | 'skills' | 'servers' | 'mcpTools'> & {
              skills?: { skillFrontmatter: SessionModContext['skills'] } | undefined;
              mcpTools: Array<{ name: string; tokens: number; isLoaded: boolean }>;
            })
          | undefined;
      };
    }>;
  };
  state: {
    get(ref: { plugin: 'engine'; key: 'servers' }): Promise<{ value?: SessionModContext['servers'] }>;
  };
  settings: { read(query: { key: 'ultracode' }): Promise<unknown> };
  config: {
    /** The rows of its `/config`. */
    list(): Promise<ReadonlyArray<{ key: string; value: unknown }>>;
    set(change: { key: string; value: string }): Promise<{ deny?: string | undefined }>;
  };
  command: { run(command: { command: string; args: string }): Promise<unknown> };
  prompt: {
    read(): Promise<PromptBox>;
    /** Without a mode the text replaces what stands there; `cursor` is where the caret goes, in the whole of it. */
    fill(change: { text: string; mode?: 'append' | 'insert'; cursor?: number }): Promise<PromptFilled>;
  };
}

type Hook<Event> = ($: ClaudeMod, event: Event, next: (event: Event) => Promise<unknown>) => Promise<unknown>;

interface ClaudeModOn {
  (event: 'session.start', hook: Hook<unknown>): unknown;
  (event: 'prompt.change', match: { origin: { kind: 'clear' } }, hook: Hook<unknown>): unknown;
  (
    event: 'ui.render',
    match: { component: 'PromptHint' },
    hook: Hook<{ props: { isShellMode?: boolean | undefined } }>,
  ): unknown;
  (
    event: 'session.append',
    match: { door: 'command' },
    hook: Hook<{ message?: { content?: ReadonlyArray<{ text?: string | undefined }> | undefined } | undefined }>,
  ): unknown;
  (
    event: 'session.append',
    match: { door: 'attachment'; message: { name: string[] } },
    hook: Hook<{ agentId?: string | undefined; message: { name?: string | undefined } }>,
  ): unknown;
  (event: 'command.run', match: { command: 'effort' }, hook: Hook<{ args: string }>): unknown;
}

type Result = Omit<SessionModOutcome, 'nonce'>;

/** Longer than the bridge holds a request, so the bridge is always the one that ends it. */
const REQUEST_TIMEOUT_MS = 120_000;
/** The first wait after a request that failed, or that was answered with nothing before the bridge had held it. */
const RETRY_MS = 1_000;
/** The longest wait: how soon a host that restarted under a running session is found again. */
const RETRY_LIMIT_MS = 5_000;
const MAX_REASON_CHARS = 500;

/** How long the host has to say what became of its words. It takes a few milliseconds. */
const WORDS_TIMEOUT_MS = 5_000;
/** How long the draft waits to see the words leave the prompt, when nothing says that they are not coming. */
const LEAVE_MS = 2_000;
/** How often a draft that cannot go back yet tries again. */
const LOOK_MS = 250;
/**
 * How long a message waits once the prompt was emptied: what the person has stashed (ctrl+s) may be on its way back
 * there. It took up to 20 ms after a quick command, and up to 250 ms in a turn (2.1.346, 2.1.354 and 2.1.355).
 */
const STASH_BACK_MS = 500;
/** The longest text Claude Code lets a mod write as it is; of a longer one it shows a label. */
const MAX_DRAFT_CHARS = 10_000;
/**
 * The label that stands in the prompt for something pasted or attached: `[Pasted text #1 +12 lines]`, `[Image #2]`.
 * What it stands for is lost once the prompt is emptied or another message is sent, so no draft with one is moved.
 * Wider than the labels there are today: a new kind must not be lost for want of its name here.
 */
const LABEL = /\[[^[\]\n]* #\d+[^[\]\n]*\]/;
const PASTED = 'the prompt holds a paste or a picture, which would be lost';

/** How long what `/effort` prints is waited for. It comes 6 to 26 ms after the command has ended. */
const PRINT_MS = 1_000;

/**
 * Whether Claude Code would send a request for this machine's own address to a proxy: `$.http.fetch` follows the
 * proxy variables, and the request carries the session's bearer. (A name in `$.env.get` must be spelled out.)
 */
async function leavesTheMachine($: ClaudeMod): Promise<boolean> {
  const proxy =
    (await $.env.get('https_proxy')) ||
    (await $.env.get('HTTPS_PROXY')) ||
    (await $.env.get('http_proxy')) ||
    (await $.env.get('HTTP_PROXY')) ||
    (await $.env.get('all_proxy')) ||
    (await $.env.get('ALL_PROXY'));
  if (!proxy) return false;
  const direct = (await $.env.get('no_proxy')) || (await $.env.get('NO_PROXY')) || '';
  return !direct.split(/[\s,]+/).some((host) => host === '*' || host === '127.0.0.1');
}

function refused(reason: string): Result {
  return { took: false, reason };
}

function notFilled({ refusal }: PromptFilled): Result {
  return refused(refusal === 'dialog' ? 'a dialog is open' : 'the prompt takes no text now');
}

/**
 * A message's words go through the prompt by the terminal, and a draft that stands there would go out with them. So it
 * is kept here meanwhile, and goes back when both are over: the host has said that its words went in, so none can still
 * arrive behind it, and they have left the prompt. That is when they are sent, not when Claude takes them up: in a turn
 * Claude Code queues them.
 *
 * What is asked of Claude Code in one go it does in one go. So no key is lost between the read of a draft and the
 * prompt it leaves empty, nor on the draft's way back (measured at 10 and at 50 keys a second, 2.1.346 and 2.1.354).
 * But a key in the few milliseconds around the words goes out with them: in front, until the terminal has looked at its
 * keys, which refuses the words from then on; behind, until Claude Code has taken the paste in, as it always could. And
 * `!`, `?` or an arrow does there what it does in any empty prompt.
 *
 * A draft the person stashed (ctrl+s) Claude Code brings back itself: as a message leaves or a moment later, and at the
 * end of a command. The next message waits for that moment. The draft kept here waits until the stashed one has left
 * the prompt too. But after a quick command that one is mostly there first, and this one goes around it, as around
 * anything typed since: the two then stand there as one, with nothing sent and nothing lost.
 */
interface HeldDraft {
  /** What stood before the caret, and what stood after it. */
  head: string;
  tail: string;
  /** The host has said what became of its words, or is gone. */
  heard: boolean;
  /** The prompt was sent or cleared since. */
  left: boolean;
}

/** What one load of the mod knows of its session's prompt. */
interface Prompt {
  held: HeldDraft | undefined;
  /** When it was last sent or cleared, or the host was told that its words can go in. */
  emptiedAt: number;
  /** What is entered there runs as a command. */
  shellMode: boolean;
}

/** Put the draft back around what was typed since: what stood before the caret goes before it, the rest goes last. */
async function putBack($: ClaudeMod, prompt: Prompt, draft: HeldDraft): Promise<void> {
  if (prompt.held !== draft) return;
  prompt.held = undefined;
  try {
    const [since, tail, head] = await Promise.all([
      $.prompt.read(),
      $.prompt.fill({ text: draft.tail, mode: 'append', cursor: 0 }),
      $.prompt.fill({ text: draft.head, mode: 'insert', cursor: draft.head.length }),
    ]);
    // A key may have come between the read and the fill after it.
    const keys = Math.max(0, tail.text.length - draft.tail.length - since.text.length);
    if (tail.isFilled) draft.tail = '';
    if (head.isFilled) draft.head = '';
    if (tail.isFilled && head.isFilled) {
      // Counted from what the prompt now holds: a fill drops the characters nobody sees.
      const caret = head.text.length - tail.text.length + since.cursor + keys;
      if (head.cursor !== caret) await $.prompt.fill({ text: '', mode: 'insert', cursor: caret });
      return;
    }
  } catch {
    // Not answered: tried again, as when it is refused.
  }
  // A dialog or a panel has the keys (`/cost` opens one). What is not in yet goes in once it is closed.
  prompt.held = draft;
  $.clock.after(LOOK_MS, () => putBack($, prompt, draft));
}

/**
 * Put the draft back once nothing stands in the prompt: words still there were not sent, and it must not join them.
 * Found empty twice, because a Claude Code that stood still may say so before it has read words that are on their way.
 */
async function putBackWhenEmpty($: ClaudeMod, prompt: Prompt, draft: HeldDraft, wasEmpty = false): Promise<void> {
  if (prompt.held !== draft) return;
  const now = await $.prompt.read().catch(() => undefined);
  // In shell mode a lone `!` reads as nothing.
  const isEmpty = now?.text === '' && !prompt.shellMode;
  if (isEmpty && wasEmpty) return putBack($, prompt, draft);
  $.clock.after(LOOK_MS, () => putBackWhenEmpty($, prompt, draft, isEmpty));
}

/** Make way for the host's words. A draft that could not be put back as it was is left alone, and the host told why. */
async function setAside($: ClaudeMod, prompt: Prompt): Promise<Result> {
  const wait = prompt.emptiedAt + STASH_BACK_MS - performance.now();
  if (wait > 0) await new Promise((resolve) => $.clock.after(wait, () => resolve(undefined)));
  // A read does not say so.
  if (prompt.shellMode) return refused('the prompt is in shell mode');
  // One that goes back as the prompt is looked at may not be seen there yet.
  const { held } = prompt;
  // An insert of nothing changes nothing, and unlike a read it is refused where the words could not go either.
  const look = await $.prompt.fill({ text: '', mode: 'insert' });
  if (!look.isFilled) return notFilled(look);
  // What leaves the prompt next is the last message still, and would be taken for this one.
  if (held !== undefined) return refused('the draft set aside before is not back yet');
  if (look.text === '') {
    // The words leave it at once, and the mod is told of that a moment later.
    prompt.emptiedAt = performance.now();
    return { took: true };
  }
  if (LABEL.test(look.text)) return refused(PASTED);
  if (look.text.length > MAX_DRAFT_CHARS) return refused('the prompt holds a draft too long to be put back');
  const [{ text, cursor }, emptied] = await Promise.all([$.prompt.read(), $.prompt.fill({ text: '' })]);
  if (!emptied.isFilled) return notFilled(emptied);
  const draft: HeldDraft = { head: text.slice(0, cursor), tail: text.slice(cursor), heard: false, left: false };
  prompt.held = draft;
  if (!LABEL.test(text)) return { took: true, aside: true };
  // Pasted since the look. What a paste's label stands for is lost with the next message, so not yet (a picture's is).
  await putBack($, prompt, draft);
  return refused(PASTED);
}

/** What became of the words: the host's word for it, or none when it is gone or says something else. */
async function hearOfWords($: ClaudeMod, prompt: Prompt, word?: 'sent' | 'back'): Promise<void> {
  const draft = prompt.held;
  if (draft === undefined || draft.heard) return;
  draft.heard = true;
  if (word === 'back' || draft.left) return putBack($, prompt, draft);
  $.clock.after(LEAVE_MS, () => (word === 'sent' ? putBackWhenEmpty($, prompt, draft) : putBack($, prompt, draft)));
}

/** The prompt was sent or cleared. */
async function promptEmptied($: ClaudeMod, prompt: Prompt): Promise<void> {
  prompt.emptiedAt = performance.now();
  if (prompt.held === undefined) return;
  prompt.held.left = true;
  if (prompt.held.heard) await putBack($, prompt, prompt.held);
}

/**
 * Claude Code's Ultracode: dynamic workflows on every task. It is no level but a mode beside it, which Claude Code
 * keeps for the session alone, through a `/clear`, a compaction and every change of level or model.
 *
 * It has no word that a mod could read. So the mod goes by what Claude Code puts into the conversation (2.1.346 to
 * 2.1.355): the text that `/effort` prints, and the note for the model that goes with the next message after a change.
 * Run in the middle of a turn, `/effort` prints nothing there: what a person did with it then is not known until one of
 * the two comes.
 */
interface Ultracode {
  /** Undefined where it is not known. */
  isOn: boolean | undefined;
  /** How many texts commands have printed. */
  prints: number;
  /** Takes the next that speaks of Ultracode. */
  onPrint?: ((text: string) => void) | undefined;
  /** Tells the host at once. */
  tell?: (() => void) | undefined;
}

function turned(ultracode: Ultracode, isOn: boolean | undefined): void {
  if (ultracode.isOn === isOn) return;
  ultracode.isOn = isOn;
  ultracode.tell?.();
}

/** `on` or `off`, where a printed text says that it now is: alone, or after the level that was picked with it. */
function wordOfUltracode(text: string): string | undefined {
  const [, alone, beside] = /^Ultracode (on|off)\b|· Ultracode (on|off)$/.exec(text) ?? [];
  return alone ?? beside;
}

/** A command has put a row into the conversation. What it printed is one of its three. */
function commandWrote(ultracode: Ultracode, row = ''): void {
  const [, text] = /^<local-command-stdout>([\s\S]*)<\/local-command-stdout>$/.exec(row) ?? [];
  if (text === undefined) return;
  ultracode.prints += 1;
  const word = wordOfUltracode(text);
  if (word !== undefined) turned(ultracode, word === 'on');
  if (/ultracode/i.test(text)) ultracode.onPrint?.(text);
}

/** The command answers the same whether or not it did it, and a moment later prints which. */
async function turnUltracode($: ClaudeMod, ultracode: Ultracode, word: 'on' | 'off'): Promise<Result> {
  const printed = await new Promise<string | undefined>((resolve, reject) => {
    ultracode.onPrint = resolve;
    const run = $.command.run({ command: 'effort', args: `ultracode ${word}` });
    run.then(() => $.clock.after(PRINT_MS, () => resolve(undefined)), reject);
  });
  if (printed === undefined) return refused('Claude Code does not say whether it did');
  // A refusal is one sentence, and then all that `/effort` takes.
  return wordOfUltracode(printed) === word ? { took: true } : refused(printed.split('. ')[0]!);
}

/**
 * Whether the session began with it, which only its settings say. They say nothing of what was done since, so a mod
 * that Claude Code loads again once Claude has answered does not know.
 */
async function beganWithUltracode($: ClaudeMod): Promise<boolean | undefined> {
  if ((await measuredWindow($)) !== undefined) return undefined;
  return (await $.settings.read({ key: 'ultracode' })) === true;
}

/** What the host is told: a mode that is on does nothing while dynamic workflows are off (`/config`). */
async function saidOfUltracode($: ClaudeMod, ultracode: Ultracode): Promise<boolean | null> {
  const rows = await $.config.list().catch(() => undefined);
  if (ultracode.isOn === undefined || rows === undefined) return null;
  return ultracode.isOn && rows.some(({ key, value }) => key === 'workflows' && value === true);
}

/** The window Claude Code measures by now. The status line gives the percent of it, and beside it the model's own. */
async function measuredWindow($: ClaudeMod): Promise<number | undefined> {
  const usage = await $.session.usage({ breakdown: 'summary' }).catch(() => undefined);
  return usage?.promptCache && usage.context.breakdown?.rawMaxTokens;
}

/** What the window holds, by Claude Code's own figures: each list cut to the fields the host reads. */
async function readWindow($: ClaudeMod): Promise<Result> {
  const [{ context }, servers] = await Promise.all([
    $.session.usage({ breakdown: 'summary' }),
    $.state.get({ plugin: 'engine', key: 'servers' }).catch(() => undefined),
  ]);
  const window = context.breakdown;
  if (window === undefined) return refused('Claude Code gives no figures for the session');
  const messages = window.messageBreakdown;
  return {
    took: true,
    context: {
      tokens: context.tokens,
      rawMaxTokens: window.rawMaxTokens,
      autoCompactThreshold: window.autoCompactThreshold,
      categories: window.categories.map(({ id, tokens }) => ({ id, tokens })),
      messageBreakdown: messages && {
        toolCallTokens: messages.toolCallTokens,
        toolResultTokens: messages.toolResultTokens,
        assistantMessageTokens: messages.assistantMessageTokens,
        userMessageTokens: messages.userMessageTokens,
        attachmentsByType: messages.attachmentsByType.map(({ name, tokens }) => ({ name, tokens })),
      },
      memoryFiles: window.memoryFiles.map(({ path, type, tokens }) => ({ path, type, tokens })),
      skills: (window.skills?.skillFrontmatter ?? []).map(({ name, source, pluginName, tokens }) => ({
        name,
        source,
        pluginName,
        tokens,
      })),
      servers: servers?.value?.map(({ name, state }) => ({ name, state })),
      mcpTools: window.mcpTools.map(({ name, tokens, isLoaded }) => ({ name, tokens: isLoaded ? tokens : undefined })),
    },
  };
}

/** Why the session is not to be given a command now, in the words the host knows. */
async function notIdle($: ClaudeMod): Promise<Result | undefined> {
  const status = (await $.session.info()).state?.status;
  if (status === 'idle') return undefined;
  if (status === 'busy') return refused('working');
  if (status === 'waiting') return refused('blocked');
  return refused('Claude Code does not say whether it is idle');
}

/**
 * The one thing an ask names. The model is a setting, written whatever the session is doing: a turn's next request
 * already carries it. The effort and Ultracode have no setting a mod can write, only their command, which Claude Code
 * queues until the session is idle: asked of a session that does not say it is, it could land at a moment nobody chose.
 * So both are refused there.
 */
async function act($: ClaudeMod, prompt: Prompt, ultracode: Ultracode, ask: SessionModAsk): Promise<Result> {
  if (typeof ask.model === 'string') {
    const { deny } = await $.config.set({ key: 'model', value: ask.model });
    return deny === undefined ? { took: true } : refused(deny);
  }
  if (ask.draft === 'aside') return setAside($, prompt);
  if (ask.draft === 'sent' || ask.draft === 'back') {
    await hearOfWords($, prompt, ask.draft);
    return { took: true };
  }
  if (ask.context === true) return readWindow($);
  if (ask.ultracode === 'on' || ask.ultracode === 'off')
    return (await notIdle($)) ?? turnUltracode($, ultracode, ask.ultracode);
  if (typeof ask.effort !== 'string') return refused('the ask names no change');
  const reason = await notIdle($);
  if (reason !== undefined) return reason;
  await $.command.run({ command: 'effort', args: ask.effort });
  return { took: true };
}

async function listen($: ClaudeMod, endpoint: string, prompt: Prompt, ultracode: Ultracode): Promise<void> {
  const token = await $.env.get('PUPPETEER_HOOK_TOKEN');
  if (!token || (await leavesTheMachine($))) return;

  let retry = RETRY_MS;
  let outcome: SessionModOutcome | undefined;

  const post = (poll: SessionModPoll, timeoutMs = REQUEST_TIMEOUT_MS) =>
    $.http.fetch(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(poll),
      timeoutMs,
      redirect: 'manual',
    });

  /** One request, and what its answer asked; resolves to how long to wait before the next. */
  const exchange = async (): Promise<number> => {
    const nonce = crypto.randomUUID();
    const poll: SessionModPoll = {
      session_id: await $.session.id(),
      nonce,
      // A draft set aside waits for nothing else: a key that comes meanwhile is one more in the way of the words.
      ...(outcome?.aside ? {} : { window: await measuredWindow($), ultracode: await saidOfUltracode($, ultracode) }),
      ...(outcome ? { outcome } : {}),
    };
    const asked = performance.now();
    const response = await post(poll, prompt.held?.heard === false ? WORDS_TIMEOUT_MS : undefined);
    if (response.status !== 200) throw new Error(`the bridge answered ${response.status}`);
    const answer = JSON.parse(response.text) as SessionModAnswer;
    outcome = undefined;
    retry = RETRY_MS;
    if (answer.ask === undefined) {
      await hearOfWords($, prompt);
      return performance.now() - asked < RETRY_MS ? RETRY_MS : 0;
    }
    const result = await act($, prompt, ultracode, answer.ask).catch((cause: unknown) =>
      refused(String(cause).slice(0, MAX_REASON_CHARS)),
    );
    outcome = { nonce, ...result };
    return 0;
  };

  /** Each request is a timer's own run, so none spends the time Claude Code gives one hook. */
  const next = (wait: number): void => {
    $.clock.after(wait, async () => {
      let after: number;
      try {
        after = await exchange();
      } catch {
        // No host, another program on its port, or a session this bridge does not hold: ask again, less often.
        await hearOfWords($, prompt);
        after = retry;
        retry = Math.min(retry * 2, RETRY_LIMIT_MS);
      }
      next(after);
    });
  };

  ultracode.tell = () => {
    $.clock.after(0, async () => {
      const poll = { session_id: await $.session.id(), ultracode: await saidOfUltracode($, ultracode) };
      // Where no host hears it, the next request says it.
      await post(poll).catch(() => undefined);
    });
  };
  const began = await beganWithUltracode($).catch(() => undefined);
  // Unless something has said it since.
  ultracode.isOn ??= began;
  next(0);
}

/**
 * What Claude Code calls when it loads the mod. It reads this module's text before it runs it, and takes `register`
 * only as a constant function whose hooks are spelled out: so it is one, and the run's own endpoint reaches it as a
 * constant the launch writes above this text, never as an argument.
 */
export const register = (on: ClaudeModOn): void => {
  const prompt: Prompt = { held: undefined, emptiedAt: -Infinity, shellMode: false };
  const ultracode: Ultracode = { isOn: undefined, prints: 0 };
  on('session.start', async ($, event, next) => {
    const started = await next(event);
    // The session's first prompt waits for this hook, so the listening starts on a timer of its own.
    $.clock.after(0, () => listen($, SESSION_MOD_ENDPOINT, prompt, ultracode).catch(() => undefined));
    return started;
  });
  on('prompt.change', { origin: { kind: 'clear' } }, async ($, event, next) => {
    const changed = await next(event);
    await promptEmptied($, prompt);
    return changed;
  });
  // The hint below the prompt is the one place Claude Code says that it is in shell mode.
  on('ui.render', { component: 'PromptHint' }, ($, event, next) => {
    prompt.shellMode = event.props.isShellMode === true;
    return next(event);
  });
  on('session.append', { door: 'command' }, async ($, event, next) => {
    const appended = await next(event);
    commandWrote(ultracode, event.message?.content?.[0]?.text);
    return appended;
  });
  on(
    'session.append',
    { door: 'attachment', message: { name: ['ultra_effort_enter', 'ultra_effort_exit'] } },
    async ($, event, next) => {
      const appended = await next(event);
      // A subagent is given notes of its own.
      if (event.agentId === undefined) turned(ultracode, event.message.name === 'ultra_effort_enter');
      return appended;
    },
  );
  // The person's own `/effort`, by itself (a slider) or for Ultracode. A run of this mod's is not heard here.
  on('command.run', { command: 'effort' }, async ($, event, next) => {
    const { prints } = ultracode;
    const ran = await next(event);
    if (/^(ultracode\b|$)/i.test(event.args.trim()))
      $.clock.after(PRINT_MS, () => {
        if (ultracode.prints === prints) turned(ultracode, undefined);
      });
    return ran;
  });
};
