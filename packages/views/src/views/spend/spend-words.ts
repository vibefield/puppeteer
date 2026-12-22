import type { AgentView, MonitorSpend, MonitorSpendSpan, SpendLineView } from '@vibefield/puppeteer-view-sdk';
import {
  detailLine,
  formatClock,
  formatShort,
  formatUsd,
  projectName,
  rowName,
  rowSpoken,
  titledProject,
} from '@vibefield/puppeteer-view-sdk/toolkit';

// What the spend view says in words: money as the swarm prints it (`~$1.84`,
// `+` when partial, `—` unpriced), the burn by the hour, the hero's caption, each
// row's name and the line under it, and its state at a moment. Lengths are short (`11m`, `1h 02m`), never
// m:ss, which beside a time axis would read as a clock time (review must-fix 5).
// Ported from the prototype's `SV.fmt`, `names()`, `fitWords()` and `stateOf()`;
// the facts are the row's (MV-7), the formats the toolkit's.

/** The toolkit's `formatUsd`, with thousands as whole dollars. */
export function money(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return '—';
  if (value >= 1000) return `$${Math.round(value).toLocaleString('en-US')}`;
  return formatUsd(value);
}

/** The swarm's own figure: a tilde because it is an estimate, a plus when some work went unpriced. */
export const est = (value: number | undefined, partial: boolean): string =>
  value === undefined ? '—' : `~${money(value)}${partial ? '+' : ''}`;

/** The burn as people price work, by the hour (the toolkit's `formatRatePerHour`, from USD a minute). */
export function perHour(perMinute: number | undefined): string {
  if (perMinute === undefined) return '—/hr';
  const hour = perMinute * 60;
  if (hour >= 10) return `$${Math.round(hour)}/hr`;
  if (hour >= 1) return `$${hour.toFixed(1)}/hr`;
  if (hour <= 0) return '$0/hr';
  return `${money(hour)}/hr`;
}

/** An axis tick, as short as the step allows. */
export function axisMoney(value: number, step: number): string {
  if (value === 0) return '$0';
  if (step >= 1) return `$${Math.round(value).toLocaleString('en-US')}`;
  if (step >= 0.1) return `$${value.toFixed(1)}`;
  if (step >= 0.01) return `$${value.toFixed(2)}`;
  return `$${value.toFixed(3)}`;
}

/** Below this a working agent's burn is said as how long it has worked. */
const BURN_FLOOR_PER_MIN = 0.0005;

/**
 * What a row says where the held view printed its task: the line under its
 * name, by the toolkit's one rule (M4's `detailLine`: the wait when blocked,
 * else the reply, else the status; a peer leads with its desktop), its first
 * line, unless it only repeats the row's name, its project or the bare status the row's state
 * words already print: then nothing, and the row falls back to its model, as
 * the held view's did. The task itself is no model fact: the held view read
 * the terminal's title, and a title crossing devices is a sync-plane change
 * (M178).
 */
export function taskOf(agent: AgentView): string {
  const line = detailLine(agent)
    .split('\n')[0]!
    .replace(/^[^\p{L}\p{N}~/.]+/u, '')
    .trim();
  return line && line !== rowName(agent) && line !== projectName(agent) && line !== agent.status ? line : '';
}

/** The run in words: its model (or its provider), then its branch. */
export function runOf(agent: AgentView): string {
  return [agent.model ?? agent.provider?.label, agent.project.branch].filter(Boolean).join(' · ');
}

/**
 * The model the tooltip names and a row with no task falls back to: the run's model (or its provider), then, where
 * the session's title is the row's name, the project it works in (`titledProject`), then its branch.
 */
export function modelOf(agent: AgentView): string {
  return [agent.model ?? agent.provider?.label, titledProject(agent), agent.project.branch].filter(Boolean).join(' · ');
}

