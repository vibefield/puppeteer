import { describe, expect, it } from 'vitest';
import { AgentProviderDescriptorSchema } from './provider.js';

describe('AgentProviderDescriptorSchema', () => {
  it('accepts an opaque provider id and adapter-authored label', () => {
    expect(AgentProviderDescriptorSchema.parse({ id: 'company.agent-v2', label: 'Company Agent' })).toEqual({
      id: 'company.agent-v2',
      label: 'Company Agent',
    });
  });

  it('says since which version of its agent an adapter has a voice, and that it has none by leaving it out', () => {
    const agent = { id: 'agent', label: 'Agent' };
    expect(AgentProviderDescriptorSchema.parse({ ...agent, voiceSince: '0.179.0' })).toEqual({
      ...agent,
      voiceSince: '0.179.0',
    });
    for (const voiceSince of [true, '', '179', '0.179', 'v0.179.0', '0.179.0-alpha.1'])
      expect(AgentProviderDescriptorSchema.safeParse({ ...agent, voiceSince }).success).toBe(false);
  });

  it('rejects malformed ids and unknown fields at the package boundary', () => {
    expect(AgentProviderDescriptorSchema.safeParse({ id: '../agent', label: 'Agent' }).success).toBe(false);
    expect(
      AgentProviderDescriptorSchema.safeParse({ id: 'agent', label: 'Agent', executable: '/bin/agent' }).success,
    ).toBe(false);
  });
});
