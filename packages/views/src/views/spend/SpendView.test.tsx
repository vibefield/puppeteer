// @vitest-environment happy-dom
import { act } from 'react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type {
  AgentView,
  MonitorCost,
  MonitorSpend,
  MonitorSpendSpan,
  MonitorViewInput,
  MonitorViewInstance,
  SpendLineView,
} from '@vibefield/puppeteer-view-sdk';
import {
  agentViewFixture,
  countingCommands,
  createFixtureClock,
  createFrameDriver,
  fixtureInput,
  fixtureStage,
  fixtureTheme,
  parameterDefaults,
  runConformance,
  type FixtureClock,
  type FrameDriver,
} from '@vibefield/puppeteer-view-sdk/testing';
import { formatClock, keyLegend, spendSince, spendWindow } from '@vibefield/puppeteer-view-sdk/toolkit';
import { SPEND_MANIFEST, SPEND_ROOT_CLASS, spendMonitorView } from './index.js';
import { recordedRows, spendAfternoon, spendRecord, spendRows, spendWorld } from './lab/spend-fixtures.js';
import { moneyScale } from './spend-scale.js';
import { spendSet, spentAt, valueAt, type SpendCurve } from './spend-series.js';
import { est, money } from './spend-words.js';
import { geometryFor } from './SpendView.js';

// The spend view on the SDK (MV-7), mounted as a host mounts it. happy-dom lays
// nothing out and has no 2D context, so the tests give the view a size and a
// recording context: with them its paint really runs, and the conformance
// suite sees its loop ask for frames while a head waves, stop when motion is
// off, and let go at unmount (MV-W4). The clock is the fixture's: the view
// reads `Date.now()`, so the afternoon's buckets line up with the view's now.

interface Call {
  readonly op: string;
  readonly args: readonly unknown[];
}

const calls: Call[] = [];
function recordingContext(): CanvasRenderingContext2D {
  const state: Record<string, unknown> = {};
  return new Proxy(state, {
    get(target, key) {
      if (key === 'createLinearGradient') return () => ({ addColorStop: () => undefined });
      if (key === 'measureText') return (text: string) => ({ width: text.length * 6.4 });
      if (typeof key === 'string' && !(key in target) && /^[a-z]/.test(key) && key !== 'then') {
        return (...args: unknown[]) => calls.push({ op: key, args });
      }
      return target[key as string];
    },
    set(target, key, value) {
      target[key as string] = value;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
}

const realGetContext = HTMLCanvasElement.prototype.getContext;
const contexts = new WeakMap<HTMLCanvasElement, CanvasRenderingContext2D>();
const sizes = Object.getOwnPropertyDescriptors(HTMLElement.prototype);
/** The view's root as the lab's wide plate lays it out. */
let size = { width: 0, height: 0 };
beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  HTMLCanvasElement.prototype.getContext = function getContext(this: HTMLCanvasElement) {
    let context = contexts.get(this);
    if (!context) {
      context = recordingContext();
      contexts.set(this, context);
    }
    return context;
  } as unknown as typeof HTMLCanvasElement.prototype.getContext;
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => size.width });
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => size.height });
});
afterAll(() => {
  HTMLCanvasElement.prototype.getContext = realGetContext;
  for (const key of ['clientWidth', 'clientHeight'] as const) {
    if (sizes[key]) Object.defineProperty(HTMLElement.prototype, key, sizes[key]);
  }
});

const PARAMETERS = parameterDefaults(SPEND_MANIFEST);
const NOW = Date.parse('2026-10-03T21:12:15.000Z');
const MIN = 60_000;
/** Where the last ten minutes begin. */
const TA = spendSince('10m', NOW);
const WIDE = { width: 1178, height: 638 };
/** The lab's narrowest plate: a window at its narrowest. */
const NARROW = { width: 400, height: 260 };
/** Still narrow (under 640), with room beside the hero's number and burn for its short caption whole. */
const NARROW_ROOMY = { width: 600, height: 260 };
/** The phone's stage, as VibeField's kit draws the spend view (402 × 781): narrow, its plot 166 px. */
const PHONE = { width: 402, height: 781 };
/** Godview's compact stage (680 × 170) past its usage column (46 px, the lab's `?chrome=46`): narrow, but roomy. */
const GODVIEW_COMPACT = { width: 634, height: 170 };

interface Mounted {
  readonly root: HTMLElement;
  readonly view: HTMLElement;
  readonly instance: MonitorViewInstance;
  readonly commands: ReturnType<typeof countingCommands>;
  update(input: MonitorViewInput): Promise<void>;
}

let clock: FixtureClock;
let frames: FrameDriver;
let restore: () => void = () => undefined;
const mounted: Mounted[] = [];
afterEach(async () => {
  for (const each of mounted.splice(0)) {
    await act(async () => each.instance.unmount());
    each.root.remove();
  }
  restore();
  restore = () => undefined;
  vi.useRealTimers();
  calls.length = 0;
  size = { width: 0, height: 0 };
});

async function mount(
  input: Partial<Parameters<typeof fixtureInput>[0]> = {},
  options: { width?: number; height?: number } = {},
): Promise<Mounted> {
  size = { width: options.width ?? WIDE.width, height: options.height ?? WIDE.height };
  clock = createFixtureClock(NOW);
  const restoreClock = clock.install();
  frames = createFrameDriver({ clock });
  const restoreDriver = frames.install();
  restore = () => {
    restoreDriver();
    restoreClock();
  };
  const root = document.createElement('div');
  document.body.append(root);
  const commands = countingCommands();
  let instance!: MonitorViewInstance;
  await act(async () => {
    instance = spendMonitorView.mount(root, fixtureInput({ parameters: PARAMETERS, ...input }), commands.commands);
  });
  const view = root.querySelector<HTMLElement>('.vf-monitor-spend')!;
  const result: Mounted = {
    root,
    view,
    instance,
    commands,
    update: (next) => act(async () => instance.update(next)),
  };
  mounted.push(result);
  return result;
}

const afternoon = (options: { crowd?: boolean } = {}): AgentView[] => spendWorld(NOW, undefined, options);
const rowIds = (root: Element): string[] =>
  [...root.querySelectorAll<HTMLElement>('.vf-monitor-spend-row[data-id]')].map((row) => row.dataset.id!);
const rowOf = (root: Element, id: string): HTMLElement => root.querySelector<HTMLElement>(`[data-id="${id}"]`)!;
/** What a row shows: its money (or the dash), and line 2's state words. */
const figure = (row: Element): string | undefined => row.querySelector('.vf-monitor-spend-v')?.textContent ?? undefined;
const stateText = (row: Element): string | undefined =>
  row.querySelector('.vf-monitor-spend-state')?.textContent ?? undefined;
const text = (root: Element, selector: string): string[] =>
  [...root.querySelectorAll(selector)].map((element) => element.textContent ?? '');

/** Press empty chart at `t`, near the plot's top, as a person sets a moment (SV-D18). happy-dom's rects sit at 0. */
async function setMoment(view: Mounted, t: number, box = WIDE, since = TA): Promise<void> {
  const g = geometryFor(box.width, box.height);
  const x = g.x0 + ((t - since) / (NOW - since)) * (g.x1 - g.x0);
  const y = g.y0 + 2;
  const hit = view.root.querySelector('.vf-monitor-spend-hit')!;
  const init = { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, pointerId: 1 };
  await act(async () => {
    hit.dispatchEvent(new PointerEvent('pointerdown', init));
    hit.dispatchEvent(new PointerEvent('pointerup', init));
  });
}

/** Rest a pointer on the chart at `t`, near the plot's top, pressing nothing: a moment the pointer sets, not held. */
async function pointAt(view: Mounted, t: number, box = WIDE): Promise<void> {
  const g = geometryFor(box.width, box.height);
  const x = g.x0 + ((t - TA) / (NOW - TA)) * (g.x1 - g.x0);
  const hit = view.root.querySelector('.vf-monitor-spend-hit')!;
  await act(async () => {
    hit.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: x, clientY: g.y0 + 2, pointerId: 1 }));
  });
}

