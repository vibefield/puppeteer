import { describe, expect, it } from 'vitest';
import type { MonitorSpendSpan } from '../model.js';
import { spendSince, spendWindow } from './spend-window.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const SPANS: readonly MonitorSpendSpan[] = ['10m', '1h', 'today', '7d'];
/** Local noon and a bit, so the day's own window has begun. */
const NOW = new Date(2026, 9, 2, 12, 34, 17).getTime();

describe('the windows of the spend capability', () => {
  it('begins where its name says', () => {
    // The stretch a row's twenty 30-second buckets always cover, whatever moment of a bucket now is.
    expect(spendSince('10m', NOW)).toBe(NOW - 9.5 * MINUTE);
    expect(spendSince('1h', NOW)).toBe(NOW - HOUR);
    expect(spendSince('today', NOW)).toBe(new Date(2026, 9, 2).getTime());
    expect(spendSince('7d', NOW)).toBe(NOW - 7 * 24 * HOUR);
  });

  it('has a minute to draw in the first minute of a day', () => {
    const midnight = new Date(2026, 9, 2).getTime();
    expect(spendSince('today', midnight)).toBe(midnight - MINUTE);
    expect(spendSince('today', midnight + 20_000)).toBe(midnight - 40_000);
    expect(spendSince('today', midnight + MINUTE)).toBe(midnight);
  });

  it('is asked for in whole steps that cover all a view draws, now and until it is asked again', () => {
    for (const span of SPANS) {
      for (const into of [0, 7_000, 29_999, 61_000, 1_801_000]) {
        const now = NOW + into;
        const { since, until, stepMs } = spendWindow(span, now);
        expect(until).toBe(now);
        expect(since % stepMs).toBe(0);
        expect(since).toBeLessThanOrEqual(spendSince(span, now));
        expect(since).toBeGreaterThan(spendSince(span, now) - stepMs);
        expect((until - since) / stepMs).toBeLessThan(300);
      }
    }
    // The ten minutes ask for the very buckets a row carries: the current one and the nineteen before it.
    const { since, stepMs } = spendWindow('10m', NOW);
    expect(stepMs).toBe(30_000);
    expect(since).toBe(Math.floor(NOW / stepMs) * stepMs - 19 * stepMs);
  });
});
