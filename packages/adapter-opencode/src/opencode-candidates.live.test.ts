import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { projectAgentEvents } from '@vibefield/puppeteer-testing';
import { expect, it } from 'vitest';
import { inspectOpenCodeVersion, resolveOpenCodeExecutable } from './detection.js';
import { createOpenCodeTuiSession, type OpenCodeTuiSession } from './driver.js';
import { waitFor } from './test-support/live-harness.js';
import {
  isolatedOpenCodeLiveEnvironment,
  OPENCODE_LIVE_MODEL,
  OPENCODE_LIVE_RESPONSE_MARKER,
  startOpenCodeLoopbackProvider,
} from './test-support/live-model.js';
import { createOpenCodeModelService } from './services/models.js';
import { OpenCodeLivePtyHost } from './test-support/live-pty-host.js';

// Separate from the protected 1.x promotion proof. No vendor credentials or real provider required.
const version = process.env.OPENCODE_CANDIDATE_LIVE;
it.runIf(version)(
  `drives the OpenCode ${version} native TUI on an isolated backend and resumes it`,
  async () => {
    expect(['1.19.6', '2.5.1']).toContain(version);
    const v2 = version === '2.5.1';
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'opencode-candidate-live-')));
    const cwd = join(root, 'workspace');
    mkdirSync(cwd);
    const provider = await startOpenCodeLoopbackProvider();
    const env = isolatedOpenCodeLiveEnvironment(root, provider.baseUrl);
    const host = new OpenCodeLivePtyHost();
    const dataHome = env.XDG_DATA_HOME!;
    const options = {
      cwd,
      backendStartupTimeoutMs: 60_000,
      promptConfirmationTimeoutMs: 45_000,
      executable: resolveOpenCodeExecutable(),
      host,
      env,
      ...(v2 ? { experimentalV2DataHome: dataHome } : {}),
    };
    let binding: OpenCodeTuiSession | undefined;
    let projection: ReturnType<typeof projectAgentEvents> | undefined;
    try {
      expect(await inspectOpenCodeVersion(options.executable, { env, experimentalV2: v2 })).toMatchObject({
        version,
        status: 'supported',
      });
      if (v2) {
        const catalog = await createOpenCodeModelService({
          executable: options.executable,
          env,
          experimentalV2DataHome: dataHome,
        }).discover({ cwd, timeoutMs: 60_000 });
        if (catalog.status !== 'available') throw new Error(`OpenCode 2 model discovery failed: ${catalog.code}`);
        expect(catalog).toMatchObject({
          status: 'available',
          catalog: {
            models: expect.arrayContaining([
              expect.objectContaining({ id: JSON.stringify(['test', OPENCODE_LIVE_MODEL]) }),
            ]),
          },
        });
      }
      binding = await createOpenCodeTuiSession({
        ...options,
        title: 'Controlled OpenCode',
        ...(v2 ? { permission: [{ action: 'read', resource: 'example.txt', effect: 'allow' }] } : {}),
        model: { providerID: 'test', modelID: OPENCODE_LIVE_MODEL },
      });
      projection = projectAgentEvents(binding);
      const id = binding.sessionId;
      if (v2) {
        expect(isAbsolute(host.launches[0]!.command)).toBe(true);
        expect(host.launches[0]?.args).toEqual(['--server', binding.backendOrigin(), '--session', id, cwd]);
        expect(existsSync(join(dataHome, 'puppeteer-opencode-v2.db'))).toBe(true);
        expect(existsSync(join(dataHome, 'opencode', 'opencode.db'))).toBe(false);
      } else {
        expect(host.launches[0]?.args).toEqual([
          'attach',
          binding.backendOrigin(),
          '--dir',
          cwd,
          '--session',
          id,
          '--pure',
        ]);
      }
      await expect(binding.services.prompt.submit({ text: 'draft', mode: 'paste-only' })).resolves.toMatchObject({
        status: 'rejected',
        retryable: false,
      });
      expect(projection.envelopes.some(({ event }) => event.type === 'turn:started')).toBe(false);
      const receipt = await binding.services.prompt.submit({ text: 'Return the controlled response.' });
      expect(receipt.status).toBe('confirmed');
      if (v2) expect(receipt).not.toHaveProperty('turnId');
      await waitFor(
        () => projection!.state.lastAssistantMessage === OPENCODE_LIVE_RESPONSE_MARKER,
        'assistant message',
        45_000,
      );
      await waitFor(
        () => host.output(binding!.runtimeSessionId).includes(OPENCODE_LIVE_RESPONSE_MARKER),
        'marker in attached TUI',
        45_000,
      );
      if (v2) {
        await waitFor(
          () => projection!.envelopes.some(({ event }) => event.type === 'turn:completed'),
          'turn completion',
        );
        expect(projection.envelopes.some(({ event }) => event.type === 'usage:tokens-used')).toBe(true);
        expect(await binding.abort()).toBe(false);
      }
      projection.dispose();
      await host.disposeTerminal(binding.runtimeSessionId);
      await binding.dispose();
      if (v2) {
        await expect(
          createOpenCodeTuiSession({
            ...options,
            resume: id,
            permission: [{ action: 'read', resource: 'example.txt', effect: 'deny' }],
          }),
        ).rejects.toMatchObject({ code: 'UNSUPPORTED_RESUME_OPTIONS' });
        expect(host.launches).toHaveLength(1);
      }
      binding = await createOpenCodeTuiSession({ ...options, resume: id });
      projection = projectAgentEvents(binding);
      expect(binding.sessionId).toBe(id);
      expect(projection.state.lastAssistantMessage).toBe(OPENCODE_LIVE_RESPONSE_MARKER);
      await waitFor(
        () => host.output(binding!.runtimeSessionId).includes(OPENCODE_LIVE_RESPONSE_MARKER),
        'marker in resumed TUI',
        45_000,
      );
    } finally {
      projection?.dispose();
      await host.dispose();
      await binding?.dispose();
      await provider.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    }
  },
  180_000,
);