describe('the spend view', () => {
  it("captions the chart as the window's spend, and heads the list's money as each run's TOTAL (SV-D2)", async () => {
    const agents = afternoon();
    const view = await mount({ agents });
    expect(text(view.root, '.vf-monitor-spend-colcap')).toEqual(['Spent in the last 10 minutes']);
    expect(text(view.root, '.vf-monitor-spend-head span')).toEqual(['By spend', 'Total']);
    // A line's head is what its run spent in the window; its row prints the run's total, a different figure.
    const line = spendSet(agents, NOW).lines.find((candidate) => candidate.id === 'vibe-field')!;
    const spent = spentAt(line, TA, NOW)!;
    expect(spent).toBeCloseTo(line.total - valueAt(line, TA)!);
    expect(spent).toBeLessThan(line.total / 4);
    expect(figure(rowOf(view.root, 'vibe-field'))).toBe(est(line.total, false));
  });

  it('draws each line from $0 at the left edge, or at a birth inside the window (SV-D2)', async () => {
    const agents = afternoon();
    const view = await mount({ agents });
    const g = geometryFor(WIDE.width, WIDE.height);
    // The plot's $0 is its foot: the first point of every line the canvas strokes sits on it.
    const strokes = calls.filter((call) => call.op === 'moveTo').map((call) => call.args as [number, number]);
    const starts = strokes.filter(([, y]) => Math.abs(y - g.y1) < 0.01);
    expect(starts.length).toBeGreaterThan(0);
    // vibe-field was working long before the window: its line starts at the left edge. changelog was born 4.5 minutes
    // ago: its line starts there, at its birth, on $0.
    const xBorn = g.x0 + ((NOW - 4.5 * MIN - TA) / (NOW - TA)) * (g.x1 - g.x0);
    expect(starts.some(([x]) => Math.abs(x - g.x0) < 0.01)).toBe(true);
    expect(starts.some(([x]) => Math.abs(x - xBorn) < 0.01)).toBe(true);
    expect(view.root.querySelector('.vf-monitor-spend-canvas')).not.toBeNull();
  });

  it('keeps a slim header in the compact form — Total over the money, who had started only while some had not — and the rows still fit', async () => {
    const squeezed = { width: 1178, height: 298 };
    const view = await mount({ agents: afternoon() }, squeezed);
    const head = view.root.querySelector('.vf-monitor-spend-head')!;
    expect(head.className).toContain('is-slim');
    expect(text(view.root, '.vf-monitor-spend-head span')).toEqual(['', 'Total']);
    const moment = NOW - 6 * MIN;
    await setMoment(view, moment, squeezed);
    expect(text(view.root, '.vf-monitor-spend-head span')).toEqual([
      '9 of 10 started',
      `Total by ${formatClock(moment)}`,
    ]);
    // The slim line's 14 px come out of the rows' room: the slots left are filled exactly, every row under the
    // header, inside the stage, none over another.
    const top = 12 + 14;
    const slots = Math.floor((squeezed.height - 4 - top - 30 - 6) / 30);
    const boxes = [...view.root.querySelectorAll<HTMLElement>('.vf-monitor-spend-row')]
      .filter((row) => !row.hidden)
      .map((row) => {
        const box = row.style.transform.match(/translate\([\d.]+px, ([\d.]+)px\)/)!;
        return { top: Number(box[1]), height: Number.parseFloat(row.style.height) };
      })
      .sort((a, b) => a.top - b.top);
    expect(boxes).toHaveLength(slots + 1);
    expect(boxes[0]!.top).toBe(top);
    boxes.forEach((box, i) => {
      if (i > 0) expect(box.top).toBeGreaterThanOrEqual(boxes[i - 1]!.top + boxes[i - 1]!.height);
    });
    expect(boxes.at(-1)!.top + boxes.at(-1)!.height).toBeLessThanOrEqual(squeezed.height - 4);
  });

  it('draws the live rows and nothing else: no range control and no look-back', async () => {
    const view = await mount({ agents: afternoon() });
    const html = view.root.innerHTML;
    expect(html).not.toContain('vf-monitor-spend-ranges');
    expect(html).not.toContain('How far back');
    expect(html).not.toMatch(/>(15m|1h|4h|All)</);
    expect(html).not.toContain('Looking back');
  });

  it("lists the priced agents most spent first, each row printing its run's total, and the unpriced at the foot", async () => {
    const agents = afternoon();
    const view = await mount({ agents });
    const set = spendSet(agents, NOW);
    const bySpend = [...set.lines].sort((a, b) => b.total - a.total || a.bornMs - b.bornMs).map((line) => line.id);
    expect(rowIds(view.root)).toEqual([...bySpend, 'swarm-lab']);
    for (const line of set.lines) {
      expect(valueAt(line, NOW)).toBe(line.agent.cost!.usd);
      expect(figure(rowOf(view.root, line.id))).toBe(est(line.total, line.partial));
    }
    const none = rowOf(view.root, 'swarm-lab');
    expect(figure(none)).toBe('—');
    expect(none.className).toContain('is-none');
    expect(none.textContent).toContain('no price');
  });

  it("says the field's total honestly: every run's meter, a plus for a partial one, the burn now, and who it leaves out", async () => {
    const agents = afternoon();
    const view = await mount({ agents });
    const total = spendSet(agents, NOW).lines.reduce((sum, line) => sum + line.total, 0);
    expect(text(view.root, '.vf-monitor-spend-big')).toEqual([`~${money(total)}+`]);
    expect(text(view.root, '.vf-monitor-spend-cap i')).toEqual([
      'since each agent started, at API prices · not counting swarm-lab',
    ]);
    expect(text(view.root, '.vf-monitor-spend-cap b')[0]).toMatch(/^\$[\d.]+\/hr now$/);
    // Without the partly priced run and the unpriced one: no plus, and nobody left out.
    const plain = agents.filter((agent) => agent.id !== 'billing-api' && agent.id !== 'swarm-lab');
    await view.update(fixtureInput({ parameters: PARAMETERS, agents: plain }));
    expect(text(view.root, '.vf-monitor-spend-big')[0]).toMatch(/^~\$[\d,.]+$/);
    expect(text(view.root, '.vf-monitor-spend-cap i')).toEqual(['since each agent started, at API prices']);
  });

  it("prints a recorded row's burn as its record says it, and the hero adds exactly that", async () => {
    const recorded = (extra: Partial<MonitorCost>): AgentView[] => {
      const row = afternoon().find((agent) => agent.id === 'vibe-field')!;
      return [{ ...row, cost: { ...row.cost!, recorded: true, ...extra } }];
    };
    const view = await mount({ agents: recorded({ burnPerHour: 12 }) });
    expect(stateText(rowOf(view.root, 'vibe-field'))).toBe('$12/hr');
    expect(text(view.root, '.vf-monitor-spend-cap b')).toEqual(['$12/hr now']);
    // No rate: nothing was spent in the last five minutes, so the row says how long it has worked.
    await view.update(fixtureInput({ parameters: PARAMETERS, agents: recorded({}) }));
    expect(stateText(rowOf(view.root, 'vibe-field'))).toMatch(/^working · /);
    expect(text(view.root, '.vf-monitor-spend-cap b')).toEqual(['$0/hr now']);
  });

  it('at a narrow stage the hero still says who it leaves out: one by name, several by how many with no price', async () => {
    // The caption's first words do not fit beside the number and the burn; who the total leaves out stays, in short,
    // and here whole: the window has room for it.
    const agents = afternoon();
    const view = await mount({ agents }, NARROW_ROOMY);
    expect(view.root.querySelector('.vf-monitor-spend-hero')?.className).toContain('is-narrow');
    expect(text(view.root, '.vf-monitor-spend-cap i')).toEqual(['not counting swarm-lab']);
    // A second agent no price reaches: how many, in the rows' own "no price".
    const scratch = agentViewFixture({ id: 'scratch', project: { name: 'scratch' }, createdAt: NOW - 30 * MIN });
    await view.update(fixtureInput({ parameters: PARAMETERS, agents: [...agents, scratch] }));
    expect(text(view.root, '.vf-monitor-spend-cap i')).toEqual(['2 with no price']);
    // Nobody left out: the number and the burn alone, and no empty caption beside them.
    const priced = agents.filter((agent) => agent.id !== 'swarm-lab');
    await view.update(fixtureInput({ parameters: PARAMETERS, agents: priced }));
    expect(view.root.querySelector('.vf-monitor-spend-cap i')).toBeNull();
    expect(text(view.root, '.vf-monitor-spend-cap b')[0]).toMatch(/^\$[\d.]+\/hr now$/);
  });

  it('at the narrowest plate the hero cuts who it leaves out to the room its number and burn leave, keeping the count', async () => {
    // B' (rv-godview-honesty (2), ruled 2026-11-06): the hero's one line runs from the plot's left edge to the list's
    // inset short of its column (10 px, the list's own padding), and the number, its 10 px gap, the burn and its 8 px
    // gap come first (spend.css); this file measures 6.4 px a glyph in any face.
    const agents = afternoon();
    const view = await mount({ agents }, NARROW);
    const g = geometryFor(NARROW.width, NARROW.height);
    const glyphs = (selector: string): number => text(view.root, selector)[0]!.length * 6.4;
    const room = g.lx0 - 10 - g.x0 - glyphs('.vf-monitor-spend-big') - 10 - glyphs('.vf-monitor-spend-cap b') - 8;
    // About 58 px: "1 with…" fits and "1 with no…" does not, nor a word of swarm-lab after "not counting".
    expect(room).toBeGreaterThanOrEqual('1 with…'.length * 6.4);
    expect(room).toBeLessThan('1 with no…'.length * 6.4);
    expect(text(view.root, '.vf-monitor-spend-cap i')).toEqual(['1 with…']);
    // A second agent no price reaches: its count, cut at the same word.
    const scratch = agentViewFixture({ id: 'scratch', project: { name: 'scratch' }, createdAt: NOW - 30 * MIN });
    await view.update(fixtureInput({ parameters: PARAMETERS, agents: [...agents, scratch] }));
    expect(text(view.root, '.vf-monitor-spend-cap i')).toEqual(['2 with…']);
  });

  it("prints another desktop's total now and draws it no line; before now it says in words that nobody recorded it (SV-D2)", async () => {
    const agents = afternoon();
    const peer = agents.find((agent) => agent.id === 'notes')!;
    expect(peer.device.self).toBe(false);
    const view = await mount({ agents });
    const now = rowOf(view.root, 'notes');
    expect(figure(now)).toBe(est(peer.cost!.usd, false));
    expect(now.querySelector('[aria-label="on tower"]')).not.toBeNull();
    // No line and no head: nothing of the peer is on the chart.
    expect(spendSet(agents, NOW).lines.find((line) => line.id === 'notes')!.recorded).toBe(false);
    await setMoment(view, NOW - 6 * MIN);
    const then = rowOf(view.root, 'notes');
    expect(then.className).toContain('is-unrecorded');
    expect(figure(then)).toBe('—');
    expect(stateText(then)).toBe('not recorded');
    expect(then.querySelector('.vf-monitor-spend-state')?.getAttribute('data-tone')).toBe('muted');
  });

  it('reads a set moment in the list, the header and the hero; a row born after it fades and says when it starts', async () => {
    const agents = afternoon();
    const view = await mount({ agents });
    const order = rowIds(view.root);
    const moment = NOW - 6 * MIN;
    await setMoment(view, moment);
    expect(text(view.root, '.vf-monitor-spend-head span')).toEqual([
      '9 of 10 started',
      `Total by ${formatClock(moment)}`,
    ]);
    expect(text(view.root, '.vf-monitor-spend-cap b')[0]).toMatch(
      new RegExp(`^by ${formatClock(moment)} · \\$[\\d.]+/hr$`),
    );
    const young = rowOf(view.root, 'changelog');
    expect(young.className).toContain('is-before');
    expect(stateText(young)).toBe(`starts ${formatClock(NOW - 4.5 * MIN)}`);
    // The rows hold now's order (SV-D16).
    expect(rowIds(view.root)).toEqual(order);
    // With every run complete, only the peer's unrecorded money makes the moment's total a floor.
    const complete = agents.filter((agent) => agent.id !== 'billing-api');
    await view.update(fixtureInput({ parameters: PARAMETERS, agents: complete }));
    expect(text(view.root, '.vf-monitor-spend-big')[0]).toMatch(/^~\$[\d,.]+\+$/);
  });

  it('prints End’s legend under the Now pill’s glyph from the toolkit’s one table, the pill itself the key; the pill lets go (M177 ruling 4, M181)', async () => {
    const view = await mount({ agents: afternoon() });
    expect(view.root.querySelector('.vf-monitor-spend-back')).toBeNull();
    await setMoment(view, NOW - 6 * MIN);
    const back = view.root.querySelector<HTMLButtonElement>('.vf-monitor-spend-back')!;
    // The legend sits under the glyph, inside the pill: no keycap chip, no outlined box, no corner digit.
    const key = back.querySelector('.vf-monitor-spend-now-key')!;
    expect(key.querySelector('.vf-monitor-spend-now-mark')).not.toBeNull();
    expect(key.lastElementChild?.className).toBe('vf-monitor-spend-legend');
    // ↘, as the timeline's now button and the bar's tooltip print End (M181).
    expect(key.lastElementChild?.textContent).toBe(keyLegend('End'));
    expect(keyLegend('End')).toBe('↘');
    expect(back.querySelector('.vf-monitor-spend-keycap')).toBeNull();
    expect(back.getAttribute('aria-keyshortcuts')).toBe('End');
    expect(back.getAttribute('aria-label')).toBe('Back to now');
    expect(back.title).toBe('Back to now (End)');
    await act(async () => back.click());
    expect(view.root.querySelector('.vf-monitor-spend-back')).toBeNull();
    expect(text(view.root, '.vf-monitor-spend-head span')).toEqual(['By spend', 'Total']);
  });

  it('keeps a moment inside the window: once the window has slid past it, it lets go', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const view = await mount({ agents: afternoon() });
    await setMoment(view, NOW - 9 * MIN);
    expect(view.root.querySelector('.vf-monitor-spend-back')).not.toBeNull();
    clock.advance(MIN);
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(view.root.querySelector('.vf-monitor-spend-back')).toBeNull();
    expect(text(view.root, '.vf-monitor-spend-head span')).toEqual(['By spend', 'Total']);
    expect(text(view.root, '.vf-monitor-spend-cap b')[0]).toMatch(/^\$[\d.]+\/hr now$/);
  });

  it('names each row in words: the line under the name (M178), a wait in its own words, an unseen reply, a burn in the live green', async () => {
    const view = await mount({ agents: afternoon() });
    const task = (id: string) => rowOf(view.root, id).querySelector('.vf-monitor-spend-task')?.textContent;
    // Where the held row printed the agent's task (its terminal's title, no model fact), the line under the name:
    // the reply, else the wait, else — a bare status the state words already say — the model, as the held row fell back.
    expect(task('vibe-field')).toMatch(/^Porting the History view into the/);
    expect(task('billing-api')).toBe('permission · Bash');
    expect(task('rosetta-grants')).toBe('question');
    expect(task('notes')).toMatch(/^tower · Sorting Tuesday/);
    expect(task('refactor-auth')).toBe('opus · refactor-auth');
    expect(view.root.textContent).not.toContain('port the History view into the frame');
    expect(stateText(rowOf(view.root, 'rosetta-grants'))).toBe('waiting · 3m');
    expect(stateText(rowOf(view.root, 'rosetta-docs'))).toBe('reply unseen · 5m');
    const vibe = rowOf(view.root, 'vibe-field').querySelector('.vf-monitor-spend-state')!;
    expect(vibe.getAttribute('data-tone')).toBe('live');
    expect(vibe.textContent).toMatch(/^\$[\d.]+\/hr$/);
    expect(view.root.textContent).not.toMatch(/ended \d/);
  });

  it('names a row by its session’s own title once it says one, with its project beside the model (the toolkit’s `rowName`)', async () => {
    const agents = afternoon().map((agent) =>
      agent.id === 'refactor-auth' ? { ...agent, title: 'Split the token store' } : agent,
    );
    const view = await mount({ agents });
    const name = (id: string) => rowOf(view.root, id).querySelector('.vf-monitor-spend-name')?.textContent;
    const titled = rowOf(view.root, 'refactor-auth');
    expect(name('refactor-auth')).toBe('Split the token store');
    // The project the title replaced stands after the model, in the line under the name and in the tooltip, and a
    // screen reader hears it after the name.
    expect(titled.querySelector('.vf-monitor-spend-task')?.textContent).toMatch(/^opus · refactor-auth/);
    expect(titled.getAttribute('title')).toBe('Split the token store · opus · refactor-auth · refactor-auth');
    expect(titled.getAttribute('aria-label')).toMatch(/^Split the token store, refactor-auth, opus · refactor-auth, /);
    // A session that has said no title is named by where it works, as before.
    expect(name('billing-api')).toBe('billing-api');
  });

  it('docks waiting rows the scroll leaves out, when twenty do not fit (SV-D19)', async () => {
    const view = await mount({ agents: afternoon({ crowd: true }) }, { width: 1178, height: 518 });
    expect(view.root.textContent).toMatch(/more below · scroll/);
    expect(view.root.querySelector('.is-docked')).not.toBeNull();
  });

  it('opens a row in your pane with a click, by its id', async () => {
    const view = await mount({ agents: afternoon() });
    await act(async () => rowOf(view.root, 'billing-api').click());
    expect(view.commands.selects).toEqual(['billing-api']);
  });

  it('moves between rows with ↑ ↓ and opens one with Enter, on its own root only (MV-D8)', async () => {
    const view = await mount({ agents: afternoon() });
    const key = (name: string, target: EventTarget = view.view) =>
      act(async () => {
        target.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true }));
      });
    await key('ArrowDown');
    await key('ArrowDown');
    await key('Enter');
    expect(view.commands.selects).toEqual([rowIds(view.root)[1]]);
    expect(rowOf(view.root, rowIds(view.root)[1]!).className).toContain('is-focus');
    // The window hears nothing: a key pressed outside the view moves nothing.
    await key('ArrowDown', window);
    await key('Enter', window);
    expect(view.commands.selects).toHaveLength(1);
  });

  it('lets go of a set moment with End', async () => {
    const view = await mount({ agents: afternoon() });
    await setMoment(view, NOW - 6 * MIN);
    expect(view.root.querySelector('.vf-monitor-spend-back')).not.toBeNull();
    await act(async () => {
      view.view.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    });
    expect(view.root.querySelector('.vf-monitor-spend-back')).toBeNull();
  });

  it('says so when there is nothing to draw, in its own words and its own class', async () => {
    const view = await mount();
    expect(view.root.querySelector('.vf-monitor-spend-empty')?.textContent).toBe(
      'NO ACTIVE AGENTS' + 'Launch an agent from a terminal pane.',
    );
    expect(view.root.querySelector('.vf-monitor-empty')).toBeNull();
  });
});

