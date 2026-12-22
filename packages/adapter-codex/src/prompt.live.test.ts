/**
 * Opt-in proof that a prompt reaches a Codex thread beside the exact native TUI without its composer: the model is told
 * the words as they were sent, a leading `!` runs nothing, the TUI draws them and their answer, no key reaches the
 * terminal, and what the person has half written stays there until they send it. Model traffic and user state stay
 * isolated, as in `native-tui.live.test.ts`, so the lane needs no credentials. What a running turn does with a message
 * was measured once (findings C12).
 *
 *   CODEX_NATIVE_TUI_LIVE=1 PUPPETEER_CODEX_BIN=/absolute/path/to/codex pnpm test
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { projectAgentEvents } from '@vibefield/puppeteer-testing';
import { describe, expect, it, vi } from 'vitest';
import { createCodexTuiSession } from './launch/tui-session.js';
import { CODEX_LIVE_MODEL, CODEX_LIVE_RESPONSE_MARKER } from './test-support/live-model.js';
import { createCodexLiveProfile, requireCodexLiveExecutable } from './test-support/live-profile.js';
import { CodexLivePtyHost, delay, waitFor } from './test-support/live-pty-host.js';

const live = process.env.CODEX_NATIVE_TUI_LIVE === '1';

describe.runIf(live)('Codex prompt through the real app-server and native TUI (live)', () => {
  it('hands the words to the thread as they are, and leaves the draft to the person', async () => {
    const executable = requireCodexLiveExecutable('CODEX_NATIVE_TUI_LIVE');
    const profile = await createCodexLiveProfile('puppeteer-codex-prompt-');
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
      // Spaces are left out, as the TUI skips a blank cell instead of drawing it.
      const drawn = (text: string) => host.output(terminal).replace(/\s/gu, '').includes(text.replace(/\s/gu, ''));
      const told = (text: string) =>
        profile.provider!.requests.some(
          ({ kind, body }) => kind === 'turn' && JSON.stringify(body).includes(JSON.stringify(text)),
        );

      // Pasted, so that it is drawn in one piece.
      await host.automateTerminal(terminal, { kind: 'paste', text: 'half a thought', submit: false });
      await waitFor(() => drawn('half a thought'), 'the draft on the screen');
      await delay(500);

      const words = '!touch ran-as-a-command\n/quit, @, and "quotes" are words';
      const typed = vi.spyOn(host, 'automateTerminal');
      const receipt = await session.services.prompt.submit({ text: words });
      expect(receipt, host.output(terminal)).toEqual({ status: 'confirmed', turnId: expect.any(String) });
      await waitFor(() => turns().length === 2, "the turn's end", 60_000);
      expect(turns()).toEqual([
        expect.objectContaining({ type: 'turn:started', prompt: words }),
        expect.objectContaining({ type: 'turn:completed' }),
      ]);
      expect(told(words)).toBe(true);
      expect(typed).not.toHaveBeenCalled();
      expect(existsSync(join(profile.cwd, 'ran-as-a-command'))).toBe(false);
      await waitFor(
        () => drawn('are words') && drawn(CODEX_LIVE_RESPONSE_MARKER),
        'the words and their answer in the native TUI',
      );

      await host.automateTerminal(terminal, { kind: 'text', text: '\r' });
      await waitFor(() => turns().length === 4, "the draft's own turn", 60_000);
      expect(turns()[2]).toEqual(expect.objectContaining({ type: 'turn:started', prompt: 'half a thought' }));
    } finally {
      projection?.dispose();
      await session?.dispose();
      await host.dispose();
      await profile.dispose();
    }
  }, 120_000);
});
