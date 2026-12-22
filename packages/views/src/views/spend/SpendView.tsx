import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
} from 'react';
import type { AgentView, MonitorSpendSpan, StageGeometry } from '@vibefield/puppeteer-view-sdk';
import type { ReactMonitorViewProps } from '@vibefield/puppeteer-view-sdk/react';
import {
  createMotionLoop,
  formatClock,
  keyLegend,
  motionAllowed,
  sizeCanvas,
  spendSince,
  themeMotion,
  type MotionLoop,
} from '@vibefield/puppeteer-view-sdk/toolkit';
import { liftedFill, siblingIndex, siblingTone } from './spend-ink.js';
import { fitList, listOrder, moreWords } from './spend-list.js';
import {
  css,
  distanceTo,
  paintSpend,
  resolveSpendInks,
  sceneMoves,
  type Rgba,
  type SceneHead,
  type SceneLine,
  type SpendInks,
  type SpendScene,
} from './spend-paint.js';
import { easeTop, heldIn, momentIn, moneyScale, moneyTicks, timeTicks, type SpendWindow } from './spend-scale.js';
import { normalizeSpendParameters } from './spend-parameters.js';
import {
  burnNow,
  rateAt,
  spendAt,
  spendMeters,
  spentAt,
  spentPoints,
  valueAt,
  type SpendCurve,
  type SpendLine,
  type SpendOther,
} from './spend-series.js';
import {
  axisMoney,
  captionWords,
  COLCAP,
  est,
  fitWords,
  formatDay,
  formatDayClock,
  formatWeekday,
  heroCaption,
  money,
  NARROW_HERO,
  NOT_RECORDED,
  otherName,
  otherRowName,
  perHour,
  printedBurn,
  SPAN_WORDS,
  spendNames,
  TAG,
  spendStateAt,
  stateWords,
  waits,
  type HeroRoom,
  type SpendGlyph,
  type SpendName,
  type SpendState,
  type SpendTone,
} from './spend-words.js';

// The spend view — "Where the Money Went" (SV, design B · Watchlist with its
// round-2 refinements, `draft/godview-spend/` §B′). The chart is a window that
// always ends at now, and each priced agent's line is what it spent in it, in
// its project's colour — from $0 where the window begins for it, its head at
// what it has spent since. A watchlist beside the chart names every agent's
// line in words, most spent first, each with its run's TOTAL, so the two
// figures never read as one. It keeps nothing across models but its own UI
// state, and persists nothing.
//
// The window is the rows' own last ten minutes. Where a host lends its record
// (`capabilities.spend`) a choice under the chart's caption also offers the
// last hour, today and the last seven days, and the sessions no row holds are
// lines too: faint, capped where they end, and named where they are pointed at.
// Over a longer window the list is the chart's lines, theirs too, each with what
// it spent there, so its rows add up to the hero.
//
// An SDK view (MV-7): it reads its input alone — the model's rows and the
// backend's `MonitorCost` on each (`spend-series.ts`), the theme, the stage, its
// parameters — and calls `commands.select`.
//
// Pointing at the chart reads a moment: the list, the hero and the header all
// say what was spent by then, rows not yet started fade and say when they
// start, and the chart past the moment fades (SV-D15…D17). A click on empty
// chart sets the moment (SV-D18); waiting rows the scroll leaves out dock at
// the list's foot (SV-D19).
//
// React lays out the DOM (the hero, the axes, the rows) from the view's state;
// the canvas is painted after each render, and the toolkit's loop repaints it
// only while a waiting head's wave moves: with nothing waving it asks for no
// frame. Still (animations off, or motion reduced) no frame loop runs (MV-W4):
// nothing waves, eases or glides. Out of sight (`theme.hidden`) it rests: no
// clock, no paint, no frame; the render that shows it again paints once, at now.

/** A line within this many px of the pointer is the one pointed at; further, the click sets the moment. */
const REACH_PX = 16;
/** Under this height the rows go to one line of 30 px (the terminals are up). */
const COMPACT_BELOW = 418;
/** On a plot narrower than this the choice of window and the Now pill do not fit side by side. */
const CHOICE_AND_NOW = 260;
/** A name on the tag is cut at a word to this many px. */
const TAG_NAME_PX = 200;
const GREY: Rgba = [0.5, 0.5, 0.5, 1];

interface Size {
  readonly width: number;
  readonly height: number;
}

/** The view's layout at a size: the plot and the list column (the lab presses the plot through it). */
export interface Geometry {
  width: number;
  height: number;
  compact: boolean;
  /**
   * Too narrow for the hero's whole caption: it keeps the number, the burn and who the total leaves out, cut to the
   * room beside them (`heroRoom`).
   */
  narrow: boolean;
  /** The plot. */
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  /** The list column. */
  lx0: number;
  listW: number;
  ly0: number;
  ly1: number;
  rowH: number;
  axisY: number;
}

export function geometryFor(width: number, height: number): Geometry {
  const compact = height < COMPACT_BELOW;
  const narrow = width < 640;
  const margin = width < 640 ? 12 : 24;
  const listW = width >= 960 ? 316 : Math.round(Math.min(316, Math.max(168, width * 0.34)));
  const lx0 = width - margin - listW;
  const x1 = Math.max(margin + 40, lx0 - (width < 640 ? 44 : 52));
  const y0 = compact ? 48 : 80;
  const y1 = Math.max(y0 + 40, height - 26);
  return {
    width,
    height,
    compact,
    narrow,
    x0: margin,
    x1,
    y0,
    y1,
    lx0,
    listW,
    ly0: 12,
    ly1: height - 4,
    rowH: compact ? 30 : 54,
    axisY: y1 + 6,
  };
}

/** The view's own box: the stage past the chrome it clears on the left and above (MV-D19, M58). */
const stageBox = (stage: StageGeometry): Size => ({
  width: Math.max(0, stage.width - stage.insets.left),
  height: Math.max(0, stage.height - stage.insets.top),
});

/** Where a line ends: an agent's at now, a session's no row holds where its spend did. */
const endOf = (line: SpendCurve): number => line.points[line.points.length - 1]!.t;

