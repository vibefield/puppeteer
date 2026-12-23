import {
  AGENT_BRIEFING_FIELDS,
  AgentLaunchRefusedError,
  pickAgentBriefing,
  runToolAllowances,
  validateAgentBriefing,
  type AgentBriefingCapabilities,
  type AgentRunBriefing,
} from '@vibefield/puppeteer-core';
import { codexServerAtLeast } from '../transport/server-version.js';

export const CODEX_BRIEFING_CAPABILITIES = Object.freeze({
  mcpServers: true,
  allowTools: true,
  instructions: true,
  // One private app-server per run, named to the host through `HostIngress.onHelperProcess` before a thread opens.
  mcpServerProcess: 'run-helper',
} as const satisfies AgentBriefingCapabilities);

/**
 * Thread-local overrides, never config/value/write or CLI arguments. Codex deep-merges configuration;
 * preflight refuses inherited names so a server cannot inherit another transport or tool policy.
 * RawMcpServerConfig/McpServerToolConfig at rust-v0.147.0 and 0.164.0 carry these exact fields.
 */
export function codexBriefingParams(
  options: AgentRunBriefing,
  effort?: string,
): {
  config?: Record<string, unknown>;
  developerInstructions?: string;
} {
  const briefing = validateAgentBriefing(options, CODEX_BRIEFING_CAPABILITIES, 'Codex');
  const config: Record<string, unknown> = {};
  if (effort !== undefined) config.model_reasoning_effort = effort;
  for (const [name, server] of Object.entries(briefing.mcpServers ?? {})) {
    const tools = runToolAllowances(briefing, name);
    config[`mcp_servers.${name}`] = {
      command: server.command,
      args: server.args ?? [],
      env: server.env ?? {},
      enabled: true,
      // Never `required`: Codex would fail thread/start when a server cannot start, with an error that names no
      // field, so `withhold` could not absorb it and a person's own `codex` would exit because a door was full.
      ...(tools.includes('*')
        ? { default_tools_approval_mode: 'approve' }
        : tools.length
          ? { tools: Object.fromEntries(tools.map((tool) => [tool, { approval_mode: 'approve' }])) }
          : {}),
    };
  }
  return {
    ...(Object.keys(config).length ? { config } : {}),
    ...(briefing.instructions === undefined ? {} : { developerInstructions: briefing.instructions }),
  };
}

/**
 * Whether each thread of a run holds tool servers the run brought. Codex ends a thread, and its servers with it, a
 * minute after the last connection left it (0.179.0). The run's own connections would stay on a thread the TUI has
 * left, and each `/new` would add a server that lives until the run ends, so in such a run they leave it too
 * (2026-12-22).
 */
export function bringsToolServers(briefing: AgentRunBriefing | undefined): boolean {
  return Object.keys(briefing?.mcpServers ?? {}).length > 0;
}

/** Refuse unknown/older protocol versions and inherited-name collisions before loading the thread. */
export async function preflightCodexBriefing(
  options: AgentRunBriefing,
  initialized: unknown,
  cwd: string | undefined,
  request: (method: string, params: Record<string, unknown>) => Promise<unknown>,
): Promise<void> {
  const briefing = pickAgentBriefing(options);
  const field = AGENT_BRIEFING_FIELDS.find((name) => briefing[name] !== undefined);
  if (!field) return;
  if (!codexServerAtLeast(initialized, 147)) {
    throw new AgentLaunchRefusedError(
      'UNSUPPORTED_LAUNCH_FIELD',
      `This Codex app-server does not establish support for launch field: ${field} (requires 0.147.0 or newer).`,
      field,
    );
  }
  const names = Object.keys(briefing.mcpServers ?? {});
  if (!names.length) return;
  let result: unknown;
  try {
    result = await request('config/read', { includeLayers: false, ...(cwd === undefined ? {} : { cwd }) });
  } catch {
    throw new AgentLaunchRefusedError(
      'UNSUPPORTED_LAUNCH_FIELD',
      'Codex cannot verify launch field: mcpServers.',
      'mcpServers',
    );
  }
  const config = (result as { config?: { mcp_servers?: unknown } } | null)?.config;
  if (!config || typeof config !== 'object') {
    throw new AgentLaunchRefusedError(
      'UNSUPPORTED_LAUNCH_FIELD',
      'Codex cannot verify launch field: mcpServers.',
      'mcpServers',
    );
  }
  if (
    config.mcp_servers &&
    typeof config.mcp_servers === 'object' &&
    names.some((name) => Object.hasOwn(config.mcp_servers!, name))
  ) {
    throw new AgentLaunchRefusedError(
      'CONFLICTING_LAUNCH_FIELD',
      'Launch field mcpServers conflicts with a configured Codex server; use a distinct per-run server name.',
      'mcpServers',
    );
  }
}
