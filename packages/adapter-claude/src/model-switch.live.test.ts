/**
 * Opt-in proof that a running Claude Code session's model and effort are changed beside its prompt, never through it:
 * a message stands half written the whole time, no request is made by the change, and the message is then sent as it
 * was typed, to the model and at the effort that were asked for. Idle, in the middle of a turn, and after the host has
 * gone and come back. Where an organization has barred `--plugin-dir`, the launch goes ahead and offers no switch.
 * Model traffic and user state stay isolated, as in `native-tui.live.test.ts`, so the lane needs no credentials.
 *
 *   CLAUDE_NATIVE_TUI_LIVE=1 PUPPETEER_CLAUDE_BIN=/absolute/path/to/claude pnpm test
 */

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentAttachRecord, AgentModelSwitchRequest, BoundIngress } from '@vibefield/puppeteer-core';
import { projectAgentEvents } from '@vibefield/puppeteer-testing';
import { removeLiveRoot } from '@vibefield/puppeteer-testing/live-cleanup';
import { describe, expect, it, type TestContext } from 'vitest';
import { detectClaude } from './detection.js';
import { attachClaudeTuiSession, createClaudeSession, type ClaudeSession } from './driver.js';
import { supportsClaudeModelSwitch } from './launch/model-switch-staging.js';
import {
  CLAUDE_LIVE_MODEL,
  CLAUDE_LIVE_RESPONSE_MARKER,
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
async function startLane(context: TestContext, executable: string) {
  const root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'puppeteer-claude-switch-')));
  const configDir = join(root, 'claude-config');
  const cwd = join(root, 'workspace');
  mkdirSync(cwd, { recursive: true });
  const provider = await startClaudeLoopbackProvider();
  const environment = isolatedClaudeLiveEnvironment(root, configDir, cwd, provider.baseUrl);
  const host = new ClaudeLivePtyHost();
  const detection = await detectClaude({ executable, exec: isolatedClaudeExec(environment) });
  if (!supportsClaudeModelSwitch(detection.version)) {
    await provider.close();
    await removeLiveRoot(root);
    context.skip(`Claude Code ${detection.version} is launched without the mod`);
  }
  let bound: BoundIngress | undefined;
  let attachRecord: AgentAttachRecord | undefined;
  const session = await createClaudeSession({
    cwd,
    executable,
    env: environment,
    serviceEnvironment: environment,
    configDir,
    providerVersion: detection.version,
    model: CLAUDE_LIVE_MODEL,
    permissionMode: 'dontAsk',
    observeOtlpUsage: false,
    observeSubagentStatus: false,
    ingress: {
      onBound: (value) => void (bound = value),
      onAttachRecord: (record) => void (attachRecord = record),
    },
    ports: {
      spawn: (prepared) => host.spawnTerminal(prepared),
      automate: (runtimeSessionId, operation) => host.automateTerminal(runtimeSessionId, operation),
    },
  });
  const { sessionId, runtimeSessionId } = session;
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
    pressEnter: () => write('\r'),
    attach: () =>
      attachClaudeTuiSession({
        sessionId,
        runtimeSessionId,
        cwd,
        configDir,
        providerVersion: detection.version,
        ingress: bound!,
        attachRecord,
        automate: (id, operation) => host.automateTerminal(id, operation),
      }),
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

/** Send what stands in the prompt: the one request it makes, which must carry it as it was typed. */
async function send(lane: Lane, typed: string): Promise<{ model: string; effort: string | undefined }> {
  const before = lane.conversation().length;
  await lane.pressEnter();
  await waitFor(() => lane.conversation().length > before, `the request ${typed} makes`);
  const request = lane.conversation()[before]!;
  const { content } = request.messages.filter(({ role }) => role === 'user').at(-1)!;
  const said = typeof content === 'string' ? [content] : content.map(({ text }) => text);
  expect(said).toContain(typed);
  return { model: request.model, effort: request.output_config?.effort };
}

const model = (modelId: string): AgentModelSwitchRequest => ({ kind: 'model', modelId });
const effort = (value: string): AgentModelSwitchRequest => ({ kind: 'control', controlId: 'effort', value });
const sent = { status: 'sent' };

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

      // Idle: the model, then its effort, which the live model of this lane has none of.
      await lane.type('half-written-while-idle');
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
      const requests = lane.conversation().map((request) => [request.model, request.output_config?.effort]);
      throw new Error(`requests=${JSON.stringify(requests)} tui=${JSON.stringify(lane.output().slice(-3_000))}`, {
        cause,
      });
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