// Item 291 (James's A on each of item 285's five marks, 2026-11-10): at a held moment and at a narrow stage, the
// view keeps its words apart. A moment is held with a press, as a person holds one (`setMoment`).
describe('the spend view at a held moment and at a narrow stage (item 291)', () => {
  it('stands the Now button under the chart’s caption, 4 px clear of its line (291 · 3)', async () => {
    const view = await mount({ agents: afternoon() });
    const g = geometryFor(WIDE.width, WIDE.height);
    await setMoment(view, NOW - 6 * MIN);
    const back = view.root.querySelector<HTMLElement>('.vf-monitor-spend-back')!;
    const caption = view.root.querySelector<HTMLElement>('.vf-monitor-spend-colcap')!;
    expect(back.style.top).toBe(`${g.y0 + 22}px`);
    // The caption's one line is 10 px tall (spend.css, `10px/1`).
    const captionFoot = Number.parseFloat(caption.style.top) + 10;
    expect(Number.parseFloat(back.style.top) - captionFoot).toBeGreaterThanOrEqual(4);
  });

  it('lifts the money axis’s $0 clear of now’s chip at the plot’s corner (291 · 4)', async () => {
    const view = await mount({ agents: afternoon() });
    const g = geometryFor(WIDE.width, WIDE.height);
    const zero = view.root.querySelector<HTMLElement>('.vf-monitor-spend-y span')!;
    const chip = view.root.querySelector<HTMLElement>('.vf-monitor-spend-x .vf-monitor-spend-chip')!;
    expect(zero.textContent).toBe('$0');
    expect(zero.style.top).toBe(`${g.y1 - 11}px`);
    // Its 14 px line (spend.css) ends above the chip's top: the two boxes do not meet.
    expect(Number.parseFloat(zero.style.top) + 14).toBeLessThan(Number.parseFloat(chip.style.top));
  });

  it('says a moment’s burn without “then”: by when, and how fast, held or pointed (291 · 1)', async () => {
    const view = await mount({ agents: afternoon() });
    const moment = NOW - 6 * MIN;
    const burn = new RegExp(`^by ${formatClock(moment)} · \\$[\\d.]+/hr$`);
    // A pointer resting on the chart sets the moment too, unheld: the same words (Q1, as leant: any moment).
    await pointAt(view, moment);
    expect(text(view.root, '.vf-monitor-spend-cap b')[0]).toMatch(burn);
    await setMoment(view, moment);
    expect(text(view.root, '.vf-monitor-spend-cap b')[0]).toMatch(burn);
  });

  it('heads the money column alone at a moment once every row had started, held or pointed (291 · 2)', async () => {
    const view = await mount({ agents: afternoon() });
    // changelog, the afternoon's youngest, was born 4.5 minutes before now: 4 minutes before, every row had started.
    const moment = NOW - 4 * MIN;
    const head = ['', `Total by ${formatClock(moment)}`];
    // A pointer resting on the chart sets the moment too, unheld: the same head (Q1, as leant: any moment).
    await pointAt(view, moment);
    expect(text(view.root, '.vf-monitor-spend-head span')).toEqual(head);
    await setMoment(view, moment);
    expect(text(view.root, '.vf-monitor-spend-head span')).toEqual(head);
  });

  it('keeps who had started beside “Total by <clock>” at a held moment, at the narrowest plate (291 · 2)', async () => {
    // Before changelog's birth (4.5 minutes before now) one row had not started: the count stands, as it did. happy-dom
    // applies no stylesheet, so the 8 px between the two and the first one's cut are the sheet test's.
    const view = await mount({ agents: afternoon() }, NARROW);
    const moment = NOW - 6 * MIN;
    await setMoment(view, moment, NARROW);
    expect(text(view.root, '.vf-monitor-spend-head span')).toEqual([
      '9 of 10 started',
      `Total by ${formatClock(moment)}`,
    ]);
  });

  it('says the chart’s window short where the long words overrun the plot: the phone’s 402 (291 · 3b)', async () => {
    const view = await mount({ agents: afternoon() }, PHONE);
    expect(text(view.root, '.vf-monitor-spend-colcap')).toEqual(['Last 10 minutes']);
  });

  it('keeps the long words wherever they fit: Godview’s compact stage, narrow but roomy (291 · 3b)', async () => {
    const view = await mount({ agents: afternoon() }, GODVIEW_COMPACT);
    expect(text(view.root, '.vf-monitor-spend-colcap')).toEqual(['Spent in the last 10 minutes']);
  });
});

