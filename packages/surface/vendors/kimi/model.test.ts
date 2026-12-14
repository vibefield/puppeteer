import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadModel, validatePayload } from '@vibefield/puppeteer-surface';
import { checkCaptureDirectory } from '@vibefield/puppeteer-surface/sanitize';
import { kimiRules } from './sanitize-captures.mjs';

const vendorRoot = dirname(fileURLToPath(import.meta.url));
const version = '2.10.0';
const capturesRoot = join(vendorRoot, 'captures', `kimi@${version}`);
const model = loadModel(vendorRoot);
const events = new Map(model.events.map((event) => [event.event, event]));
const sourceReference = JSON.parse(
  readFileSync(join(vendorRoot, 'references', `kimi@${version}`, 'source-contract.json'), 'utf8'),
) as Record<string, any>;

function jsonLines(path: string): Record<string, unknown>[] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function scenarioNames(): string[] {
  return readdirSync(capturesRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

describe(`the Kimi ${version} candidate ASM`, () => {
  it('keeps terminal, wire, state, index, and hook rails distinct', () => {
    expect(Object.keys(model.channels.channels).sort()).toEqual([
      'argv',
      'hook-command',
      'session-index',
      'session-state',
      'terminal',
      'wire',
    ]);
  });

  it('models every captured wire record and accepts both its payload and carrier', () => {
    const failures: string[] = [];
    for (const scenario of scenarioNames()) {
      const journals = [join(capturesRoot, scenario, 'wire.jsonl')];
      const agentsDir = join(capturesRoot, scenario, 'agents');
      if (existsSync(agentsDir)) {
        journals.push(
          ...readdirSync(agentsDir)
            .filter((file) => file.endsWith('.jsonl'))
            .map((file) => join(agentsDir, file)),
        );
      }
      for (const journal of journals) {
        for (const record of jsonLines(journal)) {
          const type = String(record.type);
          const descriptor = events.get(type);
          if (!descriptor) {
            failures.push(`unmodelled ${type}`);
            continue;
          }
          const { type: _type, time: _time, ...payload } = record;
          if (descriptor.payloadSchema) {
            failures.push(
              ...validatePayload(descriptor.payloadSchema, payload).map((failure) => `${type}: ${failure}`),
            );
          }
          if (descriptor.recordSchema) {
            failures.push(
              ...validatePayload(descriptor.recordSchema, record).map((failure) => `${type} carrier: ${failure}`),
            );
          }
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it('models every captured hook, session state, and session-index entry', () => {
    const failures: string[] = [];
    for (const scenario of scenarioNames()) {
      const scenarioRoot = join(capturesRoot, scenario);
      for (const hook of readdirSync(join(scenarioRoot, 'hooks'))) {
        for (const payload of jsonLines(join(scenarioRoot, 'hooks', hook))) {
          const name = String(payload.hook_event_name);
          const schema = events.get(name)?.payloadSchema;
          if (!schema) failures.push(`unmodelled hook ${name}`);
          else failures.push(...validatePayload(schema, payload).map((failure) => `${name}: ${failure}`));
        }
      }
      const state = JSON.parse(readFileSync(join(scenarioRoot, 'state.json'), 'utf8')) as Record<string, unknown>;
      failures.push(...validatePayload(events.get('state.json')!.payloadSchema!, state));
      for (const entry of jsonLines(join(scenarioRoot, 'session-index.jsonl'))) {
        failures.push(...validatePayload(events.get('session_index.entry')!.payloadSchema!, entry));
      }
    }
    expect(failures).toEqual([]);
  });

  it('attributes observed branches to runtime while leaving source-only outcomes unverified', () => {
    const turnEnded = events.get('turn.ended')!;
    expect(turnEnded.confidence).toBe('verified-headless');
    for (const reason of ['completed', 'failed', 'cancelled']) {
      expect(turnEnded.variants?.find((entry) => entry.match.reason === reason)?.confidence, reason).toBe(
        'verified-headless',
      );
    }
    expect(turnEnded.variants?.find((entry) => entry.match.reason === 'blocked')?.confidence).toBe('unverified');
    const promptCompleted = events.get('prompt.completed')!;
    for (const reason of ['completed', 'failed', 'blocked']) {
      expect(promptCompleted.variants?.find((entry) => entry.match.reason === reason)?.confidence, reason).toBe(
        'verified-headless',
      );
    }
    expect(events.get('SessionStart')?.variants?.find((entry) => entry.match.source === 'resume')?.confidence).toBe(
      'verified-headless',
    );
    for (const name of [
      'task.started',
      'task.terminated',
      'turn.cancel',
      'interruptionReminder.requested',
      'tools.settled',
      'tool_select.initialized',
      'prompt.aborted',
      'subagent.spawned',
      'subagent.started',
      'subagent.completed',
      'environment.set_binding',
      'TaskStarted',
      'StopFailure',
      'Interrupt',
      'SubagentStart',
      'SubagentStop',
    ]) {
      expect(events.get(name)?.confidence, name).toBe('verified-headless');
    }
    expect(
      events
        .get('context.append_message')
        ?.variants?.find((entry) => entry.match['message.origin.kind'] === 'hook_result')?.confidence,
    ).toBe('verified-headless');
    expect(events.get('TurnStarted')?.variants?.find((entry) => entry.match.origin_kind === 'task')?.confidence).toBe(
      'verified-headless',
    );
    for (const name of [
      'Notification',
      'interaction.request',
      'full_compaction.begin',
      'subagent.failed',
      'subagent.cancelled',
      'agent.switched',
      'context.undone',
      'tower_mode.enter',
    ]) {
      expect(events.get(name)?.confidence, name).toBe('unverified');
    }
  });

  it('uses the 68-record durable manifest plus the supplemental undo contract verbatim', () => {
    expect(sourceReference.wire).toMatchObject({
      totalOperationTypes: 68,
      persistedOperationTypes: 68,
      transientOperationTypes: 0,
      retired: [
        'permission.rules.add',
        'skill.activate',
        'runtime.set_binding',
        'task.waitDelivered',
        'turn.step.interrupted',
        'turn.step.retrying',
      ],
    });
    expect(sourceReference.hooks.events).toHaveLength(20);
    for (const [name, schema] of Object.entries({
      ...sourceReference.wire.payloadSchemas,
      ...sourceReference.wire.supplemental.payloadSchemas,
    })) {
      expect(events.get(name)?.payloadSchema, name).toEqual(schema);
    }
    for (const [name, schema] of Object.entries(sourceReference.hooks.payloadSchemas)) {
      expect(events.get(name)?.payloadSchema, name).toEqual(schema);
    }
    for (const retired of sourceReference.wire.retired as string[]) expect(events.has(retired)).toBe(false);
  });

  it('requires the agent identity 2.10.0 stamps on agent-scoped records', () => {
    for (const name of ['turn.prompt', 'turn.ended', 'context.append_loop_event', 'profile.bind', 'task.started']) {
      expect(events.get(name)?.payloadSchema?.required, name).toContain('agentId');
    }
    expect(events.get('subagent.spawned')?.payloadSchema?.required).not.toContain('agentId');
    expect(events.get('Notification')?.payloadSchema?.required).toContain('agent_id');
  });

  it('enforces the source union/integer constraints and complete llm.request field set', () => {
    const undo = events.get('context.undo')!.payloadSchema!;
    expect(validatePayload(undo, { agentId: 'main', count: 1 })).toEqual([]);
    expect(validatePayload(undo, { agentId: 'main', count: 0 })).not.toEqual([]);
    expect(validatePayload(undo, { agentId: 'main', count: 1.5 })).not.toEqual([]);
    expect(validatePayload(undo, { count: 1 })).not.toEqual([]);

    const compaction = events.get('context.apply_compaction')!.payloadSchema!;
    expect(validatePayload(compaction, {})).toEqual(['payload does not satisfy anyOf']);
    expect(validatePayload(compaction, { agentId: 'main', summary: 'summary', compactedCount: 2 })).toEqual([]);
    expect(validatePayload(compaction, { agentId: 'main', contextSummary: 'summary', compactedCount: 2 })).toEqual([]);
    expect(validatePayload(compaction, { summary: 'summary', compactedCount: 2 })).toEqual([
      'payload does not satisfy anyOf',
    ]);

    expect(Object.keys(events.get('llm.request')!.payloadSchema!.properties ?? {})).toEqual(
      expect.arrayContaining([
        'temperature',
        'topP',
        'betaApi',
        'systemPrompt',
        'attempt',
        'projection',
        'droppedCount',
      ]),
    );
  });

  it('retains exact runtime input contracts for every discovered tool, including Edit and Write', () => {
    const refinements = events.get('context.append_loop_event')!.payloadRefinements!;
    expect(refinements).toHaveLength(23);
    const edit = refinements.find((entry) => entry.match?.['event.name'] === 'Edit')!;
    const write = refinements.find((entry) => entry.match?.['event.name'] === 'Write')!;

    expect(edit).toMatchObject({ path: 'event.args', fidelity: 'exact', confidence: 'verified-headless' });
    expect(edit.schema).toMatchObject({
      additionalProperties: false,
      required: ['path', 'old_string', 'new_string'],
      properties: {
        path: { type: 'string' },
        old_string: { type: 'string', minLength: 1 },
        new_string: { type: 'string' },
        replace_all: { type: 'boolean' },
      },
    });
    expect(write).toMatchObject({ path: 'event.args', fidelity: 'exact', confidence: 'verified-headless' });
    expect(write.schema).toMatchObject({
      additionalProperties: false,
      required: ['path', 'content'],
      properties: {
        path: { type: 'string' },
        content: { type: 'string' },
        mode: { type: 'string', enum: ['overwrite', 'append'] },
      },
    });
    expect(validatePayload(edit.schema, { path: 'a.ts', old_string: '', new_string: 'next' })).not.toEqual([]);
    expect(validatePayload(write.schema, { path: 'a.ts', content: 'next', unexpected: true })).not.toEqual([]);
  });

  it('constrains hook names, requires event-specific fields, and points verified hooks at matching fixtures', () => {
    for (const name of sourceReference.hooks.events as string[]) {
      expect(events.get(name)?.payloadSchema?.properties?.hook_event_name?.enum).toEqual([name]);
    }
    expect(
      validatePayload(events.get('PreToolUse')!.payloadSchema!, {
        hook_event_name: 'PreToolUse',
        session_id: 'session',
        cwd: '/workspace',
        client_type: 'kimi_code_cli',
      }),
    ).toContain('missing required field "tool_name"');
    expect(
      validatePayload(events.get('PostToolUse')!.payloadSchema!, {
        hook_event_name: 'PostToolUseFailure',
        session_id: 'session',
        cwd: '/workspace',
        client_type: 'kimi_code_cli',
        tool_name: 'Bash',
        tool_input: {},
        tool_call_id: 'call',
        tool_output: 'ok',
      }),
    ).toContain('field "hook_event_name" value not in enum');

    for (const name of [
      'PreToolUse',
      'PostToolUse',
      'PostToolUseFailure',
      'TaskStarted',
      'StopFailure',
      'SubagentStart',
      'SubagentStop',
    ]) {
      const fixture = events.get(name)!.fixture!;
      expect(existsSync(resolve(vendorRoot, fixture)), fixture).toBe(true);
      expect(jsonLines(resolve(vendorRoot, fixture)).every((payload) => payload.hook_event_name === name)).toBe(true);
    }
  });

  it('binds the exact candidate identity and contains no detectable private material', () => {
    const artifact = model.evidenceIndex?.artifacts.find(
      (entry) => entry.id === `installed-kimi-${version}-linux-x64`,
    ) as Record<string, unknown>;
    expect(artifact.versionOutput).toBe(version);
    expect((artifact.integrity as Record<string, unknown>).sha256).toBe(
      'sha256:065a41113b5d7f917e3a9d67314d0ba3620f79fcfd9b2ed29071293918083b14',
    );
    expect(checkCaptureDirectory(capturesRoot, kimiRules)).toEqual([]);
    expect(model.evidenceIndex?.records.map((record) => record.id)).toEqual(
      expect.arrayContaining(['binary-probes', 'exact-source-reference', 'sanitized-captures']),
    );
    const attestation = JSON.parse(
      readFileSync(join(vendorRoot, 'probes', `kimi@${version}`, 'raw-capture-attestation.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(attestation).toMatchObject({
      scenarios: [
        'background-task',
        'basic-turn',
        'hook-block-prompt',
        'hook-deny-tool',
        'interrupt-stream',
        'malformed-stream',
        'provider-error',
        'provider-retry',
        'resume-turn',
        'subagent-turn',
        'tool-nonzero',
        'tool-success',
      ],
    });
    expect(attestation.files).toEqual(expect.any(Number));
    expect(attestation.files).toBeGreaterThan(140);
    expect(model.evidenceIndex?.claims.find((claim) => claim.id === 'kimi-runtime-headless')?.capturedAt).toBe(
      attestation.captureStartedAt,
    );
  });
});
