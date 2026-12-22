import { describe, expect, it } from 'vitest';
import { claudeModel } from './model.js';

describe('claudeModel', () => {
  it('names a model from its id alone as the status line of Claude Code names it', () => {
    for (const [id, displayName] of [
      ['claude-fable-5-2', 'Fable 5.2'],
      ['claude-fable-5', 'Fable 5'],
      ['claude-opus-5-6', 'Opus 5.6'],
      ['claude-sonnet-4-5-20250929', 'Sonnet 4.5'],
      ['claude-sonnet-4-20250514', 'Sonnet 4'],
      ['claude-opus-4-6[1m]', 'Opus 4.6 (1M context)'],
    ] as const)
      expect(claudeModel(id)).toEqual({ id, displayName, provider: 'anthropic' });
  });

  it('leaves an id of any other form without a name', () => {
    for (const id of [
      'opus',
      'sonnet[1m]',
      'claude-opus-4-6[2m]',
      'claude-opus-20250514',
      'claude-3-5-haiku-20241022',
      'us.anthropic.claude-opus-4-6-v1:0',
      'claude-opus-4-6@20260101',
      'claude-opus-latest',
      'my-claude-opus-5-6',
      'gpt-6',
    ])
      expect(claudeModel(id)).toEqual({ id, provider: 'anthropic' });
  });
});