describe('the spend view over a window its host lends', () => {
  const HOUR = 60 * MIN;
  const DAY = 24 * HOUR;
  const WEEK = spendSince('7d', NOW);
  const hour = (t: number): number => Math.floor(t / HOUR) * HOUR;
  const lend = (span: MonitorSpendSpan, sessions: SpendLineView[] = [], extra: Partial<MonitorSpend> = {}) => ({
    spend: { span, ...spendWindow(span, NOW), sessions, ...extra } satisfies MonitorSpend,
  });
  /** The afternoon's rows on this desktop, their figures their sessions' records'. */
  const recorded = (): AgentView[] =>
    afternoon()
      .filter((agent) => agent.device.self)
      .map((agent) => (agent.cost ? { ...agent, cost: { ...agent.cost, recorded: true } } : agent));
  const session = (key: string, extra: Partial<SpendLineView>): SpendLineView => ({
    key,
    provider: 'Claude Code',
    colour: 'rgb(200, 80, 40)',
    coverage: 'complete',
    steps: [],
    ...extra,
  });
  /** vibe-field's week, and that of a session that closed three days ago. */
  const week = (): SpendLineView[] => [
    session('claude:held', { id: 'vibe-field', steps: [{ at: hour(NOW - 3 * HOUR), usd: 5 }] }),
    session('claude:gone', {
      title: 'Split the invoice writer',
      project: { name: 'billing-api', seq: 3 },
      steps: [
        { at: hour(NOW - 5 * DAY), usd: 10 },
        { at: hour(NOW - 3 * DAY), usd: 12 },
      ],
    }),
  ];
  const input = (extra: Partial<Parameters<typeof fixtureInput>[0]>): MonitorViewInput =>
    fixtureInput({ parameters: PARAMETERS, agents: recorded(), ...extra });
  const windows = (view: Mounted): HTMLButtonElement[] => [
    ...view.root.querySelectorAll<HTMLButtonElement>('[aria-label="How far back"] button'),
  ];
  const choose = (view: Mounted, label: string) =>
    act(async () =>
      windows(view)
        .find((button) => button.textContent === label)!
        .click(),
    );
  const caption = (view: Mounted): string[] => text(view.root, '.vf-monitor-spend-colcap');
  /** The view on the week, its host's answer in. */
  const mountWeek = async (sessions = week(), extra: Partial<MonitorSpend> = {}, box = WIDE): Promise<Mounted> => {
    const view = await mount({ agents: recorded(), capabilities: lend('10m') }, box);
    await choose(view, '7d');
    await view.update(input({ capabilities: lend('7d', sessions, extra) }));
    return view;
  };

  it('offers four windows, tells its host the one chosen, and captions the one it draws until the answer is in', async () => {
    const view = await mount({ agents: recorded(), capabilities: lend('10m') });
    const pressed = () => windows(view).map((button) => [button.textContent, button.getAttribute('aria-pressed')]);
    expect(pressed()).toEqual([
      ['10m', 'true'],
      ['1h', 'false'],
      ['Today', 'false'],
      ['7d', 'false'],
    ]);
    expect(view.commands.reports).toEqual([{ spendSpan: '10m' }]);
    await choose(view, '7d');
    expect(view.commands.reports.at(-1)).toEqual({ spendSpan: '7d' });
    expect(pressed().at(-1)).toEqual(['7d', 'true']);
    expect(caption(view)).toEqual(['Spent in the last 10 minutes']);
    await view.update(input({ capabilities: lend('7d', week()) }));
    expect(caption(view)).toEqual(['Spent in the last 7 days']);
    expect(view.view.getAttribute('aria-label')).toContain('spent in the last 7 days');
    for (const [span, words] of [
      ['1h', 'Spent in the last hour'],
      ['today', 'Spent today'],
    ] as const) {
      await view.update(input({ capabilities: lend(span) }));
      expect(caption(view)).toEqual([words]);
    }
  });

  it('is back on the ten minutes at once when they are chosen, and when its host stops lending', async () => {
    const view = await mountWeek();
    await choose(view, '10m');
    expect(caption(view)).toEqual(['Spent in the last 10 minutes']);
    await choose(view, '7d');
    expect(caption(view)).toEqual(['Spent in the last 7 days']);
    await view.update(input({ capabilities: {} }));
    expect(caption(view)).toEqual(['Spent in the last 10 minutes']);
    expect(windows(view)).toEqual([]);
  });

  it('draws the week on its own scale, a session no row holds on it too, and names every midnight', async () => {
    const view = await mountWeek();
    // The money axis tops the most any session spent in the week, one no row holds among them: $22.
    expect(text(view.root, '.vf-monitor-spend-y span').at(-1)).toBe('$25');
    // Every day's midnight is on the axis, by its name.
    const days = [...view.root.querySelectorAll('.vf-monitor-spend-x span:not(.vf-monitor-spend-chip)')];
    expect(days.length).toBeGreaterThanOrEqual(5);
    expect(days.every((day) => /\p{L}/u.test(day.textContent ?? ''))).toBe(true);
  });

  describe('its list', () => {
    const head = (view: Mounted): string[] => text(view.root, '.vf-monitor-spend-head span');
    const dayClock = (t: number): string =>
      `${new Date(t).toLocaleDateString(undefined, { weekday: 'short' })} ${formatClock(t)}`;
    const key = (view: Mounted, name: string) =>
      act(async () => view.view.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true })));
    /** More sessions than the list has rows for. */
    const long = (): SpendLineView[] => [
      ...week(),
      ...Array.from({ length: 30 }, (_, n) =>
        session(`claude:${n}`, { steps: [{ at: hour(NOW - 2 * DAY), usd: 6 + n }] }),
      ),
    ];

    it('is the chart’s lines, most spent in the window first, and its rows add up to the big number', async () => {
      const view = await mountWeek();
      expect(head(view)).toEqual(['By spend', 'Last 7 days']);
      expect(rowIds(view.root).slice(0, 2)).toEqual(['claude:gone', 'vibe-field']);
      const figures = rowIds(view.root).map((id) => figure(rowOf(view.root, id)));
      // The agents that spent nothing in it keep their rows, and the one nothing prices its place at the foot.
      expect(figures).toEqual(['~$22.00', '~$5.00', ...new Array<string>(7).fill('~$0.00'), '—']);
      expect(rowIds(view.root).at(-1)).toBe('swarm-lab');
      expect(text(view.root, '.vf-monitor-spend-big')).toEqual(['~$27.00']);
      // An agent's row says what it does now, as ever.
      expect(stateText(rowOf(view.root, 'rosetta-grants'))).toBe('waiting · 3m');
    });

    it('is each run’s total again over the ten minutes, whoever else spent in them', async () => {
      const gone = session('claude:gone', { steps: [{ at: NOW - 5 * MIN, usd: 3 }] });
      const view = await mountWeek();
      await choose(view, '10m');
      await view.update(input({ capabilities: lend('10m', [gone]) }));
      expect(head(view)).toEqual(['By spend', 'Total']);
      expect(rowIds(view.root)).not.toContain('claude:gone');
      expect(figure(rowOf(view.root, 'vibe-field'))).toBe(est(spendSet(recorded(), NOW).lines[0]!.total, false));
    });

    it('heads the money with the window, and at a moment with the moment', async () => {
      const view = await mountWeek();
      for (const [span, words] of [
        ['1h', 'Last hour'],
        ['today', 'Today'],
      ] as const) {
        await view.update(input({ capabilities: lend(span) }));
        expect(head(view)).toEqual(['By spend', words]);
      }
      await view.update(input({ capabilities: lend('7d', week()) }));
      await setMoment(view, NOW - 4 * DAY, WIDE, WEEK);
      expect(head(view)).toEqual(['1 of 10 started', `Spent by ${dayClock(NOW - 4 * DAY)}`]);
    });

    it('names a session no row holds by its project, says what it was about and until when it spent, and opens nothing', async () => {
      const view = await mountWeek();
      const row = rowOf(view.root, 'claude:gone');
      expect(row.querySelector('.vf-monitor-spend-name')?.textContent).toBe('billing-api');
      expect(row.querySelector('.vf-monitor-spend-task')?.textContent).toBe('Split the invoice writer');
      expect(stateText(row)).toBe(`until ${dayClock(hour(NOW - 3 * DAY) + HOUR)}`);
      expect(row.tagName).toBe('DIV');
      await act(async () => row.click());
      await key(view, 'ArrowDown');
      expect(row.className).toContain('is-focus');
      await key(view, 'Enter');
      expect(view.commands.selects).toEqual([]);
      await key(view, 'ArrowDown');
      await key(view, 'Enter');
      expect(view.commands.selects).toEqual(['vibe-field']);
      // One line where the terminals are up.
      const small = await mountWeek(week(), {}, { width: 1178, height: 298 });
      const one = rowOf(small.root, 'claude:gone');
      expect(one.querySelector('.vf-monitor-spend-name')?.textContent).toBe('billing-api · Split the invoice writer');
    });

    it('says “until now” of a session still spending in the last step: it may run in a terminal of its own', async () => {
      const view = await mountWeek([session('claude:outside', { steps: [{ at: hour(NOW), usd: 2 }] })]);
      expect(stateText(rowOf(view.root, 'claude:outside'))).toBe('until now');
    });

    it('reads a moment in every row: not begun, spending, and done', async () => {
      const view = await mountWeek();
      const at = async (t: number) => {
        await setMoment(view, t, WIDE, WEEK);
        const row = rowOf(view.root, 'claude:gone');
        return [figure(row), stateText(row)];
      };
      const first = hour(NOW - 5 * DAY);
      expect(await at(NOW - 6 * DAY)).toEqual(['—', `starts ${dayClock(first)}`]);
      expect(rowOf(view.root, 'claude:gone').className).toContain('is-before');
      expect(await at(NOW - 4 * DAY)).toEqual(['~$10.00', '']);
      const [spent, burn] = await at(hour(NOW - 3 * DAY) + HOUR / 2);
      expect(Number(spent!.slice(2))).toBeCloseTo(16, 0);
      expect(burn).toBe('$12/hr');
      expect(await at(NOW - 2 * DAY)).toEqual(['~$22.00', `until ${dayClock(hour(NOW - 3 * DAY) + HOUR)}`]);
      expect(rowIds(view.root)[0]).toBe('claude:gone');
    });

    it('lights a line from its row and a row from its line, a session no row holds too', async () => {
      const view = await mountWeek();
      const row = rowOf(view.root, 'claude:gone');
      await act(async () => row.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerId: 1 })));
      expect(row.className).toContain('is-hot');
      expect(text(view.root, '.vf-monitor-spend-tag')).toEqual(['Split the invoice writer · ~$22.00']);
      expect(rowOf(view.root, 'vibe-field').className).toContain('is-dim');
      // From the chart: four days ago its line stood at $10.
      const g = geometryFor(WIDE.width, WIDE.height);
      const clientX = g.x0 + ((NOW - 4 * DAY - WEEK) / (NOW - WEEK)) * (g.x1 - g.x0);
      const clientY = g.y1 - (10 / moneyScale(22, false).max) * (g.y1 - g.y0);
      const hit = view.root.querySelector('.vf-monitor-spend-hit')!;
      await act(async () => hit.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerId: 1 })));
      expect(row.className).not.toContain('is-hot');
      await act(async () =>
        hit.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX, clientY, pointerId: 1 })),
      );
      expect(row.className).toContain('is-hot');
    });

    it('puts a row nobody has a figure for at the foot, where it still says what it does now', async () => {
      const peer = (id: string): AgentView => ({
        ...recorded().find((agent) => agent.id === 'rosetta-grants')!,
        id,
        device: { id: 'tower', name: 'tower', self: false },
      });
      const view = await mountWeek();
      await view.update(input({ agents: [...recorded(), peer('peer')], capabilities: lend('7d', week()) }));
      expect(rowIds(view.root).slice(-2)).toEqual(['peer', 'swarm-lab']);
      const row = rowOf(view.root, 'peer');
      expect(figure(row)).toBe('—');
      expect(row.querySelector('.vf-monitor-spend-task')?.textContent).toBe('Codex · not recorded');
      expect(stateText(row)).toBe('waiting · 3m');
      // Many would leave the sessions no room: a third of the list at most stands there, the rest end the sequence.
      const many = Array.from({ length: 12 }, (_, n) => peer(`peer-${n}`));
      await view.update(input({ agents: [...recorded(), ...many], capabilities: lend('7d', week()) }));
      expect(rowIds(view.root).slice(-4)).toEqual(['peer-9', 'peer-10', 'peer-11', 'swarm-lab']);
      expect(rowOf(view.root, 'peer-9').className).toContain('is-none');
      const inSight = [...view.root.querySelectorAll<HTMLElement>('.vf-monitor-spend-row')].filter(
        (row) => !row.hidden,
      );
      expect(inSight.slice(-3).map((row) => row.dataset.id)).toEqual(['peer-10', 'peer-11', 'swarm-lab']);
      expect(rowOf(view.root, 'claude:gone').hidden).toBe(false);
      expect(rowOf(view.root, 'vibe-field').hidden).toBe(false);
    });

    it('docks the waiting rows a long week leaves out', async () => {
      const view = await mountWeek(long());
      expect(rowIds(view.root)[0]).toBe('claude:29');
      expect(text(view.root, '.is-rest .vf-monitor-spend-name')[0]).toMatch(/^\d+ more below · scroll$/);
      const docked = [...view.root.querySelectorAll<HTMLElement>('.is-docked')].map((row) => row.dataset.id);
      expect(docked).toEqual(['rosetta-docs', 'billing-api']);
      expect(text(view.root, '.is-rest .vf-monitor-spend-v')).toEqual(['1 more waiting']);
    });

    it('starts at the top in another window, and lets go of a row that has none there', async () => {
      const view = await mountWeek(long());
      for (let n = 0; n < 20; n += 1) await key(view, 'ArrowDown');
      expect(rowOf(view.root, 'claude:29').hidden).toBe(true);
      expect(view.root.querySelector('.is-dim')).not.toBeNull();
      await view.update(input({ capabilities: lend('1h', week().slice(0, 1)) }));
      expect(view.root.querySelector('.is-dim')).toBeNull();
      await view.update(input({ capabilities: lend('7d', long()) }));
      expect(rowOf(view.root, 'claude:29').hidden).toBe(false);
    });
  });

  describe('its big number', () => {
    const running = (): AgentView => recorded().find((agent) => agent.id === 'vibe-field')!;
    const big = (view: Mounted): string => text(view.root, '.vf-monitor-spend-big')[0]!;
    const burn = (view: Mounted): string => text(view.root, '.vf-monitor-spend-cap b')[0]!;
    const what = (view: Mounted): string[] => text(view.root, '.vf-monitor-spend-cap i');
    /** One running agent, hours old, over the week. */
    const mountOne = async (sessions = week(), extra: Partial<MonitorSpend> = {}, agents = [running()], box = WIDE) => {
      const view = await mountWeek(sessions, extra, box);
      await view.update(input({ agents, capabilities: lend('7d', sessions, extra) }));
      return view;
    };

    it('is what every line had spent in the window by the moment, a session no row holds too', async () => {
      const view = await mountOne();
      expect(big(view)).toBe('~$27.00');
      expect(what(view)).toEqual(['in the last 7 days, at API prices']);
      // Before the running one began.
      await setMoment(view, NOW - 4 * DAY, WIDE, WEEK);
      expect(big(view)).toBe('~$10.00');
      expect(what(view)).toEqual(['in the last 7 days, at API prices']);
      await setMoment(view, NOW - 6 * DAY, WIDE, WEEK);
      expect(big(view)).toBe('~$0.00');
      for (const [span, words] of [
        ['1h', 'in the last hour, at API prices'],
        ['today', 'today, at API prices'],
      ] as const) {
        await view.update(input({ agents: [running()], capabilities: lend(span) }));
        expect(what(view)).toEqual([words]);
      }
    });

    it('is the same on a narrow stage', async () => {
      const view = await mountOne(week(), {}, [running()], NARROW);
      expect(big(view)).toBe('~$27.00');
    });

    it('has a plus where a line went partly unpriced in the window, a priced agent has none, or the answer was cut short', async () => {
      const [held, gone] = week() as [SpendLineView, SpendLineView];
      const peer = { ...running(), id: 'peer', device: { id: 'tower', name: 'tower', self: false } };
      const partly = { ...running(), cost: { ...running().cost!, coverage: 'partial' as const } };
      const read = async (...given: Parameters<typeof mountOne>): Promise<string> => big(await mountOne(...given));
      expect(await read([held, { ...gone, coverage: 'partial' }])).toBe('~$27.00+');
      expect(await read([{ ...held, coverage: 'partial' }, gone])).toBe('~$27.00+');
      expect(await read([{ ...held, coverage: 'unavailable', steps: [] }, gone])).toBe('~$22.00+');
      expect(await read([held, gone], {}, [running(), peer])).toBe('~$27.00+');
      expect(await read([held, gone], { truncated: true })).toBe('~$27.00+');
      // Nothing prices a session no row holds: it has no line, and nothing else says it is left out.
      expect(await read([held, gone, session('claude:unpriced', { coverage: 'unavailable' })])).toBe('~$27.00+');
      // An agent nothing prices is named beside the number: its own session adds no plus.
      const unpriced = recorded().find((agent) => agent.id === 'swarm-lab')!;
      const its = session('grok:its', { id: 'swarm-lab', coverage: 'unavailable' });
      expect(await read([held, gone, its], {}, [running(), unpriced])).toBe('~$27.00');
      // A run that went partly unpriced before the window is whole in it.
      expect(await read([held, gone], {}, [partly])).toBe('~$27.00');
    });

    it('burns at now as the agents do, and at a moment as every line did', async () => {
      // One runs elsewhere too, and spends as this is read.
      const elsewhere = session('codex:elsewhere', { steps: [{ at: hour(NOW), usd: 6 }] });
      const view = await mountOne([...week(), elsewhere]);
      expect(burn(view)).toBe('$0/hr now');
      await setMoment(view, hour(NOW - 3 * DAY) + HOUR / 2, WIDE, WEEK);
      expect(burn(view)).toMatch(/ · \$12\/hr$/);
    });

    it('stays each run’s total over the last ten minutes, whoever else spent in them', async () => {
      const gone = session('claude:gone', { steps: [{ at: NOW - 5 * MIN, usd: 3 }] });
      const view = await mount({ agents: [running()], capabilities: lend('10m', [gone]) });
      expect(big(view)).toBe(est(running().cost!.usd, false));
      expect(what(view)).toEqual(['since each agent started, at API prices']);
    });
  });

  it('draws a session no row holds, and names it where it is pointed at; a click there opens nothing', async () => {
    const view = await mountWeek();
    const g = geometryFor(WIDE.width, WIDE.height);
    // Four days ago it stood at $10, between its two days' work.
    const at = NOW - 4 * DAY;
    const { max } = moneyScale(22, false);
    const init = {
      bubbles: true,
      cancelable: true,
      clientX: g.x0 + ((at - WEEK) / (NOW - WEEK)) * (g.x1 - g.x0),
      clientY: g.y1 - (10 / max) * (g.y1 - g.y0),
      button: 0,
      pointerId: 1,
    };
    const hit = view.root.querySelector('.vf-monitor-spend-hit')!;
    await act(async () => hit.dispatchEvent(new PointerEvent('pointermove', init)));
    expect(text(view.root, '.vf-monitor-spend-tag')).toEqual(['Split the invoice writer · ~$10.00']);
    await act(async () => {
      hit.dispatchEvent(new PointerEvent('pointerdown', init));
      hit.dispatchEvent(new PointerEvent('pointerup', init));
    });
    expect(view.commands.selects).toEqual([]);
    expect(view.root.querySelector('.vf-monitor-spend-back')).not.toBeNull();
  });

  it('reaches a steep line from beside it: how near is the distance to the line, not straight up or down', async () => {
    const view = await mountWeek();
    const g = geometryFor(WIDE.width, WIDE.height);
    const hit = view.root.querySelector('.vf-monitor-spend-hit')!;
    const point = (t: number, usd: number, beside: number) =>
      act(async () =>
        hit.dispatchEvent(
          new PointerEvent('pointermove', {
            bubbles: true,
            clientX: g.x0 + ((t - WEEK) / (NOW - WEEK)) * (g.x1 - g.x0) + beside,
            clientY: g.y1 - (usd / moneyScale(22, false).max) * (g.y1 - g.y0),
            pointerId: 1,
          }),
        ),
      );
    const tag = () => text(view.root, '.vf-monitor-spend-tag');
    // Halfway up its last hour's climb, from $10 to $22 in under five pixels of the week.
    const climb = hour(NOW - 3 * DAY) + HOUR / 2;
    await point(climb, 16, 10);
    expect(tag()).toEqual(['Split the invoice writer · ~$22.00']);
    await point(climb, 16, -10);
    expect(tag()).toEqual(['Split the invoice writer · ~$10.00']);
    await point(climb, 16, 24);
    expect(tag()).toEqual([]);
  });

  it('stands a tag on the side of its point that has the room: never over the money, never past the left edge', async () => {
    const early = hour(NOW - 6.8 * DAY);
    const view = await mountWeek([...week(), session('claude:early', { steps: [{ at: early, usd: 20 }] })]);
    const tag = () => view.root.querySelector<HTMLElement>('.vf-monitor-spend-tag')!;
    const leftOf = (): boolean => tag().style.transform.includes('- 100%');
    // A head's tag stands at its left, and by the left edge at its right.
    const g = geometryFor(WIDE.width, WIDE.height);
    const x = g.x0 + ((early + HOUR - WEEK) / (NOW - WEEK)) * (g.x1 - g.x0);
    const y = g.y1 - (20 / moneyScale(22, false).max) * (g.y1 - g.y0);
    const hit = view.root.querySelector('.vf-monitor-spend-hit')!;
    await act(async () =>
      hit.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: x, clientY: y, pointerId: 1 })),
    );
    expect(tag().textContent).toBe('Claude Code · ~$20.00');
    expect(leftOf()).toBe(false);
    // A start's stands at its right, and by now at its left: most of a week's rows began today.
    await setMoment(view, NOW - 6 * DAY, WIDE, WEEK);
    const row = rowOf(view.root, 'vibe-field');
    await act(async () => row.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerId: 1 })));
    expect(tag().textContent).toMatch(/^starts /);
    expect(leftOf()).toBe(true);
  });

  it('says a moment of the week with its day', async () => {
    const view = await mountWeek();
    const moment = NOW - 2.5 * DAY;
    await setMoment(view, moment, WIDE, WEEK);
    const day = `${new Date(moment).toLocaleDateString(undefined, { weekday: 'short' })} ${formatClock(moment)}`;
    expect(text(view.root, '.vf-monitor-spend-chip.is-moment')).toEqual([day]);
    expect(text(view.root, '.vf-monitor-spend-head span').at(-1)).toBe(`Spent by ${day}`);
    expect(text(view.root, '.vf-monitor-spend-cap b')[0]).toMatch(new RegExp(`^by ${day} · `));
    const born = NOW - 4.5 * MIN;
    const start = `${new Date(born).toLocaleDateString(undefined, { weekday: 'short' })} ${formatClock(born)}`;
    expect(stateText(rowOf(view.root, 'changelog'))).toBe(`starts ${start}`);
  });

  it('on a small stage says the day alone in the list and the hero, where a whole moment leaves a name no room', async () => {
    const view = await mountWeek(week(), {}, NARROW);
    const moment = NOW - 2.5 * DAY;
    await setMoment(view, moment, NARROW, WEEK);
    const day = (t: number): string => new Date(t).toLocaleDateString(undefined, { weekday: 'short' });
    expect(text(view.root, '.vf-monitor-spend-head span').at(-1)).toBe(`Spent by ${day(moment)}`);
    expect(text(view.root, '.vf-monitor-spend-cap b')[0]).toMatch(new RegExp(`^by ${day(moment)} · `));
    expect(figure(rowOf(view.root, 'changelog'))).toBe(`starts ${day(NOW - 4.5 * MIN)}`);
    // The chart still says it whole.
    expect(text(view.root, '.vf-monitor-spend-chip.is-moment')).toEqual([`${day(moment)} ${formatClock(moment)}`]);
  });

  it('says how many sessions it draws when the answer was cut short', async () => {
    const view = await mountWeek(week(), { truncated: true });
    expect(caption(view)).toEqual(['Spent in the last 7 days · top 2 sessions']);
  });

  it('gives Return to the button it is pressed on, a window or the Now pill, never to the agent in focus', async () => {
    const view = await mount({ agents: recorded(), capabilities: lend('10m') });
    const key = async (name: string, target: Element): Promise<KeyboardEvent> => {
      const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true });
      await act(async () => target.dispatchEvent(event));
      return event;
    };
    await key('ArrowDown', view.view);
    await setMoment(view, NOW - 6 * MIN);
    // Left to the button, whose click it is.
    for (const button of [windows(view)[1]!, view.root.querySelector('.vf-monitor-spend-back')!])
      expect((await key('Enter', button)).defaultPrevented).toBe(false);
    expect(view.commands.selects).toEqual([]);
    expect((await key('Enter', view.view)).defaultPrevented).toBe(true);
    expect(view.commands.selects).toHaveLength(1);
  });

  describe('the lab’s made-up record', () => {
    const labWeek = () => {
      const world = spendAfternoon(NOW);
      const record = spendRecord(world, spendWindow('7d', NOW));
      const sessions = record.sessions.map((each) => ({ ...each, colour: 'rgb(1, 2, 3)' }));
      return spendSet(recordedRows(spendRows(world, NOW)), NOW, { ...record, span: '7d', sessions });
    };

    it('is of the same afternoon its rows hold: over the week each line ends at its row’s total', () => {
      const drawn = labWeek().lines.filter((line) => line.recorded);
      expect(drawn).toHaveLength(8);
      for (const line of drawn) expect(spentAt(line, WEEK, NOW)).toBeCloseTo(line.total, 6);
    });

    it('has a real week’s shape: half its sessions stop for a night or longer and go on, one of them into a row', () => {
      const { lines, others } = labWeek();
      const stopped = ({ points }: SpendCurve): number =>
        Math.max(...points.slice(1).map(({ t, v }, n) => (v === points[n]!.v ? t - points[n]!.t : 0)));
      expect(others.length).toBeGreaterThan(20);
      expect(others.filter((other) => stopped(other) >= 6 * HOUR).length).toBeGreaterThanOrEqual(others.length / 2);
      const resumed = lines.find((line) => line.id === 'vibe-field')!;
      expect(stopped(resumed)).toBeGreaterThan(DAY);
      expect(resumed.bornMs).toBeLessThan(resumed.agent.createdAt - DAY);
      // The dearest has closed.
      const dearest = Math.max(...others.map((other) => other.total));
      expect(dearest).toBeGreaterThan(Math.max(...lines.map((line) => line.total)));
    });
  });

  it('is not an empty stage while it draws sessions no row holds', async () => {
    const view = await mountWeek();
    await view.update(input({ agents: [], capabilities: lend('7d', week()) }));
    expect(view.root.querySelector('.vf-monitor-spend-empty')).toBeNull();
    await view.update(input({ agents: [], capabilities: lend('7d') }));
    expect(view.root.querySelector('.vf-monitor-spend-empty')).not.toBeNull();
  });
});