/** Return on the view's own buttons (a window, the Now pill) is their click; on a row, or the root, it opens the agent. */
const ownsReturn = (target: Element): boolean =>
  target.matches('.vf-monitor-spend-spans button, .vf-monitor-spend-back');

const setProperty = (element: HTMLElement | null, key: string, value: string): void => {
  if (element && element.style.getPropertyValue(key) !== value) element.style.setProperty(key, value);
};

/** Text widths for fitting a task at a word. */
type TextMeasure = (text: string, font: string) => number;

/** Where nothing can measure: an average glyph. */
const averageGlyph: TextMeasure = (text) => text.length * 6.4;

/** A 2D canvas's advance widths, the canvas made detached from the root's own document (MV-W2); none where none draws. */
function canvasMeasure(within: Element): TextMeasure | undefined {
  let context: CanvasRenderingContext2D | null = null;
  try {
    context = within.ownerDocument.createElement('canvas').getContext('2d');
  } catch {
    // no document, or none that draws
  }
  if (!context) return undefined;
  const ctx = context;
  return (text, font) => {
    ctx.font = font;
    return ctx.measureText(text).width;
  };
}

/**
 * The room a narrow hero leaves its caption. Its one line runs from the plot's left edge to the list's column, less
 * the list's inset, and the number and the burn come first, each measured in its face as spend.css sets it at narrow
 * (the sheet's sizes are the authority; these follow it): the number light at 20 px, the burn 550 at 13 px, the
 * caption's words 400 at 12 px. The canvas leaves out the number's tracking and the tabular figures, as the rows' fit
 * leaves out theirs.
 */
function heroRoom(g: Geometry, figure: string, rate: string, font: string, measure: TextMeasure): HeroRoom {
  const { figureFace, gapPx, rateFace, capGapPx, wordsFace, listInsetPx } = NARROW_HERO;
  const before = measure(figure, `${figureFace} ${font}`) + gapPx + measure(rate, `${rateFace} ${font}`) + capGapPx;
  return { width: g.lx0 - listInsetPx - g.x0 - before, measure: (text) => measure(text, `${wordsFace} ${font}`) };
}

/**
 * The chart's caption's words (item 291 · 3b): the long words wherever they fit the plot, the short ones where they
 * would overrun it, as on a phone. The long words are measured as `heroRoom` measures, in the caption's face as
 * spend.css sets it, in caps and with its tracking added (the canvas leaves both out).
 */
function colcapWords(
  { long, short }: { long: string; short: string },
  g: Geometry,
  font: string,
  measure: TextMeasure,
): string {
  const { face, trackingEm } = COLCAP;
  const sizePx = Number.parseFloat(face.split(' ')[1] ?? '0');
  const width = measure(long.toUpperCase(), `${face} ${font}`) + long.length * trackingEm * sizePx;
  return width > g.x1 - g.x0 ? short : long;
}

// The glyphs (DESIGN §13 Instrument construction: 24 box, one 2-unit stroke, round caps).
const GLYPH_PATHS: Record<SpendGlyph, ReactElement> = {
  question: (
    <>
      <path d="M9 9.5a3 3 0 1 1 4.2 2.7c-.8.4-1.2 1-1.2 1.8v.5" />
      <circle className="is-dot" cx="12" cy="17.75" r="1.35" />
    </>
  ),
  failure: (
    <>
      <path d="M12 5v9" />
      <circle className="is-dot" cx="12" cy="18" r="1.35" />
    </>
  ),
  permission: <path d="M8 4.5a3.5 3.5 0 1 1 0 7 3.5 3.5 0 0 1 0-7ZM10.5 10.5 19 19M15.5 15.5l2-2M13 13l2-2" />,
  reply: <path d="M20 14a2 2 0 0 1-2 2H9l-4.5 3.5V6a2 2 0 0 1 2-2h11.5a2 2 0 0 1 2 2Z" />,
};

function Glyph({ glyph }: { glyph: SpendGlyph }) {
  return (
    <svg className="vf-monitor-spend-glyph" viewBox="0 0 24 24" aria-hidden="true">
      {GLYPH_PATHS[glyph]}
    </svg>
  );
}

/** Another desktop's agent: a desktop's line mark, its name in the title (the facet carries no OS to draw). */
function PeerMark({ name }: { name: string }) {
  return (
    <svg className="vf-monitor-spend-peer" viewBox="0 0 24 24" role="img" aria-label={`on ${name}`}>
      <title>{`On ${name}`}</title>
      <path d="M4.5 5h15a1.5 1.5 0 0 1 1.5 1.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 15.5v-9A1.5 1.5 0 0 1 4.5 5ZM9 20.5h6M12 17v3.5" />
    </svg>
  );
}

/**
 * The key that lets go of a set moment. The manifest declares it, the view's root hears it, and the Now pill, which
 * does the same, prints its legend under the mark from the toolkit's one table (M177 ruling 4, M181).
 */
export const NOW_KEY = 'End';

function NowMark() {
  return (
    <svg className="vf-monitor-spend-now-mark" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M4 12h10.5M11 8.5l3.5 3.5-3.5 3.5M19.5 4.5v15" />
    </svg>
  );
}

/** One row's words at the moment, as the row-spec table says them (design page §row). */
interface RowModel {
  id: string;
  /** Absent: a session no row holds. There is nothing to open. */
  agent?: AgentView | undefined;
  name: SpendName;
  colour: string;
  state: SpendState;
  value: number | undefined;
  partial: boolean;
  status: { text: string; tone: SpendTone };
  /** The burn its words print, a minute: the hero adds exactly these. */
  burn: number | undefined;
  /** Started, but what it had spent then nobody recorded: another desktop's row carries a total, no buckets. */
  unrecorded: boolean;
  /** Why it has no figure at all over the window drawn, so its row is at the foot. */
  gap?: 'no price' | 'not recorded' | undefined;
}

interface Pointer {
  /** The pointer's moment over the chart, and the line within reach. */
  t: number;
  near: string | null;
}

