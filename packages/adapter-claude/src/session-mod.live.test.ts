/**
 * Opt-in proof that nothing a host does to a running Claude Code session touches what a person has half written in its
 * prompt.
 *
 * Its model and effort are changed beside the prompt, never through it: the message stands there the whole time, no
 * request is made by the change, and the message is then sent as it was typed, to the model and at the effort that were
 * asked for. Idle, in the middle of a turn, and after the host has gone and come back.
 *
 * A message of the host's goes to Claude alone, as the person's own typed prompt, and what stood in the prompt is there
 * again, caret and all: it is then sent, and must be what was typed. In the same moments, for a command, after a Stop,
 * and when the host goes in the middle of it. What could not be put back is not moved, and the message is refused.
 *
 * Ultracode is turned on and off beside the prompt in the same moments, and what the session says of it is what the
 * model is told: as the launch began with it, and whoever turned it since.
 *
 * What its window holds is read beside the prompt too: idle, in a turn, after a `/clear` and after a compaction. No
 * request is made by it, nothing is written to the transcript, and it is of the window the status line's percent is of.
 * Both stand as they were after a Stop and a Resume.
 *
 * Where an organization has barred `--plugin-dir`, the launch goes ahead and offers no switch. Model traffic and user
 * state stay isolated, as in `native-tui.live.test.ts`, so the lane needs no credentials.
 *
 *   CLAUDE_NATIVE_TUI_LIVE=1 PUPPETEER_CLAUDE_BIN=/absolute/path/to/claude pnpm test
 */

import { execFileSync } from 'node:child_process';
import { globSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AgentAttachRecord,
  AgentModelSwitchRequest,
  BoundIngress,
  TerminalAutomationOperation,
  TerminalAutomationResult,
} from '@vibefield/puppeteer-core';
import { projectAgentEvents } from '@vibefield/puppeteer-testing';
import { removeLiveRoot } from '@vibefield/puppeteer-testing/live-cleanup';
import { describe, expect, it, type TestContext } from 'vitest';
import { detectClaude } from './detection.js';
import {
  attachClaudeTuiSession,
  createClaudeSession,
  type ClaudeSession,
  type CreateClaudeSessionOptions,
} from './driver.js';
import { supportsClaudeSessionMod } from './launch/session-mod-staging.js';
import {
  CLAUDE_LIVE_MODEL,
  CLAUDE_LIVE_RESPONSE_MARKER,
  claudeLiveInputTokens,
  isolatedClaudeLiveEnvironment,
  startClaudeLoopbackProvider,
} from './test-support/live-model.js';
import { isolatedClaudeExec, requireClaudeLiveExecutable } from './test-support/live-executable.js';
import { ClaudeLivePtyHost, delay, waitFor } from './test-support/live-pty-host.js';

const live = process.env.CLAUDE_NATIVE_TUI_LIVE === '1';

interface MessagesRequest {
  model: string;
  tools?: unknown[];
  output_config?: { effort?: string };
  messages: Array<{ role: string; content: string | Array<{ type: string; text?: string }> }>;
}