describe('the spend view’s motion', () => {
  it('waves a waiting head on the frame loop while motion is on', async () => {
    const view = await mount({ agents: afternoon() });
    expect(view.view.dataset.motion).toBe('on');
    expect(frames.pending).toBeGreaterThan(0);
    calls.length = 0;
    await act(async () => frames.step(4));
    // Two heads wait (a question and a permission) and one reply is unseen: their rings move.
    expect(calls.filter((call) => call.op === 'arc').length).toBeGreaterThan(0);
    expect(frames.pending).toBeGreaterThan(0);
  });

  it('still (animations off, or motion reduced) it asks for no frame and nothing glides', async () => {
    for (const theme of [fixtureTheme('dark', { animations: false }), fixtureTheme('dark', { reducedMotion: true })]) {
      const view = await mount({ agents: afternoon(), theme });
      await act(async () => frames.step(3));
      expect(frames.pending).toBe(0);
      expect(view.view.dataset.motion).toBe('off');
      await act(async () => view.instance.unmount());
      mounted.splice(mounted.indexOf(view), 1);
      view.root.remove();
      restore();
      restore = () => undefined;
    }
  });

  it('starts the loop when motion comes back, and stops it when it goes', async () => {
    const view = await mount({ agents: afternoon(), theme: fixtureTheme('dark', { animations: false }) });
    await act(async () => frames.step(2));
    expect(frames.pending).toBe(0);
    await view.update(fixtureInput({ parameters: PARAMETERS, agents: afternoon(), theme: fixtureTheme('dark') }));
    expect(frames.pending).toBeGreaterThan(0);
    await view.update(
      fixtureInput({
        parameters: PARAMETERS,
        agents: afternoon(),
        theme: fixtureTheme('dark', { reducedMotion: true }),
      }),
    );
    await act(async () => frames.step(3));
    expect(frames.pending).toBe(0);
  });

  it('asks for no frame while nothing waves, motion on, and runs the loop once a head waits', async () => {
    // The stage is the root as it lays out, so the first render and the measured one draw one scale: nothing eases.
    const stage = {
      width: WIDE.width,
      height: WIDE.height,
      insets: { top: 0, right: 0, bottom: 0, left: 0 },
      obstacles: [],
    };
    // The afternoon's own rows, no head waiting and no reply unseen: nothing on the chart moves. Publishing the
    // afternoon moves no scale either, so the frame it then asks for is the loop's alone.
    const calm = afternoon().map((agent): AgentView => ({
      ...agent,
      status: agent.status === 'blocked' ? 'idle' : agent.status,
      unread: false,
      wait: undefined,
    }));
    const view = await mount({ agents: calm, stage });
    expect(view.view.dataset.motion).toBe('on');
    await act(async () => frames.step(2));
    expect(frames.pending).toBe(0);
    await view.update(fixtureInput({ parameters: PARAMETERS, agents: afternoon(), stage }));
    expect(frames.pending).toBeGreaterThan(0);
  });

  it('rests out of sight: no clock, no paint and no frame; shown, it paints once, at now, and keeps time again', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const view = await mount({ agents: afternoon(), theme: fixtureTheme('dark', { hidden: true }) });
    const paints = (): number => calls.filter((call) => call.op === 'clearRect').length;
    calls.length = 0;
    for (let step = 0; step < 4; step += 1) {
      clock.advance(30_000);
      await act(async () => {
        vi.advanceTimersByTime(30_000);
        frames.step();
      });
    }
    expect(paints()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(frames.pending).toBe(0);
    await view.update(fixtureInput({ parameters: PARAMETERS, agents: afternoon(), theme: fixtureTheme('dark') }));
    expect(paints()).toBe(1);
    // The one paint is of now, two minutes on, never of the moment the stage left sight.
    expect(view.root.querySelector('.vf-monitor-spend-chip')?.textContent).toBe(formatClock(clock.now()));
    expect(vi.getTimerCount()).toBe(1);
  });
});