export interface SpendName {
  /** Its name, as the swarm names a body (`rowName`): a host's mark, else the session's own title, else its project. */
  readonly name: string;
  /** The one-line form: the name, and what tells rows of one name apart. */
  readonly one: string;
  /** The one-line form as a screen reader hears it: a host's spoken words, and after a title the project it works in. */
  readonly spoken: string;
  /** The project a titled row works in (`titledProject`), where the name does not already say it; else empty. */
  readonly place: string;
  readonly task: string;
  readonly model: string;
  /** The run alone, for a screen reader after `spoken`: the model (or the provider) and the branch. */
  readonly run: string;
}

const firstWords = (text: string, count: number): string => text.split(/\s+/).slice(0, count).join(' ');

/**
 * The names rows go by, by the toolkit's one rule (`rowName`): a session is named by what it is about once it says
 * so, and by where it works until then. Where two share a name the one-line form adds what tells them apart: their
 * agent when it differs, else the first words of their task; the two-line form puts the task on the second line
 * (review must-fix 1).
 */
export function spendNames(agents: readonly AgentView[]): Map<string, SpendName> {
  const out = new Map<string, SpendName>();
  for (const agent of agents) {
    const task = taskOf(agent);
    const name = rowName(agent);
    const siblings = agents.filter((other) => other !== agent && rowName(other) === name);
    const provider = agent.provider?.id ?? '';
    const sameProvider = siblings.some((other) => (other.provider?.id ?? '') === provider);
    const apart = siblings.length ? (sameProvider || !provider ? firstWords(task, 2) || agent.id : provider) : '';
    const one = apart ? `${name} · ${apart}` : name;
    const heard = rowSpoken(agent);
    const spoken = apart ? `${heard} · ${apart}` : heard;
    out.set(agent.id, {
      name,
      one,
      spoken,
      place: titledProject(agent) ?? '',
      task,
      model: modelOf(agent),
      run: runOf(agent),
    });
  }
  return out;
}

/** What the hero's figure is, over the window drawn: an estimate at API prices, never a bill. */
const heroWhat = (span: MonitorSpendSpan): string =>
  `${span === '10m' ? 'since each agent started' : SPAN_WORDS[span].when}, at API prices`;

/** The room a narrow hero leaves its caption beside the total and the burn, and how the caption's words measure. */
export interface HeroRoom {
  /** Px from the burn (and the gap after it) to where the caption must stop. */
  readonly width: number;
  readonly measure: (text: string) => number;
}

/**
 * The narrow hero's one line as spend.css lays it out (the sheet is the authority; test/spend-sheet.test.ts holds the
 * two together): the number's face and the burn's, the gap between them (`.is-compact`) and the one before the
 * caption (its cap's), the caption's words' face, and how far the list's words sit inside their column (its header's
 * padding), where the caption stops.
 */
export const NARROW_HERO = Object.freeze({
  figureFace: '300 20px',
  gapPx: 10,
  rateFace: '550 13px',
  capGapPx: 8,
  wordsFace: '400 12px',
  listInsetPx: 10,
});

/**
 * The face spend.css sets the chart's caption in (item 291 · 3b; the sheet is the authority, test/spend-sheet.test.ts
 * holds the two together), which the view measures its long words in. Where they would overrun the plot, as on a
 * phone, the short words stand in their place.
 */
export const COLCAP = Object.freeze({ face: '600 10px', trackingEm: 0.07 });

/** The tag's face and the padding at each of its ends, which the view measures its words in; the sheet's too. */
export const TAG = Object.freeze({ face: '650 12px', padPx: 8 });

/** Each window in words: on the choice, after "spent", and alone. */
export const SPAN_WORDS: Readonly<
  Record<MonitorSpendSpan, { readonly choice: string; readonly when: string; readonly short: string }>
> = {
  '10m': { choice: '10m', when: 'in the last 10 minutes', short: 'Last 10 minutes' },
  '1h': { choice: '1h', when: 'in the last hour', short: 'Last hour' },
  today: { choice: 'Today', when: 'today', short: 'Today' },
  '7d': { choice: '7d', when: 'in the last 7 days', short: 'Last 7 days' },
};

/** The caption's words for the window drawn; an answer cut short says how many sessions are in it. */
export function captionWords(span: MonitorSpendSpan, lent: MonitorSpend | undefined): { long: string; short: string } {
  const { when, short } = SPAN_WORDS[span];
  const long = `Spent ${when}`;
  if (!lent?.truncated) return { long, short };
  const top = `top ${lent.sessions.length}`;
  return { long: `${long} · ${top} sessions`, short: `${short} · ${top}` };
}