/** One isolated Claude Code, launched through the adapter, and the person at its terminal. */
async function startLane(
  context: TestContext,
  executable: string,
  start: Pick<CreateClaudeSessionOptions, 'model' | 'ultracode'> = { model: CLAUDE_LIVE_MODEL },
) {
  const root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'puppeteer-claude-switch-')));
  const configDir = join(root, 'claude-config');
  const cwd = join(root, 'workspace');
  mkdirSync(cwd, { recursive: true });
  const provider = await startClaudeLoopbackProvider();
  const environment = isolatedClaudeLiveEnvironment(root, configDir, cwd, provider.baseUrl);
  // macOS looks a new program over at its first run, for seconds on a busy machine. Claude Code runs this one as it
  // starts, and a launch waits five seconds for its check of the mod.
  if (process.platform === 'darwin') execFileSync(join(root, 'bin', 'security'));
  const host = new ClaudeLivePtyHost();
  const detection = await detectClaude({ executable, exec: isolatedClaudeExec(environment) });
  if (!supportsClaudeSessionMod(detection.version)) {
    await provider.close();
    await removeLiveRoot(root);
    context.skip(`Claude Code ${detection.version} is launched without the mod`);
  }
  let bound: BoundIngress | undefined;
  let attachRecord: AgentAttachRecord | undefined;
  let instead: (() => Promise<TerminalAutomationResult>) | undefined;
  /** The host's own typing: its paste, or once what a test has put in its place. */
  const automate = (id: string, operation: TerminalAutomationOperation): Promise<TerminalAutomationResult> => {
    const taken = instead;
    instead = undefined;
    return taken?.() ?? host.automateTerminal(id, operation);
  };
  const open = (options: Pick<CreateClaudeSessionOptions, 'model' | 'ultracode' | 'resume'>) =>
    createClaudeSession({
      ...options,
      cwd,
      executable,
      env: environment,
      serviceEnvironment: environment,
      configDir,
      providerVersion: detection.version,
      permissionMode: 'dontAsk',
      observeOtlpUsage: false,
      observeSubagentStatus: false,
      ingress: {
        onBound: (value) => void (bound = value),
        onAttachRecord: (record) => void (attachRecord = record),
      },
      ports: {
        spawn: (prepared) => host.spawnTerminal(prepared),
        automate,
      },
    });
  const session = await open(start);
  const { sessionId } = session;
  let { runtimeSessionId } = session;
  const { envelopes, dispose: stopReading } = projectAgentEvents(session);
  // A message pasted into a Claude Code that is still starting can stay in the prompt, its Enter lost.
  await waitFor(() => envelopes.some(({ event }) => event.type === 'session:started'), 'the start');
  await delay(1_000);
  const write = (text: string) => host.automateTerminal(runtimeSessionId, { kind: 'text', text });
  return {
    session,
    provider,
    envelopes,
    launch: host.launches[0]!,
    turns: () => envelopes.filter(({ event }) => event.type === 'turn:completed').length,
    settings: () => JSON.parse(readFileSync(join(configDir, 'settings.json'), 'utf8')) as Record<string, unknown>,
    output: () => host.output(runtimeSessionId),
    /** The conversation's own requests; what else Claude asks a model (a title, say) carries no tools. */
    conversation: () =>
      provider.requests.flatMap(({ body }) => {
        const request = body as MessagesRequest;
        return (request?.tools?.length ?? 0) > 0 ? [request] : [];
      }),
    /** Type into the prompt and press nothing. One word: a screen is drawn by moves, not by spaces. */
    type: async (word: string) => {
      await write(word);
      await waitFor(() => host.output(runtimeSessionId).includes(word), `${word} in the prompt`);
      await delay(300);
    },
    press: async (keys: string) => {
      await write(keys);
      await delay(300);
    },
    /** All that Claude Code has written of its conversations. */
    transcripts: () =>
      globSync(join(configDir, 'projects', '**', '*.jsonl')).map((path) => [path, readFileSync(path, 'utf8')]),
    /** What happens in place of the host's next paste. */
    instead: (run: () => Promise<TerminalAutomationResult>) => void (instead = run),
    /** The entries of the session's transcript that say what the person said. */
    prompts: () =>
      globSync(join(configDir, 'projects', '*', `${sessionId}.jsonl`)).flatMap((path) =>
        readFileSync(path, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { type: string; message?: { content: unknown } })
          .filter(({ type, message }) => type === 'user' && typeof message?.content === 'string'),
      ),
    attach: () =>
      attachClaudeTuiSession({
        sessionId,
        runtimeSessionId,
        cwd,
        configDir,
        providerVersion: detection.version,
        ingress: bound!,
        attachRecord,
        automate,
      }),
    /** Stop Claude Code and resume its conversation in another process, on Opus. The terminal is then that one's. */
    resume: async () => {
      const resume = session.sessionId;
      await host.disposeTerminal(runtimeSessionId);
      await session.dispose();
      const resumed = await open({ resume, model: 'opus' });
      runtimeSessionId = resumed.runtimeSessionId;
      return resumed;
    },
    end: async () => {
      stopReading();
      await session.dispose();
      await host.dispose();
      await provider.close();
      await removeLiveRoot(root);
    },
  };
}

type Lane = Awaited<ReturnType<typeof startLane>>;

