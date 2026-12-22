import { spendSince } from '@vibefield/puppeteer-view-sdk/toolkit';
import { describe, expect, it } from 'vitest';
import { easeTop, heldIn, momentIn, moneyScale, moneyTicks, niceStep, timeTicks } from './spend-scale.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = Date.parse('2026-10-02T17:00:00.000Z');
/** The last ten minutes, as the view draws them. */
const tenMinutes = (nowMs: number) => ({ ta: spendSince('10m', nowMs), tb: nowMs });

describe('the spend scales', () => {
  it('rounds the top up to a nice step, linear from $0 (SV-D8)', () => {
    expect(niceStep(70, 7)).toBe(10);
    expect(niceStep(0.9, 7)).toBe(0.2);
    expect(moneyScale(62.87, false)).toEqual({ step: 10, max: 70 });
    expect(moneyScale(0, false).max).toBeGreaterThanOrEqual(0.5);
    expect(moneyTicks(70, 10)).toEqual([0, 10, 20, 30, 40, 50, 60, 70]);
  });

  it('eases a new high in, and lands on it', () => {
    expect(easeTop(null, 70)).toBe(70);
    const next = easeTop(60, 70);
    expect(next).toBeGreaterThan(60);
    expect(next).toBeLessThan(70);
    expect(easeTop(69.99, 70)).toBe(70);
  });

  it('bounds a moment to the window, and lets a set moment go once the window has slid past it', () => {
    const span = tenMinutes(NOW);
    expect(momentIn(NOW - HOUR, span)).toBe(span.ta);
    expect(momentIn(NOW + MIN, span)).toBe(NOW);
    expect(momentIn(NOW - 3 * MIN, span)).toBe(NOW - 3 * MIN);
    expect(heldIn(NOW - 3 * MIN, span)).toBe(NOW - 3 * MIN);
    expect(heldIn(NOW - 3 * MIN, tenMinutes(NOW + 7 * MIN))).toBeNull();
    expect(heldIn(NOW - HOUR, span)).toBeNull();
    expect(heldIn(null, span)).toBeNull();
  });

  it('ticks every two minutes, clear of the left edge and of a chip; every four where two would touch', () => {
    const { ta, tb } = tenMinutes(NOW);
    const ticks = timeTicks(ta, tb, 0, 760, [760]);
    expect(ticks.length).toBeGreaterThanOrEqual(3);
    for (let i = 1; i < ticks.length; i += 1) expect(ticks[i]!.t - ticks[i - 1]!.t).toBe(2 * MIN);
    expect(ticks.every((tick) => tick.t % (2 * MIN) === 0)).toBe(true);
    expect(ticks.every((tick) => tick.x >= 18 && Math.abs(tick.x - 760) >= 46)).toBe(true);
    const narrow = timeTicks(ta, tb, 0, 164, []);
    expect(narrow.length).toBeGreaterThan(0);
    expect(narrow.every((tick) => tick.t % (4 * MIN) === 0)).toBe(true);
  });

  it('ticks a longer window on round clock times, a week on its midnights, never more than eight', () => {
    const now = new Date(2026, 9, 2, 17, 12, 40).getTime();
    const clock = (t: number): string => new Date(t).toTimeString().slice(0, 5);
    const at = (since: number, width = 760): string[] =>
      timeTicks(since, now, 0, width, []).map((tick) => clock(tick.t));
    expect(at(now - HOUR)).toEqual(['16:20', '16:30', '16:40', '16:50', '17:00', '17:10']);
    expect(at(new Date(2026, 9, 2).getTime())).toEqual(['04:00', '08:00', '12:00', '16:00']);
    const week = timeTicks(now - 7 * 24 * HOUR, now, 0, 760, []);
    expect(week.map((tick) => clock(tick.t))).toEqual(new Array<string>(7).fill('00:00'));
    expect(week.map((tick) => new Date(tick.t).getDate())).toEqual([26, 27, 28, 29, 30, 1, 2]);
    // The narrowest plot still gets one or two, apart.
    for (const since of [now - HOUR, new Date(2026, 9, 2).getTime(), now - 7 * 24 * HOUR]) {
      const ticks = timeTicks(since, now, 0, 164, []);
      expect(ticks.length).toBeGreaterThan(0);
      for (let i = 1; i < ticks.length; i += 1) expect(ticks[i]!.x - ticks[i - 1]!.x).toBeGreaterThanOrEqual(48);
    }
  });
});
