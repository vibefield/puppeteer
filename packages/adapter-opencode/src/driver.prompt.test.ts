import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpenCodePromptConfirmationGate } from './driver.js';
import { OpenCodePromptService } from './services/prompt.js';
import { OpenCodeClient } from './transport/client.js';
import { OpenCodeV2Client } from './transport/client-v2.js';

afterEach(() => vi.useRealTimers());

describe('OpenCode exact prompt confirmation', () => {
  it.each([OpenCodeClient, OpenCodeV2Client])('rejects paste-only before %s can start a turn', async (Client) => {
    const fetchImpl = vi.fn();
    const client = new Client({
      origin: 'http://127.0.0.1:1234',
      directory: process.cwd(),
      username: 'opencode',
      password: 'test-only',
      fetchImpl,
    });
    const prompts = new OpenCodePromptService({
      client,
      sessionId: () => 'ses_test',
      agent: () => 'build',
      model: () => undefined,
      isDisposed: () => false,
    });
    await expect(prompts.submit({ text: 'draft', mode: 'paste-only' })).resolves.toMatchObject({
      status: 'rejected',
      retryable: false,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('confirms 2.x inbox acceptance without claiming a turn for each delivery', async () => {
    const gate = new OpenCodePromptConfirmationGate();
    for (const id of ['msg_first', 'msg_steer', 'msg_queue_1', 'msg_queue_2']) {
      const pending = gate.expect(id, 1_000);
      expect(gate.confirm(id, null)).toBe(true);
      await expect(pending.promise).resolves.toEqual({ matched: true });
    }
  });

  it('confirms only the exact caller-generated message ID', async () => {
    const gate = new OpenCodePromptConfirmationGate();
    const pending = gate.expect('msg_exact', 1_000);
    expect(gate.confirm('msg_unrelated')).toBe(false);
    expect(gate.confirm('msg_exact')).toBe(true);
    await expect(pending.promise).resolves.toEqual({ matched: true, turnId: 'msg_exact' });
  });

  it('returns an uncertain result when the exact echo times out', async () => {
    vi.useFakeTimers();
    const gate = new OpenCodePromptConfirmationGate();
    const pending = gate.expect('msg_missing', 250);
    await vi.advanceTimersByTimeAsync(250);
    await expect(pending.promise).resolves.toMatchObject({
      matched: false,
      reason: expect.stringContaining('msg_missing'),
    });
  });
});
