import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AgentNativeInvocation } from '@vibefield/puppeteer-core';
import {
  capturePiContinuationState,
  normalizePiNativeInvocation,
  restorePiContinuationState,
} from './native-invocation.js';

const invocation = (argv: string[], over: Partial<AgentNativeInvocation> = {}): AgentNativeInvocation => ({
  providerId: 'pi',
  cwd: resolve('/repo'),
  argv,
  environment: {},
  implementation: { kind: 'native' },
  ...over,
});

describe('Pi native invocation normalization', () => {
  it('accepts the documented session selector and rejects the interactive picker as managed resume', () => {
    expect(normalizePiNativeInvocation(invocation(['--session', '01abcdef', '--thinking', 'high']))).toEqual({
      status: 'accepted',
      resume: '01abcdef',
      options: { thinking: 'high' },
    });
    expect(normalizePiNativeInvocation(invocation(['-r'])).status).toBe('rejected');
    expect(normalizePiNativeInvocation(invocation(['--session', '../escape'])).status).toBe('rejected');
    expect(
      normalizePiNativeInvocation(
        invocation(['--session-dir', './explicit'], {
          environment: { PI_CODING_AGENT_SESSION_DIR: './environment' },
        }),
      ),
    ).toEqual({ status: 'accepted', options: { sessionDir: resolve('/repo/explicit') } });
  });

  it('refuses --provider without --model, which Pi 1.5.0 exits on', () => {
    expect(normalizePiNativeInvocation(invocation(['--provider', 'openai']))).toEqual({
      status: 'rejected',
      reason: 'Pi requires --model with --provider',
      argument: '--provider',
    });
    expect(normalizePiNativeInvocation(invocation(['--provider', 'openai', '--model', 'gpt-next']))).toEqual({
      status: 'accepted',
      options: { provider: 'openai', model: 'gpt-next' },
    });
  });

  it('keeps the last --agent-dir ahead of the environment and remembers it on resume', () => {
    const normalized = normalizePiNativeInvocation(
      invocation(['--agent-dir', 'ignored', '--agent-dir', './chosen'], {
        environment: { PI_CODING_AGENT_DIR: 'other' },
      }),
    );
    expect(normalized).toEqual({
      status: 'accepted',
      options: { piAgentDir: resolve('/repo/chosen') },
      profileBinding: { PI_CODING_AGENT_DIR: resolve('/repo/chosen') },
    });
    if (normalized.status !== 'accepted') throw new Error('expected accepted directory');
    const state = capturePiContinuationState(normalized.options, resolve('/repo'));
    expect(restorePiContinuationState(state)).toMatchObject({ piAgentDir: resolve('/repo/chosen') });
    expect(
      normalizePiNativeInvocation(invocation(['--agent-dir', '~/team'], { environment: { HOME: resolve('/user') } })),
    ).toMatchObject({ options: { piAgentDir: resolve('/user/team') } });
    expect(normalizePiNativeInvocation(invocation(['--agent-dir', 'team', 'auth', 'status']))).toMatchObject({
      status: 'passthrough',
      kind: 'utility',
    });
    expect(normalizePiNativeInvocation(invocation(['--agent-dir']))).toMatchObject({ status: 'rejected' });
    expect(normalizePiNativeInvocation(invocation(['--', '--agent-dir', 'team']))).toMatchObject({
      status: 'rejected',
    });
  });

  it('resolves the default account and custom sessions against a redirected shell home', () => {
    const environment = { HOME: resolve('/redirected'), PI_CODING_AGENT_SESSION_DIR: '~/custom' };
    const piAgentDir = resolve('/redirected/.pi/agent');
    expect(normalizePiNativeInvocation(invocation([], { environment }))).toEqual({
      status: 'accepted',
      options: { piAgentDir, sessionDir: resolve('/redirected/custom') },
      profileBinding: { PI_CODING_AGENT_DIR: piAgentDir },
    });
  });

  it.each(['--agent-dir', '--session-dir'])('rejects a malformed file URL for %s', (argument) => {
    expect(normalizePiNativeInvocation(invocation([argument, 'file:///invalid%ZZ']))).toMatchObject({
      status: 'rejected',
      argument,
    });
  });

  it('owns and restores an isolated imposter state root', () => {
    const root = resolve('/tmp/pi-imposter');
    const normalized = normalizePiNativeInvocation(
      invocation(['--agent-dir', './ignored'], {
        implementation: { kind: 'imposter', executable: resolve('/opt/ai'), stateRoot: root },
      }),
    );
    expect(normalized).toEqual({
      status: 'accepted',
      profileBinding: { PI_CODING_AGENT_DIR: root },
      options: {
        executable: resolve('/opt/ai'),
        piAgentDir: root,
        sessionDir: resolve('/tmp/pi-imposter/sessions'),
        env: {
          AI_PERSONA: 'pi',
          PI_CODING_AGENT_DIR: root,
          PI_CODING_AGENT_SESSION_DIR: resolve('/tmp/pi-imposter/sessions'),
          PUPPETEER_IMPOSTER_HOME: root,
        },
      },
    });
    if (normalized.status !== 'accepted' || !normalized.options) throw new Error('expected accepted Pi options');
    const state = capturePiContinuationState(normalized.options, resolve('/repo'));
    expect(restorePiContinuationState(state, { imposterExecutable: resolve('/opt/ai') })).toEqual(normalized.options);
    expect(() => restorePiContinuationState('{"version":1,"sessionDir":"/tmp","extra":true}')).toThrow(
      'invalid Pi continuation state',
    );
  });
});