/** A session no row holds, by the rows' own rule: its title, else where it works, else its agent. */
export const otherName = (session: SpendLineView): string => session.title || session.project?.name || session.provider;

/** The same session as the list names it: where it worked, then what it was about. */
export function otherRowName({ title = '', project, provider }: SpendLineView): SpendName {
  const name = project?.name || provider;
  const model = project?.name ? provider : '';
  return { name, one: title ? `${name} · ${title}` : name, spoken: name, place: '', task: title, model, run: provider };
}

/** The weekdays as the person's language shortens them, Sunday first. Made once: a week's list says hundreds. */
const WEEKDAYS = Array.from({ length: 7 }, (_, day) =>
  new Date(2023, 0, 1 + day).toLocaleDateString(undefined, { weekday: 'short' }),
);

/** A week's moment: its day alone where a small stage has no room for more, and its day and the clock. */
export const formatWeekday = (ms: number): string => WEEKDAYS[new Date(ms).getDay()]!;
export const formatDayClock = (ms: number): string => `${formatWeekday(ms)} ${formatClock(ms)}`;

/** A midnight on a week's axis, as the timeline prints one. */
export const formatDay = (ms: number): string =>
  new Date(ms).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric' }).toUpperCase();

/** What the hero's caption is made of. */
export interface HeroCaptionFacts {
  /** The window drawn: the last ten minutes unless said, whose figure is each run's total. */
  readonly span?: MonitorSpendSpan | undefined;
  /** The agents no price reaches that had started by the moment: one not yet running is not missing. */
  readonly missing: readonly { readonly id: string }[];
  readonly names: ReadonlyMap<string, SpendName>;
  /** Too narrow for the whole caption (the view's `Geometry.narrow`): the room its short form is cut to. */
  readonly narrow?: HeroRoom | undefined;
}

/**
 * The caption beside the hero's total and burn: what the figure is, then who it leaves out, the one by name, several
 * by how many (SV review must-fix 3: the `+` says the figure is a floor, these words who it does not count, SV-D5).
 *
 * A narrow stage keeps only who it leaves out, in short (rv-godview-honesty (2), B', ruled 2026-11-06), cut at a word
 * to its room as a row's words are: the one by name while a word of the name fits, else how many in the rows' own
 * "no price", the count never cut. While anyone is left out it is never empty, even where the count and its ellipsis
 * do not fit; with nobody left out a narrow stage says nothing.
 */
export function heroCaption({ span = '10m', missing, names, narrow }: HeroCaptionFacts): string | undefined {
  if (missing.length === 0) return narrow ? undefined : heroWhat(span);
  const name = missing.length === 1 ? names.get(missing[0]!.id)!.one : undefined;
  if (!narrow) return `${heroWhat(span)} · not counting ${name ?? `${missing.length} agents with no price`}`;
  if (name) {
    const named = fitWords(`not counting ${name}`, narrow.width, narrow.measure);
    // A word of the name fits: a cut at "not counting…" would say nobody.
    if (named.startsWith('not counting ')) return named;
  }
  return fitWords(`${missing.length} with no price`, narrow.width, narrow.measure) || `${missing.length}…`;
}

/** Text fitted to a width at a word boundary, so a cut never lands mid-word. */
export function fitWords(text: string, max: number, measure: (text: string) => number): string {
  if (!text || max <= 0) return '';
  if (measure(text) <= max) return text;
  let out = '';
  for (const word of text.split(' ')) {
    const next = out ? `${out} ${word}` : word;
    if (measure(`${next}…`) > max) break;
    out = next;
  }
  return out ? `${out}…` : '';
}

export type SpendStateKey = 'before' | 'working' | 'blocked' | 'unseen' | 'idle' | 'unknown' | 'ended';
export type SpendGlyph = 'question' | 'failure' | 'permission' | 'reply';

