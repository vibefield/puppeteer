/**
 * A brief that changed while its conversation was closed.
 *
 * Codex tells a thread its developer instructions with the rest of its context: when the thread begins, and anew after
 * each compaction. A resume that brings other ones changes what the next compaction tells and nothing before it
 * (0.179.0, 2026-12-22), so a conversation went on under the brief it last heard. Here the thread hears the new one at
 * the resume, as one developer message and no turn. Codex keeps that message until the next compaction, whose context
 * holds the new brief, so from there the new one stands alone.
 *
 * What the thread last heard is read from its rollout, so no host has to remember it. A fork's rollout does not repeat
 * what its parent heard: a fork is told at its first resume, though its brief may be the same.
 */

import { createReadStream } from 'node:fs';
import type { AgentEvent } from '@vibefield/puppeteer-core';
import type { AppServerClient } from '../transport/app-server-client.js';

/** What a brief told on its own begins with. A later resume knows the telling by these words, so they stay as they are. */
const TELLING = 'These are the current instructions for this conversation. They replace any you were given before.';

const rec = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

/** Only a newline ends a record: `readline` would also break one at the separators a JSON string may hold unescaped. */
async function* recordsOf(path: string): AsyncGenerator<Buffer> {
  let begun: Buffer[] = [];
  for await (const chunk of createReadStream(path) as AsyncIterable<Buffer>) {
    let from = 0;
    for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, from)) {
      yield Buffer.concat([...begun, chunk.subarray(from, end)]);
      begun = [];
      from = end + 1;
    }
    begun.push(chunk.subarray(from));
  }
}

/** A record torn by a crash says nothing, and those after it still do. */
function parsed(line: Buffer): unknown {
  try {
    return JSON.parse(line.toString('utf8'));
  } catch {
    return undefined;
  }
}

/** Whether the thread would go on under another brief than this one. In doubt it would: hearing one twice does no harm. */
async function goesOnUnderAnother(path: string, brief: string): Promise<boolean> {
  // A thread with none is told all of it at its next turn, the brief of the resume included.
  let hasContext = false;
  let inContext = false;
  /** Whether the last brief told on its own was this one. */
  let onItsOwn: boolean | undefined;
  const hear = (value: unknown): void => {
    const item = rec(value);
    if (item?.role !== 'developer' || !Array.isArray(item.content)) return;
    for (const part of item.content) {
      const text = rec(part)?.text;
      if (typeof text !== 'string') continue;
      if (text.trim() === brief) inContext = true;
      else if (text.startsWith(TELLING)) onItsOwn = text.slice(TELLING.length).trim() === brief;
    }
  };
  for await (const line of recordsOf(path)) {
    const entry = rec(parsed(line));
    const payload = rec(entry?.payload);
    switch (entry?.type) {
      case 'session_meta':
        hasContext ||= rec(payload?.history_base) !== undefined;
        break;
      case 'turn_context':
        hasContext = true;
        break;
      case 'response_item':
        hear(payload);
        break;
      case 'compacted':
        hasContext = inContext = false;
        onItsOwn = undefined;
        if (Array.isArray(payload?.replacement_history)) payload.replacement_history.forEach(hear);
        break;
      case 'event_msg':
        // How far back is not read, so a telling may be gone.
        if (payload?.type === 'thread_rolled_back') onItsOwn &&= false;
        break;
    }
  }
  return hasContext && !(onItsOwn ?? inContext);
}

/**
 * Tells a resumed thread the brief of its run, when it last heard another. A run without one reads and asks nothing.
 * Answers what to publish when that could not be done: the thread then goes on under what it heard.
 */
export async function tellChangedBrief(
  client: Pick<AppServerClient, 'request'>,
  threadId: string,
  path: string | undefined,
  instructions: string | undefined,
): Promise<AgentEvent | undefined> {
  const brief = instructions?.trim();
  if (!brief || path === undefined) return undefined;
  try {
    if (!(await goesOnUnderAnother(path, brief))) return undefined;
    const text = `${TELLING}\n\n${instructions}`;
    await client.request('thread/inject_items', {
      threadId,
      items: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text }] }],
    });
    return undefined;
  } catch {
    return {
      type: 'adapter:native-event',
      adapter: 'codex',
      nativeType: 'thread.brief.untold',
      diagnostic: {
        code: 'codex-brief-untold',
        message:
          "The conversation could not be told this run's instructions. If they changed, the earlier ones hold until " +
          'Codex compacts it.',
      },
    };
  }
}
