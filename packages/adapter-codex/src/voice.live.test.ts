/**
 * Opt-in proof that a managed Codex session holds a two-way voice call beside the exact native TUI: Codex answers a
 * device's offer on the session's own thread, the voice can be told something, and the call is over once Codex says so.
 *
 * It is the one live test here that reaches a model: a call runs between Codex and OpenAI on a ChatGPT sign-in. So it
 * runs only when it is handed what a call needs, and looks for none of it: a device's offer (what
 * `RTCPeerConnection.createOffer()` gives a page that stays open; each run takes a new one), and the `auth.json` of a
 * sign-in made for this. That file is copied into the throwaway profile and goes with it. Codex may renew a sign-in,
 * so one that is still used elsewhere is not the one to hand over. Neither is ever printed.
 *
 *   CODEX_NATIVE_TUI_LIVE=1 PUPPETEER_CODEX_BIN=/absolute/path/to/codex \
 *     PUPPETEER_CODEX_VOICE_OFFER=/path/to/offer.sdp PUPPETEER_CODEX_VOICE_AUTH=/path/to/auth.json \
 *     pnpm exec vitest run src/voice.live.test.ts
 */

import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createCodexTuiSession } from './launch/tui-session.js';
import { createCodexLiveProfile, requireCodexLiveExecutable } from './test-support/live-profile.js';
import { CodexLivePtyHost, waitFor } from './test-support/live-pty-host.js';

const live = process.env.CODEX_NATIVE_TUI_LIVE === '1';
const offerFile = process.env.PUPPETEER_CODEX_VOICE_OFFER;
const signInFile = process.env.PUPPETEER_CODEX_VOICE_AUTH;

describe.runIf(live && offerFile)('Codex voice through the real app-server and native TUI (live)', () => {
  it('answers a device, can be told something, and is over at the word of Codex', async () => {
    const executable = requireCodexLiveExecutable('CODEX_NATIVE_TUI_LIVE');
    if (!signInFile) throw new Error('PUPPETEER_CODEX_VOICE_OFFER needs PUPPETEER_CODEX_VOICE_AUTH beside it');
    const profile = await createCodexLiveProfile('puppeteer-codex-voice-', 'none');
    const host = new CodexLivePtyHost();
    let session: Awaited<ReturnType<typeof createCodexTuiSession>> | undefined;
    try {
      copyFileSync(signInFile, join(profile.codexHome, 'auth.json'));
      const trusted = `[projects.${JSON.stringify(profile.cwd)}]\ntrust_level = "trusted"\n`;
      writeFileSync(join(profile.codexHome, 'config.toml'), trusted);
      session = await createCodexTuiSession({
        cwd: profile.cwd,
        executable,
        host,
        env: profile.environment,
        appServerEnv: profile.environment,
        sandbox: 'read-only',
        approvalPolicy: 'never',
      });
      const { services } = session;
      await waitFor(() => services.voice !== undefined, 'a voice, which Codex 0.179.0 and later have');
      const voice = services.voice!;
      const ends: string[] = [];
      voice.subscribe((event) => {
        if (event.type === 'ended') ends.push(event.reason);
      });

      const receipt = await voice.start({
        offer: readFileSync(offerFile!, 'utf8'),
        items: [{ role: 'developer', text: 'This is a test of the line. Say nothing.' }],
      });
      // Of an answer only that it is one: a failure prints what it compares.
      expect(receipt.status === 'answered' ? receipt.answer.startsWith('v=0') : receipt).toBe(true);
      await expect(voice.tell('Nothing is asked of you yet.')).resolves.toEqual({ status: 'sent' });
      expect(ends).toEqual([]);

      const asked = performance.now();
      await voice.stop();
      expect(ends).toEqual(['asked']);
      // Without a word from Codex the service gives up after 5 s.
      expect(performance.now() - asked).toBeLessThan(4_500);
    } finally {
      try {
        await session?.dispose();
        await host.dispose();
      } finally {
        // The copy of the sign-in is in it, so it goes whatever became of the rest.
        await profile.dispose();
      }
    }
  }, 120_000);
});
