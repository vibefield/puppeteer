import type { MonitorSpendSpan, MonitorSpendWindow } from '../model.js';

// THE WINDOWS OF THE SPEND CAPABILITY, for both sides of it: a host asks its record with `spendWindow`, a view draws
// from `spendSince`, and what was asked always covers what is drawn.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/**
 * The last ten minutes are the nine and a half that a row's own series always covers: twenty 30-second buckets, the
 * last the one now is in, so the oldest began between nine and a half and ten minutes ago. A full ten would open a
 * sliver at the left edge that no bucket reaches, growing and vanishing every 30 seconds.
 */
const LENGTH_MS = { '10m': 9.5 * MINUTE, '1h': HOUR, '7d': 7 * 24 * HOUR } as const;

/** Fine enough to see when a climb came, and never more than a few hundred steps to a window. */
const STEP_MS: Readonly<Record<MonitorSpendSpan, number>> = {
  '10m': 30_000,
  '1h': MINUTE,
  today: 5 * MINUTE,
  '7d': HOUR,
};

/** Where a window that ends at `nowMs` begins. */
export function spendSince(span: MonitorSpendSpan, nowMs: number): number {
  // In a day's first minute there is no day to draw yet, so a minute is.
  if (span === 'today') return Math.min(new Date(nowMs).setHours(0, 0, 0, 0), nowMs - MINUTE);
  return nowMs - LENGTH_MS[span];
}

/** What a host asks its record for, to draw `span` at `nowMs`: whole steps, from the one the window begins in. */
export function spendWindow(span: MonitorSpendSpan, nowMs: number): MonitorSpendWindow {
  const stepMs = STEP_MS[span];
  return { since: Math.floor(spendSince(span, nowMs) / stepMs) * stepMs, until: nowMs, stepMs };
}