/** Ask for one change, with the lane as it stands: Claude's answer, and that no request was made by it. */
async function ask(lane: Lane, session: ClaudeSession, request: AgentModelSwitchRequest) {
  await waitFor(() => session.services.modelSwitch !== undefined, 'the offer', 15_000);
  const requests = lane.provider.requests.length;
  const receipt = await session.services.modelSwitch!.submit(request);
  await delay(500);
  expect(lane.provider.requests).toHaveLength(requests);
  return receipt;
}

/** The one request something makes, which must carry these words as they are: joined to others, they are not found. */
async function requestOf(lane: Lane, words: string, run: () => Promise<unknown>) {
  const before = lane.conversation().length;
  await run();
  await waitFor(() => lane.conversation().length > before, `the request ${words} makes`);
  const request = lane.conversation()[before]!;
  const { content } = request.messages.filter(({ role }) => role === 'user').at(-1)!;
  // A line end follows them where Claude Code puts words of its own behind, as with the first after Ultracode is on.
  const said = typeof content === 'string' ? [content] : content.map(({ text }) => text?.trimEnd());
  expect(said).toContain(words);
  return { model: request.model, effort: request.output_config?.effort };
}

/** Send what stands in the prompt. */
const send = (lane: Lane, typed: string) => requestOf(lane, typed, () => lane.press('\r'));

/** Send a message as the host does. */
const message = (lane: Lane, session: ClaudeSession, text: string) =>
  requestOf(lane, text, () =>
    expect(session.services.prompt.submit({ text })).resolves.toMatchObject({ status: 'confirmed' }),
  );

const model = (modelId: string): AgentModelSwitchRequest => ({ kind: 'model', modelId });
const effort = (value: string): AgentModelSwitchRequest => ({ kind: 'control', controlId: 'effort', value });
const ultracode = (value: string): AgentModelSwitchRequest => ({ kind: 'control', controlId: 'ultracode', value });
const sent = { status: 'sent' };

/** What a session's status line has said of its window. */
const rings = (envelopes: Lane['envelopes']) =>
  envelopes.flatMap(({ event }) => (event.type === 'context-window:updated' ? [event] : []));

/** What went wrong, with what a person at the terminal would tell of it. */
function told(lane: Lane, cause: unknown): Error {
  const requests = lane.conversation().map((request) => [request.model, request.output_config?.effort]);
  return new Error(`requests=${JSON.stringify(requests)} tui=${JSON.stringify(lane.output().slice(-3_000))}`, {
    cause,
  });
}

