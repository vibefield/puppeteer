/**
 * What a running agent's context window holds, part by part, read when somebody asks. It belongs to the adapter: only
 * the agent knows what it put before the model, and each says it in its own way. An adapter folds that into the five
 * parts below and keeps the agent's own names; the words a person reads are the host's.
 */

/** The parts every agent's own division is folded into, in the order a window is filled. */
export type AgentContextPartId = 'system' | 'mcp' | 'skills' | 'instructions' | 'conversation';

/** One thing in a part. */
export interface AgentContextEntry {
  /**
   * `section` = a piece the agent divides its window by. `server` = an MCP server. `skills` = the skills of one source.
   * `file` = a file of instructions.
   */
  readonly kind: 'section' | 'server' | 'skills' | 'file';
  /**
   * A section's id (`builtin-tools`, `system-prompt`, `tool-results`, …), a server's or a plugin's own name, a file's
   * path. Skills of no plugin are named by their `scope`.
   */
  readonly name: string;
  /** Absent: the agent gives no figure for it alone. */
  readonly tokens?: number | undefined;
  /** Whose the skills or the file are, where the agent says. */
  readonly scope?: 'agent' | 'user' | 'project' | 'plugin' | 'managed' | undefined;
  /** Why a server lends nothing. Absent: it is connected, or the agent does not say. */
  readonly state?: 'pending' | 'failed' | 'needs-auth' | 'disabled' | undefined;
  /** A server's tools, a source's skills. `about` is their author's own line. */
  readonly holds?:
    | readonly {
        readonly name: string;
        readonly tokens?: number | undefined;
        readonly about?: string | undefined;
        /**
         * A skill's own file, by its absolute path, where the agent says it or the adapter knows its folder. Absent for
         * a tool.
         */
        readonly path?: string | undefined;
      }[]
    | undefined;
}

export interface AgentContextPart {
  readonly id: AgentContextPartId;
  /** Absent: the agent gives no figure for the part alone. */
  readonly tokens?: number | undefined;
  /** How many servers, skills or files it holds, where the agent counts them and names none. */
  readonly count?: number | undefined;
  /** Empty with no `count`: the part holds nothing. */
  readonly entries: readonly AgentContextEntry[];
}

export interface AgentContextReading {
  /** What the window holds, as the model counted it at its last request. Parts that all have a figure add up to it. */
  readonly usedTokens: number;
  readonly windowTokens: number;
  /** Where the agent makes room by itself. Absent: it waits until the window is full, or does not say. */
  readonly compactsAtTokens?: number | undefined;
  readonly parts: readonly AgentContextPart[];
}

export type AgentContextReceipt =
  | { status: 'read'; reading: AgentContextReading }
  | {
      status: 'unavailable';
      reason: string;
      /** False: this agent never says it, and there is no use in asking again. Absent means a later ask may be answered. */
      retryable?: boolean | undefined;
    };

export interface AgentContextService {
  /** The agent answers from what it holds, whatever it is doing: no turn, no request to a model, nothing typed. */
  read(): Promise<AgentContextReceipt>;
}
