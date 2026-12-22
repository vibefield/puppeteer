import { describe, expect, it, vi } from 'vitest';
import type { MonitorSpendSnapshot } from '../model.js';
import { createRecordingView } from '../testing/recording-view.js';
import { lendSpend, viewWantsSpend } from './spend.js';

const SPEND: MonitorSpendSnapshot = {
  since: 0,
  until: 3_600_000,
  stepMs: 60_000,
  truncated: true,
  sessions: [
    {
      key: 'claude:a',
      id: 'agent-1',
      provider: 'Claude Code',
      project: { name: 'billing-api', seq: 3 },
      usd: 1.5,
      coverage: 'complete',
      steps: [{ at: 120_000, usd: 1.5 }],
    },
    { key: 'codex:b', provider: 'Codex', coverage: 'unavailable', steps: [] },
  ],
};

describe('lending spend to a view (capability `spend`)', () => {
  it('a host reads only for a view whose manifest declares it', () => {
    const declares = createRecordingView('s', { manifest: { capabilities: { optional: ['spend'] } } });
    const past = createRecordingView('t', { manifest: { capabilities: { optional: ['history'] } } });
    expect(viewWantsSpend(declares.view)).toBe(true);
    expect(viewWantsSpend(past.view)).toBe(false);
    expect(viewWantsSpend(createRecordingView('r').view)).toBe(false);
  });

  it('colours each session as a row of its project, and says which window it answers', () => {
    const colourFor = vi.fn((seq: number | undefined) => (seq === undefined ? 'neutral' : `ink-${seq}`));
    const lent = lendSpend(SPEND, { span: '1h', colourFor });
    expect(lent).toEqual({
      ...SPEND,
      span: '1h',
      sessions: [
        { ...SPEND.sessions[0], colour: 'ink-3' },
        { ...SPEND.sessions[1], colour: 'neutral' },
      ],
    });
    expect(Object.isFrozen(lent)).toBe(true);
    expect(Object.isFrozen(lent.sessions[0])).toBe(true);
  });
});