describe.runIf(live)('Claude model switch beside the prompt of a real session (live)', () => {
  it('leaves a half-written message alone: idle, in a turn, and once the host has come back', async (context) => {
    const lane = await startLane(context, requireClaudeLiveExecutable());
    const { session, provider, envelopes, turns } = lane;
    let attached: ClaudeSession | undefined;
    try {
      expect(lane.launch.args).toContain('--plugin-dir');
      const first = `Reply with exactly ${CLAUDE_LIVE_RESPONSE_MARKER} and do not use tools.`;
      await expect(session.services.prompt.submit({ text: first })).resolves.toMatchObject({ status: 'confirmed' });
      await waitFor(() => turns() === 1, 'the first turn');
      expect(lane.conversation()[0]).toMatchObject({ model: CLAUDE_LIVE_MODEL });

      // Idle: the model, then its effort. The live model of this lane has none, and no Ultracode.
      await lane.type('half-written-while-idle');
      await expect(ask(lane, session, ultracode('on'))).resolves.toEqual({
        status: 'rejected',
        reason: `Ultracode isn't available on ${CLAUDE_LIVE_MODEL}`,
      });
      await expect(ask(lane, session, model('opus'))).resolves.toEqual(sent);
      await expect(ask(lane, session, effort('low'))).resolves.toEqual(sent);
      const opus = await send(lane, 'half-written-while-idle');
      expect(opus).toEqual({ model: expect.stringMatching(/^claude-opus-/), effort: 'low' });
      await waitFor(() => turns() === 2, 'the second turn');
      // Claude Code keeps both for the sessions a person starts next, as its own commands do.
      expect(lane.settings()).toMatchObject({ model: 'opus', modelSettings: { [opus.model]: { effortLevel: 'low' } } });
      expect(envelopes.some(({ event }) => event.type === 'model:updated' && event.model?.id === opus.model)).toBe(
        true,
      );

      // In the middle of a turn: the model at once, the effort not before its end.
      const release = provider.holdTurns();
      await lane.type('a-turn-that-takes-long');
      await send(lane, 'a-turn-that-takes-long');
      await lane.type('half-written-in-a-turn');
      await expect(ask(lane, session, model('sonnet'))).resolves.toEqual(sent);
      await expect(ask(lane, session, effort('high'))).resolves.toEqual({ status: 'rejected', reason: 'working' });
      expect(turns()).toBe(2);
      release();
      await waitFor(() => turns() === 3, 'the third turn');
      await expect(send(lane, 'half-written-in-a-turn')).resolves.toMatchObject({
        model: expect.stringMatching(/^claude-sonnet-/),
      });
      await waitFor(() => turns() === 4, 'the fourth turn');
      // Each model goes by one name from the first word of it, which a hook brings with the id alone.
      const models = envelopes.flatMap(({ event }) =>
        event.type === 'model:updated' && event.model ? event.model : [],
      );
      const names = new Map(models.map(({ id, displayName }) => [`${id} ${displayName}`, displayName]));
      expect(names.size).toBe(new Set(models.map(({ id }) => id)).size);
      expect([...names.values()]).toEqual([
        'Sonnet 4.5',
        expect.stringMatching(/^Opus [\d.]+$/),
        expect.stringMatching(/^Sonnet [\d.]+$/),
      ]);

      // The host goes and comes back; Claude Code and its prompt stay.
      await lane.type('half-written-before-the-restart');
      await session.dispose({ release: true });
      expect(session.services.modelSwitch).toBeUndefined();
      attached = await lane.attach();
      expect(attached.services.modelSwitch).toBeUndefined();
      await expect(ask(lane, attached, model('haiku'))).resolves.toEqual(sent);
      await expect(send(lane, 'half-written-before-the-restart')).resolves.toMatchObject({
        model: expect.stringMatching(/^claude-haiku-/),
      });
    } catch (cause) {
      throw told(lane, cause);
    } finally {
      await attached?.dispose();
      await lane.end();
    }
  }, 180_000);

  it.skipIf(process.platform === 'win32')(
    'launches without the mod, and offers no switch, where an organization has barred --plugin-dir',
    async (context) => {
      const folder = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'puppeteer-claude-barred-')));
      const executable = join(folder, 'claude');
      const policy = JSON.stringify({ disableSideloadFlags: true });
      writeFileSync(
        executable,
        `#!/bin/sh\nexec '${requireClaudeLiveExecutable()}' --managed-settings '${policy}' "$@"\n`,
        { mode: 0o755 },
      );
      const lane = await startLane(context, executable);
      try {
        expect(lane.launch.args).not.toContain('--plugin-dir');
        const text = `Reply with exactly ${CLAUDE_LIVE_RESPONSE_MARKER} and do not use tools.`;
        await expect(lane.session.services.prompt.submit({ text })).resolves.toMatchObject({ status: 'confirmed' });
        await waitFor(() => lane.turns() === 1, 'the turn');
        expect(lane.session.services.modelSwitch).toBeUndefined();
      } finally {
        await lane.end();
        await removeLiveRoot(folder);
      }
    },
    120_000,
  );
});

