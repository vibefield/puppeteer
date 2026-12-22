/**
 * A stand-in for `grok agent … stdio`: a script in a process of its own, on the adapter's real connections. Only the
 * ACP SDK makes a RequestError, and this package does not depend on it, so a refusal has to come from the other end of
 * the pipe. Unpublished test support.
 *
 * It answers each method with the reply it was given. A list of replies answers one request each, and its last one
 * every later request. A method given `null` is heard and never answered, and one it was given nothing for is refused
 * as an agent refuses it (-32601). `_test/heard` answers how it was started and every request it heard before.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createStdioAcpConnector,
  type AcpAgent,
  type AcpAgentConnection,
  type AcpConnector,
  type StdioAcpConnectorOptions,
} from '@vibefield/puppeteer-adapter-acp';

export interface StandInReply {
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
  /** What it tells its client first. */
  notify?: { method: string; params: unknown }[];
  /** How long it takes to answer. */
  afterMs?: number;
}

export type StandInReplies = Record<string, StandInReply | StandInReply[] | null>;

/** The version the stand-in answers `--version` with. */
export const STAND_IN_VERSION = '1.0.116';

const SOURCE = (replies: StandInReplies): string => `
import { createInterface } from 'node:readline';
if (process.argv.includes('--version')) {
  console.log('grok ${STAND_IN_VERSION} (0123456789ab) [stable]');
  process.exit(0);
}
const replies = ${JSON.stringify(replies)};
const heard = [];
const say = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined || method === undefined) return;
  if (method === '_test/heard') return say({ id, result: { argv: process.argv.slice(2), heard } });
  heard.push({ method, params });
  const given = replies[method];
  const reply = Array.isArray(given) ? (given.length > 1 ? given.shift() : given[0]) : given;
  if (reply === null) return;
  if (reply === undefined) return say({ id, error: { code: -32601, message: 'Method not found' } });
  for (const notification of reply.notify ?? []) say(notification);
  const answer = () => say(reply.error ? { id, error: reply.error } : { id, result: reply.result });
  if (reply.afterMs) setTimeout(answer, reply.afterMs);
  else answer();
});
`;

export function standInGrok(replies: StandInReplies = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'puppeteer-grok-stand-in-'));
  const script = join(folder, 'grok.mjs');
  writeFileSync(script, SOURCE(replies));
  return {
    /** For a reader that runs a script executable itself (`createNativeRpc`). */
    script,
    /** The adapter's own connector, on this script whatever executable it names. */
    connector: (options: Partial<StdioAcpConnectorOptions> = {}): AcpConnector<Required<AcpAgent>> =>
      createStdioAcpConnector({
        ...options,
        executable: process.execPath,
        args: [script, ...(options.args ?? [])],
        cwd: folder,
      }),
    remove: () => rmSync(folder, { recursive: true, force: true }),
  };
}

/** A connection to it, for a test of one request that needs no session. */
export function connectTo(standIn: ReturnType<typeof standInGrok>): AcpAgentConnection<Required<AcpAgent>> {
  return standIn.connector()(() => ({
    sessionUpdate: () => undefined,
    requestPermission: () => ({ outcome: { outcome: 'cancelled' } }),
  }));
}

/** How the stand-in at the other end was started, and every request it heard, in order. */
export async function heardBy(agent: Pick<Required<AcpAgent>, 'extMethod'>) {
  return (await agent.extMethod('_test/heard', {})) as {
    argv: string[];
    heard: { method: string; params: Record<string, unknown> }[];
  };
}
