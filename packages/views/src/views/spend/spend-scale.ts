// The spend view's scales: money up the right of the plot, linear from $0 to a
// round top (SV-D8, no Log), and time along the foot over the window drawn
// (the toolkit's `spendSince`), always ending at now (no pan, no zoom). Ported
// from the prototype's `niceStep` and the window logic of `SpendView`
// (`draft/godview-spend/site/sv-chart.js`).

const MINUTE = 60_000;

/** The window drawn: where it begins, and now. */
export interface SpendWindow {
  readonly ta: number;
  readonly tb: number;
}

/** A moment the pointer reads or a click sets: never outside the window. */
export const momentIn = (t: number, span: SpendWindow): number => Math.min(span.tb, Math.max(span.ta, t));

/** A moment a click set, while the window holds it: once the window has slid past it, it lets go. */
export const heldIn = (held: number | null, span: SpendWindow): number | null =>
  held !== null && held >= span.ta && held <= span.tb ? held : null;

/** The step that puts about `count` round lines under `max`: 1, 2, 2.5 or 5 of a power of ten. */
export function niceStep(max: number, count: number): number {
  const raw = Math.max(max, 1e-6) / count;
  const power = 10 ** Math.floor(Math.log10(raw));
  const fraction = raw / power;
  return (fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 2.5 ? 2.5 : fraction <= 5 ? 5 : 10) * power;
}

/** The scale's step and its round top for the highest line (at least half a dollar, 6% of air above it). */
export function moneyScale(top: number, compact: boolean): { step: number; max: number } {
  const high = Math.max(0.5, top) * 1.06;
  const step = niceStep(high, compact ? 3 : 7);
  return { step, max: Math.ceil(high / step) * step };
}

/** One frame of the eased top: a new high never jumps (the prototype's 0.18 a frame). */
export function easeTop(shown: number | null, target: number): number {
  if (shown === null) return target;
  const next = shown + (target - shown) * 0.18;
  return Math.abs(target - next) <= target * 0.002 ? target : next;
}

/** The money ticks from $0 to the top. */
export function moneyTicks(max: number, step: number): number[] {
  const out: number[] = [];
  for (let value = 0; value <= max + 1e-9; value += step) out.push(+value.toFixed(6));
  return out;
}

/** The steps the ticks may stand on, in minutes: two to twenty of them, one to twelve hours, one to four days. */
const TICK_STEPS = [2, 4, 10, 20, 60, 120, 240, 720, 1440, 2880, 5760];

/**
 * The tick `n` steps into the hour `from` is in, or for a longer step into its day, which are counted by the wall
 * clock: where summer time begins or ends, a day's tick still stands on its midnight.
 */
function tickAt(from: number, step: number, n: number): number {
  const day = new Date(from);
  if (step < 60) return day.setMinutes(0, 0, 0) + n * step * MINUTE;
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), 0, n * step).getTime();
}

/**
 * The time ticks inside [ta, tb], at most eight and never so close that two
 * labels touch: the last ten minutes every two, every four on the narrowest
 * plate; a week its midnights. None by the left edge or within `clear` px of a
 * chip.
 */
export function timeTicks(
  ta: number,
  tb: number,
  x0: number,
  x1: number,
  chips: readonly number[],
  clear = 46,
): { t: number; x: number }[] {
  const perMs = (x1 - x0) / Math.max(1, tb - ta);
  const apart = Math.max(48, (x1 - x0) / 8);
  const step = TICK_STEPS.find((minutes) => minutes * MINUTE * perMs >= apart) ?? 5760;
  const out: { t: number; x: number }[] = [];
  for (let n = 0, t = tickAt(ta, step, 0); t <= tb; n += 1, t = tickAt(ta, step, n)) {
    const x = x0 + (t - ta) * perMs;
    // An hour the clock skips is one tick, not two.
    if (x < x0 + 18 || t === out[out.length - 1]?.t || chips.some((chip) => Math.abs(x - chip) < clear)) continue;
    out.push({ t, x });
  }
  return out;
}