describe.runIf(live)('Ultracode of a real Claude session (live)', () => {
  it('is what the session says of it, whoever turned it, idle, in a turn, and after a /clear', async (context) => {
    const lane = await startLane(context, requireClaudeLiveExecutable(), { model: 'opus', ultracode: true });
    let { session, envelopes }: Pick<Lane, 'session' | 'envelopes'> = lane;
    let attached: ClaudeSession | undefined;
    const now = () => session.services.modelSwitch?.offer.now?.mode;
    const says = (mode: string | undefined) => waitFor(() => now() === mode, `Ultracode ${mode ?? 'not known'}`, 5_000);
    const turns = () => envelopes.filter(({ event }) => event.type === 'turn:completed').length;
    /** Send what was half written: it goes out alone, and the last note the model has with it is what is said here. */
    const say = async (words: string, mode: string) => {
      const [before, done] = [lane.conversation().length, turns()];
      await send(lane, words);
      await waitFor(() => turns() > done, `the turn of ${words}`);
      const notes = JSON.stringify(lane.conversation()[before]!.messages).match(/Ultracode is (?:on|off)/g);
      expect(notes?.at(-1), words).toBe(`Ultracode is ${mode}`);
      await delay(1_000);
      expect(now(), words).toBe(mode);
    };
    try {
      // As the launch began.
      await waitFor(() => session.services.modelSwitch !== undefined, 'the offer', 15_000);
      expect(session.services.modelSwitch!.offer.controls).toEqual(['effort', 'mode']);
      expect(now()).toBe('on');
      const first = `half-written-${CLAUDE_LIVE_RESPONSE_MARKER}`;
      await lane.type(first);
      await say(first, 'on');

      await lane.type('half-written-while-idle');
      await expect(ask(lane, session, ultracode('off'))).resolves.toEqual(sent);
      expect(now()).toBe('off');
      await say('half-written-while-idle', 'off');
      await lane.press('/effort ultracode on\r');
      await says('on');

      // In a turn it is refused. What the person does there themselves is not known before the next message.
      const release = lane.provider.holdTurns();
      const done = turns();
      await lane.type('a-turn-that-takes-long');
      await send(lane, 'a-turn-that-takes-long');
      await expect(ask(lane, session, ultracode('off'))).resolves.toEqual({ status: 'rejected', reason: 'working' });
      expect(now()).toBe('on');
      await lane.press('/effort ultracode off\r');
      await says(undefined);
      release();
      await waitFor(() => turns() > done, 'the end of the long turn');
      await lane.type('half-written-after-the-turn');
      await say('half-written-after-the-turn', 'off');

      // The mod tells the next host, though the launch had begun with it on.
      await session.dispose({ release: true });
      session = attached = await lane.attach();
      ({ envelopes } = projectAgentEvents(attached));
      await says('off');

      for (const [command, stood, mode] of [
        ['/clear', 'off', 'on'],
        ['/compact', 'on', 'off'],
      ] as const) {
        await lane.type(command);
        await lane.press('\r');
        await delay(3_000);
        expect(now(), command).toBe(stood);
        const words = `half-written-after-${command.slice(1)}-${CLAUDE_LIVE_RESPONSE_MARKER}`;
        await lane.type(words);
        await expect(ask(lane, session, ultracode(mode))).resolves.toEqual(sent);
        await say(words, mode);
      }
    } catch (cause) {
      throw told(lane, cause);
    } finally {
      await attached?.dispose();
      await lane.end();
    }
  }, 180_000);
});

