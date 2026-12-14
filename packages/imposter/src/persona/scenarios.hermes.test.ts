/** Hermes persona loads against the Surface ASM and boots to ready. */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createImposterSession, type BehaviorDocument } from '../session/session.ts';
import { loadPersona, personaDirectory } from './load.ts';

const persona = loadPersona('hermes');
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('Hermes native persona', () => {
  it('loads the Surface ASM and serves the observed tui_gateway methods', () => {
    expect(persona.vendor).toBe('hermes');
    expect(persona.version).toBe('1.0.3');
    expect(persona.serve).toBeDefined();
    expect(
      Object.keys(persona.serve ?? {})
        .filter((name) => name !== '$server')
        .sort(),
    ).toEqual(['approval.respond', 'prompt.submit', 'session.create', 'session.interrupt', 'session.resume']);
    expect(persona.serve?.['session.resume']).toMatchObject({
      then: [{ op: 'session.start' }, { op: 'session.ready' }],
    });
  });

  it('boots to ready and emits gateway.ready then session.info', async () => {
    const home = mkdtempSync(join(tmpdir(), 'puppeteer-hermes-persona-'));
    roots.push(home);
    const session = createImposterSession({
      persona,
      argv: [],
      env: { PUPPETEER_IMPOSTER_HOME: home },
      cwd: home,
      behavior: {},
    });
    await session.boot();
    expect(session.scenarioDriver.state).toBe('ready');
    expect(session.emitted.map((entry) => entry.event)).toEqual(['gateway.ready', 'on_session_start', 'session.info']);
  });

  it('runs the default turn entirely through exact native gateway schemas', async () => {
    const home = mkdtempSync(join(tmpdir(), 'puppeteer-hermes-behavior-'));
    roots.push(home);
    const behavior = JSON.parse(
      readFileSync(join(personaDirectory('hermes'), 'behavior', 'happy-turn.json'), 'utf8'),
    ) as BehaviorDocument;
    const session = createImposterSession({
      persona,
      argv: [],
      env: { PUPPETEER_IMPOSTER_HOME: home },
      cwd: home,
      behavior,
    });

    await session.boot();
    await session.turn('hello');

    const payload = (event: string) => session.emitted.find((entry) => entry.event === event)?.payload;
    expect(payload('thinking.delta')).toEqual({ text: '(⊙_⊙) pondering...' });
    const turnId = payload('message.start')?.turn_id;
    expect(turnId).toEqual(expect.any(String));
    expect(payload('message.delta')).toEqual({ text: 'SURFACE_HERMES_OK', turn_id: turnId, segment: 0, offset: 0 });
    expect(payload('reasoning.available')).toBeUndefined();
    expect(payload('message.complete')).toMatchObject({
      text: 'SURFACE_HERMES_OK',
      status: 'complete',
      usage: { input: 24, output: 6, total: 30, calls: 1 },
    });
  });

  it('asks for approval as a server→client request and continues only once the client answers', async () => {
    const home = mkdtempSync(join(tmpdir(), 'puppeteer-hermes-approval-'));
    roots.push(home);
    const behavior = JSON.parse(
      readFileSync(join(personaDirectory('hermes'), 'behavior', 'approval-turn.json'), 'utf8'),
    ) as BehaviorDocument;
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const session = createImposterSession({
      persona,
      argv: [],
      env: { PUPPETEER_IMPOSTER_HOME: home },
      cwd: home,
      behavior,
      jsonrpc: {
        notify: () => {},
        request: async (method, params) => {
          requests.push({ method, params });
          return { choice: 'deny' };
        },
      },
    });

    await session.boot();
    await session.turn('remove the scratch directory');

    expect(requests.map(({ method }) => method)).toEqual(['approval']);
    expect(requests[0]?.params).toMatchObject({
      session_id: expect.any(String),
      request_id: expect.any(String),
      choices: ['once', 'session', 'always', 'deny'],
    });
    const events = session.emitted.map((entry) => entry.event);
    expect(events).not.toContain('approval.request');
    expect(events.indexOf('approval')).toBeLessThan(events.indexOf('tool.complete'));
    expect(session.emitted.find((entry) => entry.event === 'tool.complete')?.payload).toMatchObject({
      tool_id: 'call_imposter',
      result: { exit_code: -1, status: 'blocked' },
    });
  });
});
