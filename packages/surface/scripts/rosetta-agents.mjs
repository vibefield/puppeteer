/** Rosetta-backed Surface acquisition and model configuration. */

import { extendRules } from '@vibefield/puppeteer-surface/sanitize';

export const ROSETTA_AGENT_CONFIGS = Object.freeze({
  antigravity: Object.freeze({
    vendor: 'antigravity',
    version: '1.5.30',
    rosettaDirectory: 'antigravity',
    primaryStream: 'transcript',
    primaryEnvelopeFields: ['type', 'created_at', 'step_index'],
    // The full transcript siblings preserve typed values. The short journals encode each argument separately.
    encodedToolArgumentStreams: ['transcript', 'transcript-chunks'],
    primaryRecord: (path) => path.endsWith('/.system_generated/logs/transcript.jsonl'),
    referenceFiles: ['sources/1.5.30.writer.json', 'sources/1.5.30.fixtures.json', 'sources/1.5.30.sqlite-schema.sql'],
    versionScopedSources: true,
    repository: 'https://github.com/google-antigravity/antigravity-cli',
    revision: '1.5.30',
    relation: 'exact-release',
    capturedAt: '2026-12-12T19:27:30Z',
    platform: 'linux-x64',
    importedAt: '2026-12-12',
    executables: ['agy', 'antigravity'],
    executableEnv: 'PUPPETEER_ANTIGRAVITY_BIN',
    dataRoot: '~/.gemini/antigravity-cli',
    launchFlags: {
      resume: '--conversation',
      model: '--model',
      effort: '--effort',
      mode: '--mode',
      permissions: '--dangerously-skip-permissions',
      sandbox: '--sandbox',
      agent: '--agent',
      project: '--project',
      addDirectory: '--add-dir',
    },
    // Tool-call `args` are model-written (1.4.12 adds `toolSummary` prose beside `CommandLine`): redact every value in
    // place, as the vendor's own antigravityRules do, so imported captures pass both detectors.
    privacy: { sensitiveTextKey: /^(?:created_at|toolSummary)$/i, sensitiveContainer: /^(?:args)$/i },
  }),
  copilot: Object.freeze({
    vendor: 'copilot',
    version: '1.0.125',
    rosettaDirectory: 'copilot',
    primaryStream: 'events',
    primaryPayloadPath: 'data',
    primaryRecord: (path) => path.endsWith('/events.jsonl'),
    referenceFiles: [
      'sources/1.0.125.writer-schema.json',
      'sources/1.0.125.fixtures.json',
      'sources/1.0.125.sqlite-schema.sql',
    ],
    // The inventory is cumulative. Credit only the pinned writer and fixtures.
    versionScopedSources: true,
    repository: 'https://github.com/github/copilot-cli',
    revision: 'v1.0.125',
    relation: 'exact-release',
    capturedAt: '2026-12-12T19:27:57.688Z',
    // The 1.0.125 corpus was farmed on linux-x64 (the 1.0.80 corpus on darwin-arm64).
    platform: 'linux-x64',
    importedAt: '2026-12-12',
    executables: ['copilot'],
    executableEnv: 'PUPPETEER_COPILOT_BIN',
    dataRoot: '~/.copilot',
    launchFlags: {
      resume: '--resume',
      sessionId: '--session-id',
      model: '--model',
      effort: '--reasoning-effort',
      mode: '--mode',
      permissions: '--allow-all',
      sandbox: '--sandbox',
      agent: '--agent',
      context: '--context',
      name: '--name',
    },
    // `sessionStartTime` (accountingSnapshot, ISO string and epoch-ms forms) and `resumeTime` are wall clocks beside the
    // redacted `timestamp`; the epoch form is pinned by the default camelCase `…Time` timestamp rule.
    privacy: {
      sensitiveTextKey:
        /^(?:timestamp|startTime|sessionStartTime|resumeTime|transformedContent|intentionSummary|displayMessage)$/i,
    },
  }),
  pi: Object.freeze({
    vendor: 'pi',
    version: '1.10.0',
    rosettaDirectory: 'pi',
    primaryStream: 'session',
    primaryEnvelopeFields: ['type', 'id', 'parentId', 'timestamp'],
    primaryRecord: (path) => path.includes('/sessions/') && path.endsWith('.jsonl'),
    referenceFiles: ['sources/1.10.0.writer.json', 'sources/1.10.0.fixtures.json'],
    // Rosetta's canonical sums the 0.84.3, 1.5.0 and 1.10.0 corpora; the model credits only 1.10.0.
    versionScopedSources: true,
    repository: 'https://github.com/earendil-works/pi',
    revision: 'v1.10.0',
    relation: 'exact-release',
    capturedAt: '2026-12-12T19:28:30.745Z',
    // The 1.10.0 corpus was farmed on linux-x64 (the 0.84.3 corpus on darwin-arm64).
    platform: 'linux-x64',
    importedAt: '2026-12-12',
    executables: ['pi'],
    executableEnv: 'PUPPETEER_PI_BIN',
    dataRoot: '~/.pi',
    launchFlags: {
      resume: '--session',
      sessionId: '--session-id',
      sessionDirectory: '--session-dir',
      agentDirectory: '--agent-dir',
      provider: '--provider',
      model: '--model',
      effort: '--thinking',
      name: '--name',
    },
    // 1.10.0 persists the system prompt as a role=system message (and on compaction.systemMessage): every
    // `sections` value is prompt text (`sections.cwd` stays a path), and tool descriptions and parameter schemas can
    // carry extension-authored text, so only tool names and schema keys/types survive. `argumentsError` embeds the
    // raw model-sent arguments.
    privacy: {
      sensitiveTextKey: /^(?:timestamp|description|argumentsError|fullOutputError)$/i,
      sensitiveContainer: /^(?:sections|parameters)$/i,
      pathKey: /^(?:parentSession)$/i,
    },
  }),
});

export function rosettaAgentConfig(vendor) {
  const config = ROSETTA_AGENT_CONFIGS[vendor];
  if (!config) throw new Error(`unsupported Rosetta-backed Surface vendor: ${String(vendor)}`);
  return config;
}

export function rosettaPrivacyRules(vendor) {
  return extendRules(rosettaAgentConfig(vendor).privacy);
}

export function rosettaEventIdentity(stream, nativeName, primaryStream) {
  return stream.id === primaryStream ? nativeName : `${stream.id}:${nativeName}`;
}

export function rosettaArtifactIdentity(stream) {
  return `${stream.id}:artifact`;
}