describe.runIf(live)('Claude message beside the prompt of a real session (live)', () => {
  it('goes to Claude alone, and what was half written is there again', async (context) => {
    const lane = await startLane(context, requireClaudeLiveExecutable());
    const { session, provider, turns } = lane;
    const { prompt } = session.services;
    let attached: ClaudeSession | undefined;
    try {
      await waitFor(() => session.services.modelSwitch !== undefined, 'the mod');

      // A command runs as one. Then a message, the caret in the middle of the draft: what is typed next goes there.
      await lane.type('half-written');
      await lane.press('\x1b[D'.repeat('written'.length));
      await expect(prompt.submit({ text: '/model opus', confirmationTimeoutMs: 1_000 })).resolves.toMatchObject({
        status: 'uncertain',
      });
      const first = `Reply with exactly ${CLAUDE_LIVE_RESPONSE_MARKER} and do not use tools.`;
      await expect(message(lane, session, first)).resolves.toMatchObject({
        model: expect.stringMatching(/^claude-opus-/),
      });
      await waitFor(() => turns() === 1, 'the first turn');
      await lane.type('un');
      await send(lane, 'half-unwritten');
      await waitFor(() => turns() === 2, 'the second turn');
      const [asked, typed] = lane
        .prompts()
        .filter(({ message: said }) => said!.content !== '/model opus')
        .slice(-2);
      expect(asked).toMatchObject({ message: { content: first }, origin: { kind: 'human' }, promptSource: 'typed' });
      expect(typed).toMatchObject({ origin: { kind: 'human' }, promptSource: 'typed' });

      // In a turn the words are Claude Code's to queue, and the draft is back before it takes them up.
      const release = provider.holdTurns();
      await lane.type('a-turn-that-takes-long');
      await send(lane, 'a-turn-that-takes-long');
      await lane.type('half-written-in-a-turn');
      const queued = prompt.submit({ text: 'queued-by-the-host' });
      await delay(1_000);
      await lane.type('-and-more');
      expect(turns()).toBe(2);
      await requestOf(lane, 'queued-by-the-host', () => Promise.resolve(release()));
      await expect(queued).resolves.toMatchObject({ status: 'confirmed' });
      await waitFor(() => turns() === 4, 'the turn of the queued words');
      await send(lane, 'half-written-in-a-turn-and-more');
      await waitFor(() => turns() === 5, 'the fifth turn');

      // A Stop before Claude has answered puts the prompt back. That is a draft like any other.
      const go = provider.holdTurns();
      await lane.type('a-prompt-that-is-stopped');
      await send(lane, 'a-prompt-that-is-stopped');
      await lane.press('\x1b');
      await delay(1_000);
      go();
      await message(lane, session, 'after-the-stop');
      await delay(1_000);
      await send(lane, 'a-prompt-that-is-stopped');
      await delay(1_000);

      // What a chip stands for would be lost: nothing is touched.
      const pasted = Array.from({ length: 12 }, (_, index) => `pasted-line-${index}`).join('\n');
      await lane.press(`\x1b[200~${pasted}\x1b[201~`);
      await expect(prompt.submit({ text: 'not-now' })).resolves.toEqual({
        status: 'rejected',
        reason: 'the prompt holds a paste or a picture, which would be lost',
      });
      const before = lane.conversation().length;
      await lane.press('\r');
      await waitFor(() => lane.conversation().length > before, 'the pasted lines');
      expect(JSON.stringify(lane.conversation()[before]!.messages)).toContain(JSON.stringify(pasted).slice(1, -1));
      expect(JSON.stringify(lane.conversation()[before]!.messages)).not.toContain('not-now');
      await delay(1_000);

      // The terminal refuses the words for a key that came first: the draft and the key are both there.
      await lane.type('half-written');
      lane.instead(async () => {
        await lane.press('-and-a-key');
        return { accepted: false, reason: 'human-input-conflict' };
      });
      await expect(prompt.submit({ text: 'not-this-one' })).resolves.toEqual({
        status: 'rejected',
        reason: 'human-input-conflict',
      });
      await delay(500);
      await send(lane, 'half-written-and-a-key');
      await delay(1_000);

      // The host goes with the draft set aside. It comes back by itself, and steps aside for the next host.
      await lane.type('half-written-when-the-host-goes');
      lane.instead(async () => {
        await session.dispose({ release: true });
        return { accepted: false, reason: 'the host is gone' };
      });
      await prompt.submit({ text: 'never-typed' });
      await delay(4_000);
      attached = await lane.attach();
      await waitFor(() => attached!.services.modelSwitch !== undefined, 'the mod, by the next host', 15_000);
      await message(lane, attached, 'from-the-next-host');
      await delay(1_000);
      await send(lane, 'half-written-when-the-host-goes');
    } catch (cause) {
      throw told(lane, cause);
    } finally {
      await attached?.dispose();
      await lane.end();
    }
  }, 240_000);
});

