import { appendFile, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { tellChangedBrief } from './thread-brief.js';

const OLD = 'You keep the recipe book. Answer in one line.';
const NEW = 'You keep the recipe book. Answer in full.\nName your source.\n';
const TOLD = 'These are the current instructions for this conversation. They replace any you were given before.\n\n';

type Entry = readonly [type: string, payload: unknown];

const developer = (...texts: string[]) => ({
  type: 'message',
  role: 'developer',
  content: texts.map((text) => ({ type: 'input_text', text })),
});
/** A turn's context, as Codex tells it to a thread that has none: the brief beside Codex's own sections. */
const context = (brief: string): Entry[] => [
  ['response_item', developer(brief, '<permissions instructions>…')],
  ['turn_context', { cwd: '/x' }],
];
const user = (text: string): Entry => [
  'response_item',
  { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
];
const turn = (text = 'hello'): Entry[] => [
  ['event_msg', { type: 'task_started' }],
  ['turn_context', { cwd: '/x' }],
  user(text),
];
const told = (brief: string): Entry => ['response_item', developer(`${TOLD}${brief}`)];
/** What 0.179.0 records of a compaction: all the thread keeps, its context told anew. */
const compacted = (brief: string): Entry[] => [
  ['compacted', { message: 'so far', replacement_history: [user('hello')[1], developer(brief, '<skills>…')] }],
  ['turn_context', { cwd: '/x' }],
];

const rollout = async (entries: readonly Entry[]): Promise<string> => {
  const path = join(await mkdtemp(join(tmpdir(), 'codex-brief-')), 'rollout.jsonl');
  const lines = entries.map(([type, payload]) =>
    JSON.stringify({ timestamp: '2026-12-22T10:00:00.000Z', type, payload }),
  );
  await writeFile(path, `${lines.join('\n')}\n`);
  return path;
};

/** The texts a thread with this rollout is told at a resume that brings `brief`. */
async function tellings(entries: readonly Entry[], brief: string | undefined): Promise<string[]> {
  const texts: string[] = [];
  const request = (method: string, params?: unknown): Promise<unknown> => {
    const { threadId, items } = params as { threadId: string; items: ReturnType<typeof developer>[] };
    expect({ method, threadId, roles: items.map((item) => item.role) }).toEqual({
      method: 'thread/inject_items',
      threadId: 'th-1',
      roles: ['developer'],
    });
    texts.push(...items.flatMap((item) => item.content.map((part) => part.text)));
    return Promise.resolve({});
  };
  const unsaid = await tellChangedBrief({ request }, 'th-1', await rollout(entries), brief);
  expect(unsaid).toBeUndefined();
  return texts;
}

describe('the brief of a resumed thread', () => {
  it('is told once when another was heard, and not when it is the same', async () => {
    const begun = [...context(OLD), ...turn()];
    await expect(tellings(begun, OLD)).resolves.toEqual([]);
    await expect(tellings(begun, NEW)).resolves.toEqual([`${TOLD}${NEW}`]);
    await expect(tellings([...begun, told(NEW), ...turn()], NEW)).resolves.toEqual([]);
  });

  it('is what the thread heard last, so one that changed back is told again', async () => {
    const changed = [...context(OLD), ...turn(), told(NEW), ...turn()];
    await expect(tellings(changed, OLD)).resolves.toEqual([`${TOLD}${OLD}`]);
    await expect(tellings([...changed, told(OLD)], OLD)).resolves.toEqual([]);
    await expect(tellings([...changed, told(OLD)], NEW)).resolves.toEqual([`${TOLD}${NEW}`]);
  });

  it('is told to a thread that never had one', async () => {
    const plain: Entry[] = [['response_item', developer('<permissions instructions>…')], ...turn(NEW)];
    await expect(tellings(plain, NEW)).resolves.toEqual([`${TOLD}${NEW}`]);
  });

  it('is read from what a compaction kept, not from before it', async () => {
    const before = [...context(OLD), ...turn(), told(NEW), ...turn()];
    await expect(tellings([...before, ...compacted(NEW), ...turn()], NEW)).resolves.toEqual([]);
    await expect(tellings([...before, ...compacted(OLD)], NEW)).resolves.toEqual([`${TOLD}${NEW}`]);
  });

  it('is left to Codex in a thread without a context: the next turn tells all of it', async () => {
    // A compaction a person asks for leaves the context to the next turn before 0.179.0.
    const bare: Entry[] = [...context(OLD), ...turn(), ['compacted', { message: 'so far', replacement_history: [] }]];
    await expect(tellings(bare, NEW)).resolves.toEqual([]);
    await expect(tellings([...bare, ...context(NEW), ...turn()], NEW)).resolves.toEqual([]);
    await expect(tellings([['session_meta', { id: 'th-1' }]], NEW)).resolves.toEqual([]);
  });

  it('is told to a fork once: its rollout does not repeat what its parent heard', async () => {
    const fork: Entry[] = [['session_meta', { id: 'th-1', history_base: { thread_id: 'th-0' } }]];
    await expect(tellings(fork, OLD)).resolves.toEqual([`${TOLD}${OLD}`]);
    await expect(tellings([...fork, told(OLD), ...turn()], OLD)).resolves.toEqual([]);
  });

  it('is told again when the turns it was told among were taken back', async () => {
    const back: Entry[] = [
      ...context(OLD),
      ...turn(),
      told(NEW),
      ...turn(),
      ['event_msg', { type: 'thread_rolled_back', num_turns: 2 }],
    ];
    await expect(tellings(back, NEW)).resolves.toEqual([`${TOLD}${NEW}`]);
    await expect(tellings(back, OLD)).resolves.toEqual([`${TOLD}${OLD}`]);
  });

  it('is found whatever it holds, in lines longer than one read', async () => {
    // JSON may hold these two separators as they are, and `readline` ends a line at them.
    const brief = `Be kind.\u2028Be brief.\u2029${'é'.repeat(200_000)}`;
    await expect(tellings([...turn('x'.repeat(70_001)), ...context(brief), ...turn()], brief)).resolves.toEqual([]);
  });

  it('is found past a record that a crash tore', async () => {
    const path = await rollout([...context(OLD), ...turn()]);
    await appendFile(path, '{"type":"response_item","payload":{"role":"developer","content":[{"ty\n');
    await appendFile(path, `${JSON.stringify({ type: told(NEW)[0], payload: told(NEW)[1] })}\n`);
    const request = (): Promise<unknown> => Promise.reject(new Error('asked'));
    await expect(tellChangedBrief({ request }, 'th-1', path, NEW)).resolves.toBeUndefined();
  });

  it('is neither asked nor read of a run without one', async () => {
    const request = (): Promise<unknown> => Promise.reject(new Error('asked'));
    for (const none of [undefined, '', ' \n']) {
      await expect(tellChangedBrief({ request }, 'th-1', '/no/such/rollout.jsonl', none)).resolves.toBeUndefined();
    }
  });

  it.each([
    ['its rollout cannot be read', '/no/such/rollout.jsonl'],
    ['Codex does not take it', undefined],
  ])('is said to be untold when %s', async (_, path) => {
    const request = (): Promise<unknown> => Promise.reject(new Error('refused'));
    const at = path ?? (await rollout([...context(OLD), ...turn()]));
    await expect(tellChangedBrief({ request }, 'th-1', at, NEW)).resolves.toMatchObject({
      type: 'adapter:native-event',
      diagnostic: { code: 'codex-brief-untold' },
    });
  });
});