export interface SpendState {
  readonly key: SpendStateKey;
  /** When this state began (for `before`, when it will; for `ended`, when its spend did). */
  readonly sinceMs: number;
  readonly glyph?: SpendGlyph | undefined;
  /** What it waits on, for the tooltip. */
  readonly words?: string | undefined;
}

/** What a row needs for its state: the live row, and when it was born. */
export interface SpendStateRow {
  readonly agent: AgentView;
  readonly bornMs: number;
}

const glyphOf = (kind: string | undefined): SpendGlyph =>
  kind === 'question' ? 'question' : kind === 'failure' ? 'failure' : 'permission';

/**
 * What a row was doing at `t`, as far as the live row says. Before it was
 * born it is not yet anything: it says when it starts (round 2, SV-D15). From
 * the moment its current state began (`statusSince`) it is that state, a reply
 * nobody opened being `unseen`. Earlier than that the row does not say, and
 * the view keeps no record (runtime only): `unknown`.
 */
export function spendStateAt(row: SpendStateRow, t: number, nowMs: number): SpendState {
  if (t < row.bornMs) return { key: 'before', sinceMs: row.bornMs };
  const statusSince = row.agent.statusSince;
  const sinceMs = Number.isFinite(statusSince) ? Math.max(row.bornMs, Math.min(statusSince, nowMs)) : row.bornMs;
  if (t < sinceMs && t < nowMs - 1000) return { key: 'unknown', sinceMs: t };
  const status = row.agent.status === 'idle' && row.agent.unread ? 'unseen' : row.agent.status;
  if (status === 'blocked') {
    const wait = row.agent.wait;
    return { key: 'blocked', sinceMs, glyph: glyphOf(wait?.kind), words: wait?.detail };
  }
  if (status === 'unseen') return { key: 'unseen', sinceMs, glyph: 'reply' };
  return { key: status, sinceMs };
}

export type SpendTone = 'live' | 'attention' | 'info' | 'muted';

/**
 * The burn a row prints at a moment, per minute: a working row's, or — before
 * its current state began, which the row does not say — what the buckets show
 * it spending then. Undefined when its words say something else, or the burn
 * is too small to print. The hero adds exactly these (review must-fix 2).
 */
export function printedBurn(state: SpendState, perMinute: number | undefined): number | undefined {
  if (state.key !== 'working' && state.key !== 'unknown') return undefined;
  return perMinute !== undefined && perMinute > BURN_FLOOR_PER_MIN ? perMinute : undefined;
}

/**
 * A state's words for line 2 (or the money slot, for `before` in the one-line form), and their tone (§2.5). `clock`
 * prints when a row not yet begun starts, and when one no row holds last spent.
 */
export function stateWords(
  state: SpendState,
  t: number,
  perMinute: number | undefined,
  clock: (ms: number) => string = formatClock,
): { text: string; tone: SpendTone } {
  const since = formatShort(t - state.sinceMs);
  const burn = printedBurn(state, perMinute);
  switch (state.key) {
    case 'before':
      return { text: `starts ${clock(state.sinceMs)}`, tone: 'muted' };
    case 'ended':
      return { text: `until ${clock(state.sinceMs)}`, tone: 'muted' };
    case 'blocked':
      return { text: `waiting · ${since}`, tone: 'attention' };
    case 'unseen':
      return { text: `reply unseen · ${since}`, tone: 'info' };
    case 'idle':
      return { text: `idle · ${since}`, tone: 'muted' };
    case 'working':
      return { text: burn !== undefined ? perHour(burn) : `working · ${since}`, tone: 'live' };
    default:
      // Before its current state began: what it was doing nobody kept, what it was spending its buckets say.
      return burn !== undefined ? { text: perHour(burn), tone: 'live' } : { text: '', tone: 'muted' };
  }
}

/** A started row whose money then nobody recorded: another desktop's row carries its total, never its buckets. */
export const NOT_RECORDED: { readonly text: string; readonly tone: SpendTone } = {
  text: 'not recorded',
  tone: 'muted',
};

/** A row that waits on the person: it never folds out of sight (SV-D19 docks it). */
export const waits = (state: SpendState): boolean => state.key === 'blocked' || state.key === 'unseen';
