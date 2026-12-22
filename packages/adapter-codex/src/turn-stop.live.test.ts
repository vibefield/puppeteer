/**
 * Opt-in proof that a running Codex turn is stopped through its own app-server, beside the exact native TUI: Codex
 * ends that turn and answers, no key reaches the terminal, what the person has half written stays in the composer, and
 * the next turn runs. Model traffic and user state stay isolated, as in `native-tui.live.test.ts`, so the lane needs no
 * credentials. What else a stop ends, and what it leaves, was measured once (findings C11).
 *
 *   CODEX_NATIVE_TUI_LIVE=1 PUPPETEER_CODEX_BIN=/absolute/path/to/codex pnpm test
 */

import { projectAgentEvents } from '@vibefield/puppeteer-testing';
import { describe, expect, it, vi } from 'vitest';
import { createCodexTuiSession } from './launch/tui-session.js';
import { CODEX_LIVE_MODEL } from './test-support/live-model.js';
import { createCodexLiveProfile, requireCodexLiveExecutable } from './test-support/live-profile.js';
import { CodexLivePtyHost, delay, waitFor } from './test-support/live-pty-host.js';

const live = process.env.CODEX_NATIVE_TUI_LIVE === '1';
const NONE_RUNS = { accepted: false, reason: 'no turn is running' };

describe.runIf(live)('Codex turn stop through the real app-server and native TUI (live)', () => {
  it('ends the running turn, types nothing, and leaves the draft and the next turn alone', async () => {
    const executable = requireCodexLiveExecutable('CODEX_NATIVE_TUI_LIVE');
    const profile = await createCodexLiveProfile('puppeteer-codex-stop-');
    const host = new CodexLivePtyHost();
    let session: Awaited<ReturnType<typeof createCodexTuiSession>> | undefined;
    let projection: ReturnType<typeof projectAgentEvents> | undefined;
    try {
      session = await createCodexTuiSession({
        cwd: profile.cwd,
        executable,
        host,
        env: profile.environment,
        appServerEnv: profile.environment,
        appServerTransport: process.env.CODEX_NATIVE_TUI_TRANSPORT === 'websocket' ? 'websocket' : undefined,
        model: CODEX_LIVE_MODEL,
        sandbox: 'read-only',
        approvalPolicy: 'never',
      });
      projection = projectAgentEvents(session);
      const turns = () => projection!.envelopes.flatMap(({ event }) => (event.type.startsWith('turn:') ? [event] : []));
      const terminal = session.runtimeSessionId;
      const turnStop = session.services.turnStop;
      expect(turnStop?.stop).toEqual({ kind: 'native' });
      await expect(turnStop!.submit()).resolves.toEqual(NONE_RUNS);

      const answer = profile.provider!.hold();
      const receipt = await session.services.prompt.submit({ text: 'Reply after a while.' });
      expect(receipt, host.output(terminal)).toMatchObject({ status: 'confirmed' });
      await waitFor(() => profile.provider!.requests.some(({ kind }) => kind === 'turn'), 'the model to be asked');
      // Pasted, so that it is drawn in one piece. Drawn means the composer has it: on a slow machine an Enter close
      // behind is taken for part of the paste. Spaces are left out, as the TUI skips a blank cell instead of drawing it.
      await host.automateTerminal(terminal, { kind: 'paste', text: 'half a thought', submit: false });
      await waitFor(
        () => host.output(terminal).replace(/\s/gu, '').includes('halfathought'),
        'the draft on the screen',
      );
      await delay(500);

      const typed = vi.spyOn(host, 'automateTerminal');
      const stopped = await Promise.all([turnStop!.submit(), turnStop!.submit()]);
      expect(stopped).toEqual([{ accepted: true }, { accepted: true }]);
      await waitFor(() => turns().length === 2, "the turn's end");
      expect(turns()).toEqual([
        expect.objectContaining({ type: 'turn:started', prompt: 'Reply after a while.' }),
        expect.objectContaining({ type: 'turn:completed', outcome: 'interrupted' }),
      ]);
      await expect(turnStop!.submit()).resolves.toEqual(NONE_RUNS);
      expect(typed).not.toHaveBeenCalled();
      answer();

      await host.automateTerminal(terminal, { kind: 'text', text: '\r' });
      await waitFor(() => turns().length === 4, 'the next turn', 60_000);
      expect(turns().slice(2)).toEqual([
        expect.objectContaining({ type: 'turn:started', prompt: 'half a thought' }),
        expect.not.objectContaining({ outcome: 'interrupted' }),
      ]);
    } finally {
      projection?.dispose();
      await session?.dispose();
      await host.dispose();
      await profile.dispose();
    }
  }, 120_000);
});