describe.runIf(live)('what the window of a real Claude session holds (live)', () => {
  it('is read beside the prompt: idle, in a turn, after a /clear, a compaction, and a Stop and a Resume', async (context) => {
    const lane = await startLane(context, requireClaudeLiveExecutable());
    const { provider, turns } = lane;
    let { session, envelopes }: Pick<Lane, 'session' | 'envelopes'> = lane;
    let resumed: ClaudeSession | undefined;
    /** One reading, with the lane as it stands: what Claude Code says, and that nothing else came of it. */
    const read = async () => {
      const [requests, transcripts] = [provider.requests.length, lane.transcripts()];
      const receipt = await session.services.context!.read();
      await delay(500);
      expect(provider.requests).toHaveLength(requests);
      expect(lane.transcripts()).toEqual(transcripts);
      return receipt;
    };
    /** A reading of what the model counted at the last answer of this conversation. The ring said the same before it. */
    const counted = async (request: MessagesRequest) => {
      const ring = rings(envelopes).at(-1);
      const receipt = await read();
      if (receipt.status !== 'read') throw new Error(receipt.reason);
      const { usedTokens, windowTokens, parts } = receipt.reading;
      expect(usedTokens).toBe(claudeLiveInputTokens(request));
      expect(parts.reduce((total, { tokens }) => total + tokens!, 0)).toBe(usedTokens);
      expect(ring).toMatchObject({
        usedTokens,
        capacityTokens: windowTokens,
        usedPercentage: Math.round((100 * usedTokens) / windowTokens),
      });
      return { parts, windowTokens };
    };
    const uncounted = { status: 'unavailable', reason: 'Claude has not counted this conversation yet' };
    const say = async (words: string) => {
      const before = turns();
      await send(lane, words);
      await waitFor(() => turns() > before, `the turn of ${words}`);
      await delay(1_000);
      return lane.conversation().at(-1)!;
    };
    try {
      await expect(ask(lane, session, model('opus'))).resolves.toEqual(sent);
      const first = `half-written-${CLAUDE_LIVE_RESPONSE_MARKER}`;
      await lane.type(first);
      await expect(read()).resolves.toEqual(uncounted);

      const answered = await say(first);
      // A model picked by hand is measured by a window of its own, before anything is said on it.
      for (const picked of [CLAUDE_LIVE_MODEL, 'opus']) {
        const { windowTokens } = await counted(answered);
        await lane.press(`/model ${picked}`);
        await lane.press('\r');
        // It asks first when the conversation is cached for the model it leaves.
        await delay(1_000);
        await lane.press('\r');
        await waitFor(() => rings(envelopes).at(-1)!.capacityTokens !== windowTokens, `the window of ${picked}`);
      }
      await lane.type('half-written-while-idle');
      const { parts } = await counted(answered);
      expect(parts.map(({ id }) => id)).toEqual(['system', 'mcp', 'skills', 'instructions', 'conversation']);
      const more = await say('half-written-while-idle');

      // In a turn it is what the model counted before it.
      const release = provider.holdTurns();
      await lane.type('a-turn-that-takes-long');
      await send(lane, 'a-turn-that-takes-long');
      await lane.type('half-written-in-a-turn');
      await counted(more);
      release();
      await waitFor(() => turns() === 3, 'the third turn');
      await say('half-written-in-a-turn');

      // Nothing is counted of a conversation that was cleared, or made shorter, until Claude has answered in it.
      for (const command of ['/compact', '/clear']) {
        const written = lane.transcripts().length;
        await lane.type(command);
        await lane.press('\r');
        await waitFor(async () => (await session.services.context?.read())?.status === 'unavailable', command);
        await delay(1_000);
        const words = `half-written-after-${command.slice(1)}-${CLAUDE_LIVE_RESPONSE_MARKER}`;
        await lane.type(words);
        await expect(read()).resolves.toEqual(uncounted);
        await counted(await say(words));
        expect(lane.transcripts().length).toBe(command === '/clear' ? written + 1 : written);
      }

      // Before anything is said in its new process: Claude Code measures by the model's whole window there until it has
      // answered, and its own percent is of that one.
      const last = lane.conversation().at(-1)!;
      const { windowTokens } = await counted(last);
      resumed = session = await lane.resume();
      ({ envelopes } = projectAgentEvents(resumed));
      await waitFor(() => session.services.context !== undefined && rings(envelopes).length > 0, 'the ring');
      expect(await counted(last)).toMatchObject({ windowTokens });
      const words = `half-written-after-the-resume-${CLAUDE_LIVE_RESPONSE_MARKER}`;
      await lane.type(words);
      await send(lane, words);
      await waitFor(() => envelopes.some(({ event }) => event.type === 'turn:completed'), 'the turn of the Resume');
      await delay(1_000);
      expect(await counted(lane.conversation().at(-1)!)).toMatchObject({ windowTokens });
    } catch (cause) {
      throw told(lane, cause);
    } finally {
      await resumed?.dispose();
      await lane.end();
    }
  }, 180_000);
});