describe('the view on its root', () => {
  it('scopes its stylesheet under its root class, and sets its own properties from its input (L18)', async () => {
    const stage = fixtureStage('default');
    const theme = fixtureTheme('dark');
    const view = await mount({ agents: afternoon(), stage, theme });
    expect(view.root.classList.contains(SPEND_ROOT_CLASS)).toBe(true);
    const style = view.view.style;
    expect(style.getPropertyValue('--mv-spend-inset-left')).toBe(`${stage.insets.left}px`);
    expect(style.getPropertyValue('--mv-spend-inset-top')).toBe('0px');
    expect(style.getPropertyValue('--mv-spend-list')).toBe('316px');
    expect(style.getPropertyValue('--mv-spend-select')).toBe(theme.tokens.swarm.blue);
    expect(style.getPropertyValue('--mv-spend-deep')).toBe(theme.tokens.stage);
    expect(style.getPropertyValue('--mv-spend-orange-ink')).toMatch(/^rgba\(/);
    expect(style.getPropertyValue('--mv-spend-green-ink')).toMatch(/^rgba\(/);
    expect(view.view.dataset.ground).toBe('dark');
    const row = rowOf(view.root, 'vibe-field');
    expect(row.style.getPropertyValue('--mv-spend-key')).toMatch(/^rgba\(/);
  });

  it('starts below the stage’s top inset, where a host keeps chrome over the stage (M58)', async () => {
    // VibeField's claims strip sits over the stage's top, and its stage says so as `insets.top`; puppeteer's passes 0.
    const compact = fixtureStage('compact');
    const view = await mount({ agents: afternoon(), stage: { ...compact, insets: { ...compact.insets, top: 40 } } });
    expect(view.view.style.getPropertyValue('--mv-spend-inset-top')).toBe('40px');
  });

  it('draws at the stage’s size until its root is laid out', async () => {
    const stage = fixtureStage('default');
    const view = await mount({ agents: afternoon(), stage }, { width: 0, height: 0 });
    // The list's column sits at the right of the stage past its chrome: 1280 − 216 wide, 316 px from its right.
    const head = view.root.querySelector<HTMLElement>('.vf-monitor-spend-head')!;
    const g = geometryFor(stage.width - stage.insets.left, stage.height);
    expect(head.style.transform).toBe(`translate(${g.lx0}px, ${g.ly0}px)`);
  });

  it('declares what it is to the bar and the audit: its mark, its keys, a clock at rest', () => {
    expect(SPEND_MANIFEST).toMatchObject({ id: 'spend', label: 'SPEND', sdk: 1, motion: { loops: true } });
    // A line climbing to a now line, its head a dot: the filled outlines of the 1.6 strokes, and the dot a disc (MV-D6).
    expect(SPEND_MANIFEST.mark.viewBox).toBe('0 0 24 24');
    expect(SPEND_MANIFEST.mark.paths).toHaveLength(3);
    expect(SPEND_MANIFEST.mark.paths[1]).toBe('M19.7 4L19.7 20A0.8 0.8 0 0 0 21.3 20L21.3 4A0.8 0.8 0 0 0 19.7 4Z');
    expect(SPEND_MANIFEST.mark.paths[2]).toBe('M14.8 9A2.2 2.2 0 1 0 19.2 9A2.2 2.2 0 1 0 14.8 9Z');
    expect(SPEND_MANIFEST.mark.paths[0]!.match(/M/g)).toHaveLength(3);
    expect(SPEND_MANIFEST.keys).toEqual([
      { key: 'ArrowUp', label: 'the agent above' },
      { key: 'ArrowDown', label: 'the agent below' },
      { key: 'Enter', label: 'open the agent in your pane' },
      { key: 'End', label: 'let go of a set moment (Now)' },
    ]);
    // Longer windows are a host's to lend; without them it draws the rows' ten minutes.
    expect(SPEND_MANIFEST.capabilities).toEqual({ optional: ['spend'] });
  });
});

describe('a line is its row alone (runtime only)', () => {
  it('draws a priced row from its cost alone, and keeps nothing a row said before', async () => {
    const steps = [...new Array<number>(18).fill(0), 0.2, 0];
    const lastStepAt = Math.floor(NOW / 30_000) * 30_000;
    const row = agentViewFixture({
      id: 'a',
      project: { name: 'solo', seq: 0 },
      status: 'working',
      createdAt: NOW - 60 * MIN,
      cost: { usd: 1.25, coverage: 'complete', series: { stepMs: 30_000, steps, lastStepAt } },
    });
    const view = await mount({ agents: [row] });
    expect(figure(rowOf(view.root, 'a'))).toBe('~$1.25');
    // A model that drops its series leaves a total alone: the row keeps its total, the chart its nothing.
    const bare = { ...row, cost: { usd: 1.25, coverage: 'complete' as const } };
    await view.update(fixtureInput({ parameters: PARAMETERS, agents: [bare] }));
    expect(figure(rowOf(view.root, 'a'))).toBe('~$1.25');
  });
});

// At a size, so the suite's every mount really lays out and paints, and the still cases prove the view itself asks for
// no next frame.
describe('at a size to draw at', () => {
  beforeAll(() => {
    size = { width: 1064, height: 320 };
  });
  afterAll(() => {
    size = { width: 0, height: 0 };
  });
  runConformance(spendMonitorView);
  // The same with a week lent: a row's session, one no row holds, and one nothing prices.
  const { since, stepMs } = spendWindow('7d', NOW);
  const steps = [
    { at: since + stepMs, usd: 3 },
    { at: since + 40 * stepMs, usd: 1 },
  ];
  const base = { provider: 'Claude Code', colour: 'rgb(200, 80, 40)' };
  describe('with spend lent', () => {
    runConformance(spendMonitorView, {
      capabilities: {
        spend: {
          span: '7d',
          ...spendWindow('7d', NOW),
          sessions: [
            { ...base, key: 'a', id: 'agent-01', coverage: 'complete', steps },
            { ...base, key: 'b', coverage: 'partial', steps },
            { ...base, key: 'c', coverage: 'unavailable', steps: [] },
          ],
        },
      },
    });
  });
});