export function SpendView({ input, commands }: ReactMonitorViewProps): ReactElement {
  const { model, parameters, theme, stage } = input;
  const settings = useMemo(() => normalizeSpendParameters(parameters), [parameters]);
  // The host's animations switch, the person's reduced-motion preference and the stage out of sight: any one stills
  // the view. Out of sight it rests as well: no clock and no paint.
  const motion = motionAllowed(theme);
  const { hidden } = themeMotion(theme);
  const rootRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  /** The root's own size once laid out; until then (and wherever nothing lays out) the stage's. */
  const [measured, setMeasured] = useState<Size | null>(null);
  const size = measured ?? stageBox(stage);
  const [nowMs, setNowMs] = useState(() => Date.now());
  // The clock rests out of sight (below). The render that shows the stage again takes the time first, so the one paint
  // it makes is of now, never of the moment the stage left sight.
  const [clockHidden, setClockHidden] = useState(hidden);
  if (clockHidden !== hidden) {
    setClockHidden(hidden);
    if (!hidden) setNowMs(Date.now());
  }
  const [pointer, setPointer] = useState<Pointer | null>(null);
  /** The moment a click set (SV-D18); it stays while the pointer crosses to the list, until the window passes it. */
  const [held, setHeld] = useState<number | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  const [focus, setFocus] = useState<string | null>(null);
  /** The order the list showed when the pointer came onto it: rows never move under the pointer (SV-D12). */
  const [listHeld, setListHeld] = useState<string[] | null>(null);
  const [listOffset, setListOffset] = useState(0);
  const [yShown, setYShown] = useState<number | null>(null);
  /**
   * The window chosen, and the one drawn: the rows hold the last ten minutes, and a longer one is drawn once the host
   * has answered it, so the caption always names the window on the chart.
   */
  const [choice, setChoice] = useState<MonitorSpendSpan>('10m');
  const lent = input.capabilities.spend;
  const drawn = choice === '10m' ? '10m' : (lent?.span ?? '10m');
  const record = lent?.span === drawn ? lent : undefined;
  /** A longer window than the rows hold, as its host lent it. */
  const longer = drawn === '10m' ? undefined : record;
  // Another window is another chart: its scale stands at once, never easing from the last one's.
  const [scaledFor, setScaledFor] = useState(drawn);
  if (scaledFor !== drawn) {
    setScaledFor(drawn);
    setYShown(null);
    setListOffset(0);
  }
  const [inks, setInks] = useState<SpendInks | null>(null);
  /** The family the canvas measures words in: the root's own (the skin's sans, M178) once it is laid out. */
  const [font, setFont] = useState('sans-serif');
  const [measure, setMeasure] = useState<TextMeasure>(() => averageGlyph);
  const motionRef = useRef(motion);
  motionRef.current = motion;
  const sceneRef = useRef<SpendScene | null>(null);

  // ───────────────────────────── the world now
  // Once per published model: a row the model kept keeps its meter (MV-D21, M64); only the head moves with the clock.
  const meters = useMemo(() => spendMeters(model.agents, record), [model.agents, record]);
  const set = useMemo(() => spendAt(meters, nowMs), [meters, nowMs]);
  const dark = inks?.dark ?? false;
  const colours = useMemo(() => {
    const sib = siblingIndex(
      meters.lines.map((line) => ({ id: line.id, project: line.agent.project.name, bornMs: line.bornMs })),
    );
    const out = new Map<string, { ink: Rgba; fill: string }>();
    for (const line of meters.lines) {
      const base = inks?.project(line.agent.colour) ?? GREY;
      const n = sib.get(line.id) ?? 0;
      out.set(line.id, { ink: siblingTone(base, n, dark), fill: liftedFill(base, n) });
    }
    for (const other of meters.others) {
      const base = inks?.project(other.session.colour) ?? GREY;
      out.set(other.id, { ink: base, fill: liftedFill(base, 0) });
    }
    return out;
  }, [meters, inks, dark]);
  const names = useMemo(
    () => spendNames([...meters.lines.map((line) => line.agent), ...meters.unpriced.map((row) => row.agent)]),
    [meters],
  );

  const g = geometryFor(size.width, size.height);
  const span: SpendWindow = { ta: spendSince(drawn, nowMs), tb: nowMs };
  const { ta, tb } = span;
  const pinned = heldIn(held, span);
  const crossT = pinned ?? pointer?.t ?? null;
  const tCross = crossT === null ? null : momentIn(crossT, span);
  const tView = tCross ?? tb;
  const xOf = (t: number): number => g.x0 + ((t - ta) / (tb - ta)) * (g.x1 - g.x0);
  // A week's moments say their day: with the clock on the chart, and alone in the words of a small stage, whose names
  // it would leave no room.
  const clock = drawn === '7d' ? formatDayClock : formatClock;
  const listClock = drawn === '7d' && (g.compact || g.narrow) ? formatWeekday : clock;

  const { lines, unpriced, others } = set;

  // What the list ranks: each agent's run by its total; over a longer window every line on the chart, by what it spent
  // there. Most spent first, still while the pointer is on the list, now's order while scrubbing.
  const listed = longer ? [...lines.filter((line) => line.recorded), ...others] : lines;
  const ranked = listOrder(
    listed.map((line) => ({ id: line.id, value: longer ? spentAt(line, ta, tb)! : line.total, bornMs: line.bornMs })),
    { held: listHeld },
  );
  const byId = new Map(lines.map((line) => [line.id, line]));

  // The scale: from $0 to a round number above the most spent in the window, eased so a new high never jumps.
  const target = moneyScale(Math.max(0, ...[...lines, ...others].map((line) => spentAt(line, ta, tb) ?? 0)), g.compact);
  const yMax = yShown ?? target.max;
  const yOf = (value: number): number => g.y1 - (value / Math.max(1e-9, yMax)) * (g.y1 - g.y0);

  // ───────────────────────────── each row at the moment
  const agentRow = (line: SpendLine): RowModel => {
    const state = spendStateAt(line, tView, nowMs);
    const before = state.key === 'before';
    const value = before ? undefined : longer ? spentAt(line, ta, tView) : valueAt(line, tView);
    const gap = longer && !line.recorded ? 'not recorded' : undefined;
    // Started, and still no figure: a row with a total alone, at any moment but now.
    const unrecorded = !gap && !before && value === undefined;
    const rate = tCross === null ? burnNow(line.agent, nowMs) : rateAt(line, tView);
    const colour = colours.get(line.id);
    return {
      id: line.id,
      agent: line.agent,
      name: names.get(line.id)!,
      colour: colour ? css(colour.ink) : 'currentColor',
      state,
      value,
      partial: line.partial,
      status: unrecorded ? NOT_RECORDED : stateWords(state, tView, rate, listClock),
      burn: printedBurn(state, rate),
      unrecorded,
      gap,
    };
  };
  /** A session no row holds: its steps say what it spent when, and nobody says more. */
  const sessionRow = (other: SpendOther): RowModel => {
    const end = endOf(other);
    const state: SpendState =
      tView < other.bornMs
        ? { key: 'before', sinceMs: other.bornMs }
        : tView < end
          ? { key: 'unknown', sinceMs: tView }
          : { key: 'ended', sinceMs: end };
    const rate = rateAt(other, tView);
    return {
      id: other.id,
      name: otherRowName(other.session),
      colour: css(colours.get(other.id)!.ink),
      state,
      value: spentAt(other, ta, tView),
      partial: other.partial,
      // Its last step may not be over: it may well still run, in a terminal of its own.
      status: stateWords(state, tView, rate, (t) => (t < nowMs ? listClock(t) : 'now')),
      burn: printedBurn(state, rate),
      unrecorded: false,
    };
  };
  const unpricedRows: RowModel[] = unpriced.map((row) => {
    const state = spendStateAt(row, tView, nowMs);
    return {
      id: row.id,
      agent: row.agent,
      name: names.get(row.id)!,
      colour: 'currentColor',
      state,
      value: undefined,
      partial: false,
      status:
        state.key === 'working' ? { text: 'working', tone: 'live' } : stateWords(state, tView, undefined, listClock),
      burn: undefined,
      unrecorded: false,
      gap: 'no price',
    };
  });
  // The rows with no figure over the window stand at the foot. In a longer window's list they take a third of it at
  // most, so the sessions that spent keep the rest: what is over ends the sequence.
  const listTop = g.ly0 + (g.compact ? 14 : 26);
  const lacking = longer ? [...lines.filter((line) => !line.recorded).map(agentRow), ...unpricedRows] : unpricedRows;
  const most = longer ? Math.max(1, Math.floor((g.ly1 - listTop) / g.rowH / 3)) : lacking.length;
  const foot = lacking.slice(-most);
  const curves = new Map(listed.map((line) => [line.id, line]));
  const rows = ranked
    .map((id) => curves.get(id)!)
    .map((line) => ('agent' in line ? agentRow(line) : sessionRow(line)))
    .concat(lacking.slice(0, -most));
  const order = rows.map((row) => row.id);

  // The hero: what the rows had spent by the moment, a plus when some went unpriced or nobody recorded it, and the
  // burn — exactly the sum of the rates they print (review must-fix 2). The agents nothing prices are named beside it;
  // a session no row holds is not.
  const unsaid = longer?.sessions.some(({ id, coverage }) => coverage === 'unavailable' && !names.has(id ?? ''));
  let spent = 0;
  let partial = longer?.truncated === true || unsaid === true;
  let perMinute = 0;
  for (const row of [...rows, ...foot]) {
    if (row.state.key === 'before') continue;
    if (row.value === undefined ? row.gap !== 'no price' : row.partial && (longer || row.value > 0)) partial = true;
    spent += row.value ?? 0;
    perMinute += row.burn ?? 0;
  }
  const heroFigure = `~${money(spent)}${partial ? '+' : ''}`;
  // At a moment the burn says by when and how fast. The moment's chip and "by" already say it is past, so it says no
  // "then" (item 291 · 1, James's A; at any moment, held or pointed: Q1 as leant).
  const heroRate = tCross !== null ? `by ${listClock(tCross)} · ${perHour(perMinute)}` : `${perHour(perMinute)} now`;
  // Its caption: what the figure is, and who it leaves out, the unpriced that had started by the moment (one not yet
  // running is not missing). A narrow stage keeps only who, cut to the room the number and the burn leave it; with
  // nobody left out it has no caption.
  // The chart's caption: the long words where they fit the plot, the short where they would overrun it (291 · 3b).
  const colcap = colcapWords(captionWords(drawn, record), g, font, measure);
  const missing = unpriced.filter((row) => row.bornMs <= tView);
  const heroWhat = heroCaption({
    span: drawn,
    missing,
    names,
    narrow: g.narrow ? heroRoom(g, heroFigure, heroRate, font, measure) : undefined,
  });

  // The header: how many had started by the moment, and what the money column means.
  const all = rows.length + foot.length;
  const started = [...rows, ...foot].filter((row) => row.state.key !== 'before').length;
  // The compact form's slim header says only what it must: who had started while some had not, and "Total". At a
  // moment it says the same, so "Total by <clock>" stands whole (item 291 · 2, James's A; at any moment, held or
  // pointed: Q1 as leant).
  const headA = started < all ? `${started} of ${all} started` : g.compact || tCross !== null ? '' : 'By spend';
  // The list's money is each run's total beside the chart's ten minutes, and what each spent over a longer window: the
  // header says which.
  const headB =
    tCross !== null
      ? `${longer ? 'Spent' : 'Total'} by ${listClock(tCross)}`
      : longer
        ? SPAN_WORDS[drawn].short
        : 'Total';

  // The list: its header (26 px, or one slim 14 px line in the compact form, taken out of the rows' room), whole
  // rows, a "more" row, waiting rows docked at the foot.
  const room = g.ly1 - listTop - foot.length * g.rowH - (foot.length ? 6 : 0);
  const cap = Math.max(1, Math.floor(room / g.rowH));
  const waiting = new Map(rows.filter((row) => waits(row.state)).map((row) => [row.id, row.state.sinceMs]));
  const fit = fitList(order, cap, listOffset, waiting);
  const dockIndex = new Map(fit.docked.map((id, index) => [id, index]));
  const shownRows = fit.more ? cap : rows.length;

  // ───────────────────────────── the canvas's scene
  // Another window may lack the line or the row last pointed at.
  const hot = [...rows, ...foot, ...others].some((each) => each.id === hover) ? hover : null;
  // The sessions no row holds lie under the agents' lines.
  const sceneLine = (line: SpendCurve, ended: boolean): SceneLine => ({
    id: line.id,
    colour: colours.get(line.id)?.ink ?? GREY,
    points: spentPoints(line, ta, tb).map((point) => [xOf(point.t), yOf(point.v)] as const),
    ended,
  });
  const sceneLines = [...others.map((other) => sceneLine(other, true)), ...lines.map((line) => sceneLine(line, false))];
  // Every head is at now, on what its run spent in the window; a row with a total alone has neither line nor head.
  const heads: SceneHead[] = lines.flatMap((line) => {
    const spent = spentAt(line, ta, tb);
    if (spent === undefined) return [];
    const colour = colours.get(line.id)?.ink ?? GREY;
    return [{ id: line.id, x: xOf(tb), y: yOf(spent), colour, key: spendStateAt(line, tb, nowMs).key }];
  });
  const hotOther = hot === null ? undefined : others.find((other) => other.id === hot);
  const hotLine = hotOther ?? (hot === null ? undefined : byId.get(hot));
  const startsLater = hotLine !== undefined && tCross !== null && tCross < hotLine.bornMs;
  const scene: SpendScene = {
    width: g.width,
    height: g.height,
    ratio: 1,
    x0: g.x0,
    x1: g.x1,
    y0: g.y0,
    y1: g.y1,
    weight: settings.weight,
    wash: settings.wash,
    grid: moneyTicks(yMax, target.step).map(yOf),
    nowX: xOf(tb),
    lines: sceneLines,
    hot,
    fadeX: tCross === null ? null : xOf(tCross),
    heads,
    // A moment fades the heads, and a faded head has no wave: the loop rests while one is read.
    waves: tCross === null,
    ...(tCross !== null
      ? {
          cross: {
            x: xOf(tCross),
            held: pinned !== null,
            dots: [...lines, ...(hotOther ? [hotOther] : [])].flatMap((line) => {
              const spent = tCross < line.bornMs || tCross > endOf(line) ? undefined : spentAt(line, ta, tCross);
              if (spent === undefined) return [];
              return [{ x: xOf(tCross), y: yOf(spent), colour: colours.get(line.id)!.ink, id: line.id }];
            }),
          },
        }
      : {}),
    ...(pinned !== null && pointer ? { ghostX: xOf(momentIn(pointer.t, span)) } : {}),
    ...(startsLater
      ? {
          start: {
            x: xOf(Math.max(hotLine.bornMs, ta)),
            y: yOf(0),
            colour: colours.get(hotLine.id)!.ink,
          },
        }
      : {}),
    time: 0,
  };
  sceneRef.current = scene;
  /** A head waves (a wait you owe, a reply unseen): the only thing on the chart that moves between renders. */
  const moves = sceneMoves(scene);

  // The tag at the pointed line's head — what it spent in the window by then — the only label on the chart; a row
  // not yet started shows its start instead. A session no row holds says its name first: its row may be out of sight.
  let tag: { text: string; fill: string; style: CSSProperties } | null = null;
  if (hotLine) {
    const t = startsLater ? hotLine.bornMs : Math.min(tCross ?? tb, endOf(hotLine));
    const spent = startsLater ? 0 : t < hotLine.bornMs ? undefined : spentAt(hotLine, ta, t);
    if (spent !== undefined) {
      const tagFont = `${TAG.face} ${font}`;
      const name = hotOther ? fitWords(otherName(hotOther.session), TAG_NAME_PX, (text) => measure(text, tagFont)) : '';
      const words = startsLater ? `starts ${clock(t)}` : est(spent, hotLine.partial);
      const text = name ? `${name} · ${words}` : words;
      const x = xOf(Math.max(t, ta));
      const y = yOf(spent) - (startsLater ? 30 : 11);
      // A head's stands at its left and a start's at its right, or on the other side where that one has no room.
      const gap = startsLater ? 8 : 10;
      const reach = gap + measure(text, tagFont) + 2 * TAG.padPx;
      const left = startsLater ? x + reach > g.x1 : x - reach >= 0;
      const transform = left ? `translate(calc(${x - gap}px - 100%), ${y}px)` : `translate(${x + gap}px, ${y}px)`;
      tag = { text, fill: colours.get(hotLine.id)!.fill, style: { transform } };
    }
  }

  // ───────────────────────────── effects: size, inks, the loop
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const measureRoot = (): void => {
      const width = root.clientWidth;
      const height = root.clientHeight;
      // A root nothing lays out (a hidden stage, a test's DOM) keeps drawing at the stage's size.
      setMeasured((current) =>
        width <= 0 || height <= 0
          ? null
          : current?.width === width && current.height === height
            ? current
            : { width, height },
      );
    };
    measureRoot();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measureRoot);
    observer?.observe(root);
    return () => observer?.disconnect();
  }, []);

  // The palette, resolved once per theme into the numbers the canvas wants; the state inks also reach the DOM as
  // the view's own properties, so the CSS reads no host token (L18).
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const resolved = resolveSpendInks(theme.tokens, root);
    setInks(resolved);
    setFont((current) => getComputedStyle(root).fontFamily || current);
    setMeasure(() => canvasMeasure(root) ?? averageGlyph);
    root.dataset.ground = resolved.dark ? 'dark' : 'light';
    setProperty(root, '--mv-spend-orange', css(resolved.orange));
    setProperty(root, '--mv-spend-blue', css(resolved.blue));
    setProperty(root, '--mv-spend-orange-ink', css(resolved.orangeInk));
    setProperty(root, '--mv-spend-blue-ink', css(resolved.blueInk));
    setProperty(root, '--mv-spend-green-ink', css(resolved.greenInk));
  }, [theme.tokens]);

  const paint = useCallback(
    (time: number): void => {
      const canvas = canvasRef.current;
      const current = sceneRef.current;
      if (!canvas || !current || !inks || current.width <= 0) return;
      const { ratio } = sizeCanvas(canvas, current.width, current.height, { maxRatio: 2 });
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      paintSpend(ctx, { ...current, ratio, time, waves: current.waves && motionRef.current }, inks);
    },
    [inks],
  );

  // Every render repaints the canvas from its scene, except out of sight: the render that shows the stage paints it.
  useLayoutEffect(() => {
    if (hidden) return;
    paint(typeof performance === 'undefined' ? 0 : performance.now());
  });

  // The top eases toward its target, a frame at a time; still, it lands at once.
  useEffect(() => {
    if (yShown === target.max) return;
    if (yShown === null || !motion) {
      setYShown(target.max);
      return;
    }
    const frame = requestAnimationFrame(() => setYShown((shownTop) => easeTop(shownTop, target.max)));
    return () => cancelAnimationFrame(frame);
  }, [yShown, target.max, motion]);

  // The clock: now moves about a pixel at a time; the wave repaints the canvas alone. Out of sight it rests.
  const msPerPx = (tb - ta) / Math.max(1, g.x1 - g.x0);
  useEffect(() => {
    if (hidden) return;
    const every = Math.min(1000, Math.max(250, msPerPx));
    const id = setInterval(() => setNowMs(Date.now()), every);
    return () => clearInterval(id);
  }, [msPerPx, hidden]);

  // A set moment the window has slid past lets go.
  useEffect(() => {
    if (held !== null && pinned === null) setHeld(null);
  }, [held, pinned]);

  // The wave's loop: the toolkit's, at most 30 frames a second, which asks for no frame at all while animations are
  // off, motion is reduced, the stage is out of sight or no head waves (`moving`).
  const paintRef = useRef(paint);
  paintRef.current = paint;
  const loopRef = useRef<MotionLoop | null>(null);
  useEffect(() => {
    const loop = createMotionLoop((time) => paintRef.current(time), { ...themeMotion(theme), fps: 30, moving: moves });
    loopRef.current = loop;
    return () => {
      loop.dispose();
      loopRef.current = null;
    };
    // the loop lives as long as the view; the switches and the waves reach it below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    loopRef.current?.update({ ...themeMotion(theme), moving: moves });
  }, [moves, theme.animations, theme.reducedMotion, theme.hidden]);

  // The window wanted, said to the host that lends spend: it answers with that one.
  const lends = lent !== undefined;
  useEffect(() => {
    if (lends) commands.report({ spendSpan: choice });
  }, [commands, lends, choice]);

  // ───────────────────────────── acts
  const select = (id: string): void => {
    if ([...rows, ...foot].find((row) => row.id === id)?.agent) commands.select(id);
  };

  const release = (): void => setHeld(null);

  const local = (event: { clientX: number; clientY: number }): { x: number; y: number } => {
    const rect = rootRef.current?.getBoundingClientRect();
    return rect ? { x: event.clientX - rect.left, y: event.clientY - rect.top } : { x: 0, y: 0 };
  };
  const tAt = (x: number): number => momentIn(ta + ((x - g.x0) / (g.x1 - g.x0)) * (tb - ta), span);
  const nearest = (x: number, y: number): string | null => {
    let best: string | null = null;
    let distance = REACH_PX;
    // The agents' lines lie over the others, and win a tie.
    for (const line of [...sceneLines].reverse()) {
      const d = distanceTo(line, x, y);
      if (d < distance) {
        distance = d;
        best = line.id;
      }
    }
    return best;
  };

  const point = (x: number, y: number): void => {
    const inPlot = x >= g.x0 - 2 && x <= g.x1 + 2 && y >= g.y0 - 12 && y <= g.y1 + 6;
    if (!inPlot) {
      setPointer(null);
      setHover(focus);
      return;
    }
    const near = nearest(x, y);
    setPointer({ t: tAt(x), near });
    setHover(near ?? focus);
  };
  const press = useRef<{ x: number; y: number } | null>(null);
  const onHitDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button === 0) press.current = { x: event.clientX, y: event.clientY };
  };
  const onHitMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const { x, y } = local(event);
    point(x, y);
  };
  const onHitUp = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const from = press.current;
    press.current = null;
    // A press that travelled is no click: nothing pans the window, and a stray drag sets nothing.
    if (!from || Math.abs(event.clientX - from.x) > 4 || Math.abs(event.clientY - from.y) > 4) return;
    const { x, y } = local(event);
    const t = tAt(x);
    const near = nearest(x, y);
    // An agent's line within reach opens; anywhere else a click sets the moment there, and one on the moment lets it go.
    if (near !== null && byId.has(near)) select(near);
    else if (pinned !== null && Math.abs(xOf(t) - xOf(pinned)) < 8) release();
    else setHeld(t);
  };
  const onHitLeave = (): void => {
    press.current = null;
    setPointer(null);
    setHover(focus);
  };

  const listRef = useRef<HTMLDivElement>(null);
  const listWheelRef = useRef<(event: WheelEvent) => void>(() => undefined);
  listWheelRef.current = (event: WheelEvent): void => {
    if (!fit.more) return;
    event.preventDefault();
    setListOffset(Math.min(fit.maxOffset, Math.max(0, fit.offset + Math.sign(event.deltaY))));
  };
  useEffect(() => {
    const list = listRef.current;
    const onList = (event: WheelEvent): void => listWheelRef.current(event);
    list?.addEventListener('wheel', onList, { passive: false });
    return () => list?.removeEventListener('wheel', onList);
  }, []);

  const keyOrder = [...order, ...foot.map((row) => row.id)];
  const onKey = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!keyOrder.length) return;
      event.preventDefault();
      const index = focus === null ? -1 : keyOrder.indexOf(focus);
      const next =
        event.key === 'ArrowDown'
          ? index < 0
            ? 0
            : Math.min(keyOrder.length - 1, index + 1)
          : index < 0
            ? 0
            : Math.max(0, index - 1);
      const id = keyOrder[next] ?? null;
      setFocus(id);
      setHover(id);
      // The focused row scrolls into the list's sequence.
      const at = id === null ? -1 : order.indexOf(id);
      if (at >= 0 && (at < fit.offset || at >= fit.offset + fit.fits))
        setListOffset(at < fit.offset ? at : at - fit.fits + 1);
    } else if (event.key === 'Enter' && focus !== null && !ownsReturn(event.target as Element)) {
      event.preventDefault();
      select(focus);
    } else if (event.key === NOW_KEY) {
      event.preventDefault();
      release();
    }
  };

  // ───────────────────────────── the DOM
  const yTicks = moneyTicks(yMax, target.step);
  const chips = [xOf(tb), ...(tCross !== null ? [xOf(tCross)] : [])];
  const ticks = timeTicks(ta, tb, g.x0, g.x1, chips, drawn === '7d' ? 60 : 46);
  const l2w = g.listW - 35;
  const rowFont = `400 12px ${font}`;

  const rowElement = (row: RowModel, index: number, atFoot: boolean): ReactElement => {
    const one = g.compact;
    const docked = dockIndex.get(row.id);
    const inSequence = !atFoot && index >= fit.offset && index < fit.offset + fit.fits;
    const hidden = !atFoot && !inSequence && docked === undefined;
    const slot = atFoot ? shownRows + index : docked !== undefined ? fit.fits + 1 + docked : index - fit.offset;
    const top = listTop + slot * g.rowH + (atFoot ? 6 : 0);
    const before = row.state.key === 'before';
    const hollow = row.state.key === 'idle';
    // Its state's glyph, unless nobody recorded it then (the one-line form keeps only the muted dash).
    const glyph = row.unrecorded ? undefined : row.state.glyph;
    const figure = before && one ? row.status.text : est(row.value, row.partial);
    const stateWidth = measure(row.status.text, `600 12px ${font}`) + (glyph ? 15 : 0);
    const task = row.gap
      ? `${row.agent?.provider?.label ?? 'agent'} · ${row.gap}`
      : fitWords(row.name.task || row.name.model, l2w - stateWidth - 12, (text) => measure(text, rowFont));
    const mounted = row.agent?.attachment !== undefined;
    // Heard: the row's spoken name says the project after a title, so the run follows it bare.
    const what = row.name.task || row.name.run;
    const why =
      row.gap === 'no price'
        ? `${row.agent?.provider?.label ?? 'its provider'} reports no cost, so it isn't drawn`
        : `what it spent ${SPAN_WORDS[drawn].when} is not recorded here, so it isn't drawn`;
    const label = before
      ? `${row.name.spoken}, ${what}, had not started then; ${row.status.text}.`
      : row.unrecorded
        ? `${row.name.spoken}, ${what}: what it had spent then was not recorded (its row carries only its total). Open in your pane.`
        : row.gap
          ? `${row.name.spoken}: ${why}${row.status.text ? `; ${row.status.text}` : ''}. Open in your pane.`
          : `${row.name.spoken}, ${what}, ${est(row.value, row.partial)}${row.status.text ? `, ${row.status.text}` : ''}${mounted ? ', in a pane' : ''}. Open in your pane.`;
    const title = row.gap
      ? `${row.name.one}${row.name.place ? ` · ${row.name.place}` : ''} · ${why}${row.name.task ? ` · ${row.name.task}` : ''}`
      : [row.agent ? row.name.one : row.name.name, row.name.model, row.name.task].filter(Boolean).join(' · ');
    const classes = [
      'vf-monitor-spend-row',
      one ? 'is-one' : '',
      row.gap ? 'is-none' : '',
      row.unrecorded ? 'is-unrecorded' : '',
      hot === row.id ? 'is-hot' : '',
      hot !== null && hot !== row.id ? 'is-dim' : '',
      focus === row.id ? 'is-focus' : '',
      before ? 'is-before' : '',
      docked !== undefined ? 'is-docked' : '',
      docked === 0 ? 'is-dock-first' : '',
      mounted ? 'is-mounted' : '',
      row.agent?.active ? 'is-active' : '',
    ]
      .filter(Boolean)
      .join(' ');
    // A session no row holds is words alone: its row has nothing to press.
    const Row = row.agent ? 'button' : 'div';
    const opens = row.agent && {
      type: 'button' as const,
      tabIndex: -1,
      'aria-label': label,
      onClick: () => select(row.id),
    };
    return (
      <Row
        key={row.id}
        {...opens}
        className={classes}
        data-id={row.id}
        data-state={row.state.key}
        data-dir={docked === undefined ? undefined : index < fit.offset ? 'up' : 'down'}
        hidden={hidden}
        title={title}
        style={
          {
            transform: `translate(${g.lx0}px, ${top}px)`,
            width: g.listW,
            height: g.rowH - 2,
            '--mv-spend-key': row.colour,
          } as CSSProperties
        }
        onPointerEnter={() => setHover(row.id)}
      >
        <span className="vf-monitor-spend-r1">
          <i className={`vf-monitor-spend-key${hollow ? ' is-hollow' : ''}`} aria-hidden="true" />
          <b className="vf-monitor-spend-name">{one ? row.name.one : row.name.name}</b>
          {row.agent && !row.agent.device.self ? <PeerMark name={row.agent.device.name} /> : null}
          <span className="vf-monitor-spend-pane" aria-hidden="true" />
          {one && glyph ? (
            <span className="vf-monitor-spend-stg" data-tone={row.status.tone}>
              <Glyph glyph={glyph} />
            </span>
          ) : null}
          <span className="vf-monitor-spend-v">{figure}</span>
        </span>
        {one ? null : (
          <span className="vf-monitor-spend-r2">
            <span className="vf-monitor-spend-task">{task}</span>
            <span className="vf-monitor-spend-state" data-tone={row.status.tone}>
              {glyph ? <Glyph glyph={glyph} /> : null}
              {row.status.text}
            </span>
          </span>
        )}
      </Row>
    );
  };

  const empty = rows.length === 0 && foot.length === 0 && others.length === 0;
  // The view's own properties (L18): its geometry from the stage (the chrome it clears on the left and, M58, above),
  // the list's width, and the two palette colours its sheet draws with, the focus ring's and the dark ground's.
  const rootStyle = {
    '--mv-spend-inset-left': `${stage.insets.left}px`,
    '--mv-spend-inset-top': `${stage.insets.top}px`,
    '--mv-spend-list': `${g.listW}px`,
    '--mv-spend-select': theme.tokens.swarm.blue,
    '--mv-spend-deep': theme.tokens.stage,
  } as CSSProperties;

  return (
    <div
      ref={rootRef}
      className={`vf-monitor-spend${g.compact ? ' is-compact' : ''}`}
      style={rootStyle}
      data-motion={motion ? 'on' : 'off'}
      tabIndex={0}
      role="group"
      aria-label={`Spend: ${
        longer
          ? `what each session spent ${SPAN_WORDS[drawn].when}, a line each from $0 and a row each in the list. Up and down move between rows, Return opens an agent's`
          : `what each agent spent ${SPAN_WORDS[drawn].when}, a line each from $0, and each run's total in the list. Up and down move between agents, Return opens one`
      }, End lets go of a set moment.`}
      onKeyDown={onKey}
    >
      <canvas ref={canvasRef} className="vf-monitor-spend-canvas" aria-hidden="true" />
      <div
        className="vf-monitor-spend-hit"
        style={{ left: g.x0 - 6, top: g.y0 - 14, width: g.x1 - g.x0 + 14, height: g.y1 - g.y0 + 22 }}
        onPointerDown={onHitDown}
        onPointerMove={onHitMove}
        onPointerUp={onHitUp}
        onPointerCancel={() => {
          press.current = null;
        }}
        onPointerLeave={onHitLeave}
      />
      <div className="vf-monitor-spend-colcap" style={{ left: g.x0, top: g.y0 + 8 }} aria-hidden="true">
        {colcap}
      </div>
      {lends ? (
        // How far back, under the caption it changes: the corner a line climbing from $0 leaves emptiest.
        <div
          className="vf-monitor-spend-spans"
          role="group"
          aria-label="How far back"
          style={{ left: g.x0, top: g.y0 + 22 }}
        >
          {(Object.keys(SPAN_WORDS) as MonitorSpendSpan[]).map((each) => (
            <button
              key={each}
              type="button"
              title={SPAN_WORDS[each].short}
              aria-pressed={each === choice}
              onClick={() => setChoice(each)}
            >
              {SPAN_WORDS[each].choice}
            </button>
          ))}
        </div>
      ) : null}
      <div className="vf-monitor-spend-y" aria-hidden="true">
        {/* The money labels, $0 among them 4 px higher: its line then ends above now's chip, which stands centred on
            the plot's right edge at every width (item 291 · 4). */}
        {yTicks.map((value) => (
          <span key={value} style={{ left: g.x1 + 12, top: yOf(value) - (value === 0 ? 11 : 7) }}>
            {axisMoney(value, target.step)}
          </span>
        ))}
      </div>
      <div className="vf-monitor-spend-x" aria-hidden="true">
        {ticks.map((tick) => (
          <span key={tick.t} style={{ left: tick.x, top: g.axisY }}>
            {drawn === '7d' ? formatDay(tick.t) : formatClock(tick.t)}
          </span>
        ))}
        <span className="vf-monitor-spend-chip" style={{ left: xOf(tb), top: g.axisY - 2 }}>
          {formatClock(tb)}
        </span>
        {tCross !== null ? (
          <span
            className={`vf-monitor-spend-chip is-moment${pinned !== null ? ' is-held' : ''}`}
            style={{ left: xOf(tCross), top: g.axisY - 2 }}
          >
            {clock(tCross)}
          </span>
        ) : null}
      </div>
      <div
        className={`vf-monitor-spend-hero${g.compact || g.narrow ? ' is-compact' : ''}${g.narrow ? ' is-narrow' : ''}`}
        style={{ left: g.x0 }}
      >
        <span className="vf-monitor-spend-big">{heroFigure}</span>
        <span className="vf-monitor-spend-cap">
          <b>{heroRate}</b>
          {heroWhat === undefined ? null : <i>{heroWhat}</i>}
        </span>
      </div>
      {pinned !== null ? (
        // Now, with the key it answers to printed under its glyph (M177 ruling 4: the button is the key), its legend
        // from the toolkit's one table, as the timeline and the bar print it (M181). It stands under the chart's
        // caption, 4 px clear of its 10 px line, so a narrow plot's caption runs on uncovered (item 291 · 3), and under
        // the choice of window where the two do not fit side by side.
        <button
          type="button"
          className="vf-monitor-spend-back"
          style={{ right: g.width - g.x1 + 4, top: g.y0 + (lends && g.x1 - g.x0 < CHOICE_AND_NOW ? 54 : 22) }}
          title={`Back to now (${NOW_KEY})`}
          aria-label="Back to now"
          aria-keyshortcuts={NOW_KEY}
          onClick={release}
        >
          <span className="vf-monitor-spend-now-key" aria-hidden="true">
            <NowMark />
            <b className="vf-monitor-spend-legend">{keyLegend(NOW_KEY)}</b>
          </span>
          <span>Now</span>
        </button>
      ) : null}
      {tag ? (
        <div className="vf-monitor-spend-tag" style={{ ...tag.style, background: tag.fill }} aria-hidden="true">
          {tag.text}
        </div>
      ) : null}
      <div
        ref={listRef}
        className="vf-monitor-spend-list"
        onPointerEnter={() => setListHeld(order)}
        onPointerLeave={() => {
          setListHeld(null);
          setHover(focus);
        }}
      >
        <div
          className={`vf-monitor-spend-head${g.compact ? ' is-slim' : ''}`}
          style={{ transform: `translate(${g.lx0}px, ${g.ly0}px)`, width: g.listW }}
        >
          <span>{headA}</span>
          <span>{headB}</span>
        </div>
        {rows.map((row, index) => rowElement(row, index, false))}
        {fit.more ? (
          <div
            className="vf-monitor-spend-row is-one is-rest"
            style={{
              transform: `translate(${g.lx0}px, ${listTop + fit.fits * g.rowH}px)`,
              width: g.listW,
              height: g.rowH - 2,
            }}
          >
            <span className="vf-monitor-spend-r1">
              <b className="vf-monitor-spend-name">{moreWords(fit)}</b>
              <span className="vf-monitor-spend-v" data-tone={fit.waitingUnshown > 0 ? 'attention' : undefined}>
                {fit.waitingUnshown > 0 ? `${fit.waitingUnshown} more waiting` : ''}
              </span>
            </span>
          </div>
        ) : null}
        {foot.map((row, index) => rowElement(row, index, true))}
      </div>
      {empty ? (
        <div className="vf-monitor-spend-empty">
          <span>NO ACTIVE AGENTS</span>
          <small>Launch an agent from a terminal pane.</small>
        </div>
      ) : null}
    </div>
  );
}
