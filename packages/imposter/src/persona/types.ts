/**
 * The persona contract (docs/archive/IMPOSTER.md §3.2).
 *
 * A persona is deliberately thin, because most of what the imposter needs is
 * already captured truth: canonical `groundtruth.json` supplies binary names,
 * argv surface, channels, event names, and payload schemas. The split source
 * documents stay Surface-owned authoring inputs and are never read here.
 *
 * What a persona adds is only what the ASM cannot know: which semantic ops map
 * to which channel emissions, and what a session emits at boot.
 */

import type { PayloadSchema, SurfaceModel } from '@vibefield/puppeteer-surface';
import type { ServeDocument } from '../session/serve.ts';

/**
 * The vendor-neutral op vocabulary (§2). Deliberately small and semantic: it
 * is NOT a superset of every vendor's events. Anything not expressible as an
 * op — faults, duplicates, out-of-order arrival, unknown native events — is
 * written as a raw emission in a scenario instead.
 */
export const OP_NAMES = [
  // Protocol/bootstrap traffic that precedes creation of a vendor session.
  'session.initialize',
  // Portable scenario lifecycle. `session.ready` expresses boot-finished
  // authoring intent; it does not claim a vendor emitted a readiness event.
  'session.start',
  'session.ready',
  'session.end',
  // Turn ops.
  'turn.start',
  'assistant.delta',
  'tool.start',
  'tool.end',
  'permission.ask',
  'turn.end',
  // A voice call that the session holds beside its turns.
  'voice.start',
  'voice.end',
  'usage.refresh',
] as const;

export type OpName = (typeof OP_NAMES)[number];

export type OpChannel =
  'hook' | 'transcript' | 'statusline' | 'jsonrpc' | 'http' | 'sse' | 'native-log' | 'native-state' | 'native-index';

/**
 * A declarative REST route served by an HTTP/SSE persona.
 *
 * `event`, `method`, and `path` are vendor vocabulary and therefore live in
 * persona data. `action` is the small transport-neutral store operation the
 * shared server performs after the ASM accepts the request.
 */
export interface HttpServeRoute {
  event: string;
  method: string;
  path: string;
  action:
    | 'event.subscribe'
    | 'session.create'
    | 'session.list'
    | 'session.get'
    | 'session.messages'
    | 'session.status'
    | 'session.prompt'
    | 'session.abort'
    | 'session.children'
    | 'session.diff'
    | 'session.delete'
    | 'session.update'
    | 'session.fork'
    | 'permission.list'
    | 'permission.reply'
    | 'question.list'
    | 'question.reply'
    | 'question.reject'
    | 'vcs.diff';
}

/**
 * How one SSE frame carries an event. OpenCode 1.x frames `{id,type,properties}`.
 * 2.x (probe 2026-11-04) frames `{id,created,type,location?,data,durable?}`:
 * `location` is `{directory}` and is absent on some types, `durable` is
 * `{aggregateID,seq,version}` on the durable `session.*` types only, and the
 * connect frame is `{id,type,data}`. Key order on the wire follows that list.
 */
export interface HttpServeEnvelope {
  /** Record key holding the event payload. */
  payloadKey: string;
  /**
   * Whether a reader also accepts the payload as an encoded JSON string (2.x
   * declares `V2EventEncoded` that way, though its wire carries an object).
   * Absent means object only, as 1.x.
   */
  encodedPayload?: boolean;
  /** Optional wall-clock (epoch ms) key stamped on every frame except the connect frame. */
  clockKey?: string;
  /** Type of the frame every stream opens with. */
  connectedType: string;
  /** Sibling `{directory}` scope between type and payload; stamped when the directory is known. */
  location?: {
    key: string;
    /** Types the vendor sends without a location. */
    omitTypes: string[];
  };
  /**
   * Sibling `{aggregateID, seq, version}` after the payload on the listed types.
   * `seq` counts from 0 per session and advances whether or not a client is
   * connected, so a reconnecting reader sees the gap the vendor would leave.
   */
  durable?: {
    key: string;
    version: number;
    types: string[];
  };
}

/**
 * How the native viewer reaches an existing server. Exactly one of `command`
 * (`opencode attach <url>`) or `serverFlag` (`opencode --server <url> … <dir>`)
 * selects the invocation; flag lists are aliases, first match wins.
 */
export interface HttpServeAttach {
  command?: string;
  serverFlag?: string;
  sessionFlag: string[];
  /** Directory flag, or `undefined` when the directory is the first positional argument. */
  directoryFlag?: string;
  /** Root flags that take a value, so the positional directory is not mistaken for one. */
  valueFlags: string[];
  /** Prompt body template; whole-string `$text` and `$messageId` are substituted. */
  promptBody: Record<string, unknown>;
  /**
   * Key of the message array when the messages route pages its answer (2.x
   * `{data, cursor}`); each message then draws whole. Absent, the route answers
   * a bare `{info, parts}[]` drawn as native update frames.
   */
  messageListKey?: string;
}

export interface HttpServeDocument {
  $server: {
    command: string;
    hostnameFlag: string;
    portFlag: string;
    defaultHostname: string;
    defaultPort: number;
    directoryQuery: string;
    directoryHeader: string;
    /** Machine-readable stdout readiness line; `$origin` is substituted. */
    readiness: string;
    auth: {
      /** Absent when the vendor fixes the username. */
      usernameEnv?: string;
      /** Ordered: the first variable that is set supplies the password. */
      passwordEnv: string[];
      defaultUsername: string;
      realm: string;
      unauthorizedBody: unknown;
    };
    envelope: HttpServeEnvelope;
    attach: HttpServeAttach;
  };
  routes: HttpServeRoute[];
}

/**
 * A vendor-owned durable session layout.
 *
 * This is intentionally a persona projection rather than shared truth. The
 * Surface model says that the channels/files exist; the persona says how an
 * emulated session materializes them. Path components are substituted one at
 * a time, so a dynamic `$encodeURIComponent:$threadCwd` component and
 * `$sessionId` never need string interpolation.
 */
export interface NativeStoreDocument {
  /** Vendor environment variable used by its real binary (for example GROK_HOME). */
  rootEnv?: string | undefined;
  /** Relative directory components below the isolated Imposter root. */
  sessionPath: string[];
  /** Append-only JSONL filename used by `native-log` bindings or protocol mirroring. */
  updatesFile?: string | undefined;
  /** Nested append-only path below the session directory (for example agents/main/wire.jsonl). */
  updatesPath?: string[] | undefined;
  /** Append-only JSONL index path below the native root (for example session_index.jsonl). */
  indexPath?: string[] | undefined;
  /** Native JSONL carrier. Omitted preserves the legacy timestamp/method/params envelope. */
  recordFormat?: 'method-params' | 'flat-record' | undefined;
  /** Discriminator field for a flat record. Defaults to `type`. */
  recordTypeField?: string | undefined;
  /** Optional field that contains the event payload inside the flat carrier. */
  recordPayloadField?: string | undefined;
  /**
   * Optional per-record native clock synthesized only when the op did not supply one. On the
   * method-params envelope it sets the format of the envelope's own `timestamp` (whose field is
   * fixed); the legacy default stays epoch milliseconds.
   */
  recordTimestamp?:
    | {
        field: string;
        format: 'epoch-ms' | 'epoch-seconds' | 'iso';
        omitFor?: string[] | undefined;
      }
    | undefined;
  /**
   * Method-params envelope only: a per-session event ordinal written into `params._meta.<metaField>`
   * as `<params.sessionId>-<n>` when the op did not supply one (Grok's `_meta.eventId`). The ordinal
   * continues after the highest one already in the journal, so a resumed session never reuses one.
   */
  recordEventId?: { metaField: string } | undefined;
  /** Fields merged into each restored record's `params._meta` when a session is replayed on resume. */
  replayMeta?: Record<string, unknown> | undefined;
  /** Optional append-order ordinal synthesized only when the op did not supply one. */
  recordSequence?:
    | {
        field: string;
        start?: number | undefined;
      }
    | undefined;
  /** Optional fresh record id and previous-record correlation for append-only journals. */
  recordIdentity?:
    | {
        idField: string;
        parentField?: string | undefined;
        omitParentFor?: string[] | undefined;
      }
    | undefined;
  /** Event types that can occur at most once in one append-only journal. */
  singletonEvents?: string[] | undefined;
  /** Persist validated JSON-RPC notifications so a served thread can replay them on resume. */
  mirrorJsonRpc?: boolean | undefined;
  /** The ones the vendor tells once and keeps nowhere: a client that resumes the thread hears nothing of them. */
  mirrorExcept?: string[] | undefined;
}

/**
 * One channel emission produced by an op.
 *
 * `event` plus `with` rather than a bare name lookup, because the two adapter
 * families discriminate differently (§2.1): claude gives each op a distinct
 * hook name, while codex routes several ops through one JSON-RPC method and
 * discriminates by item type inside the payload. A payload template covers
 * both. Templates may reference `$op.<field>` for the op's own arguments, plus
 * the usual `$uuid:name` / `$now` / binding substitutions.
 */
export interface OpBinding {
  channel: OpChannel;
  /** Bindings for a matching tool replace the default bindings for that op. */
  tool?: string;
  /**
   * Send as a SERVER request and suspend the op until the client replies,
   * binding the reply as `$response` for the ops that follow. Only meaningful
   * on the jsonrpc channel; this is how an approval resolves (§9.3).
   */
  await?: boolean;
  /** Hook event name, or JSON-RPC method. Absent for pure transcript writes. */
  event?: string;
  with?: Record<string, unknown>;
}

/** One op may fan out to several channels; order within an op is preserved. */
export type OpsDocument = Record<string, OpBinding[]>;

/** Curated developer-facing scenario catalog, kept separate from native truth. */
export const RUNFLOW_KINDS = ['typical', 'lifecycle', 'vendor', 'adversarial', 'fault'] as const;
export type RunflowKind = (typeof RUNFLOW_KINDS)[number];

export const RUNFLOW_DANGERS = ['safe', 'disruptive', 'terminal'] as const;
export type RunflowDanger = (typeof RUNFLOW_DANGERS)[number];

/**
 * One persona-owned runflow exposed by the adaptation devkit.
 *
 * A runflow does not introduce another workflow language: `scenario` points at
 * a normal, validated scenario document. Counts, native names, channels, and
 * request requirements are derived by the persona loader so catalog prose
 * cannot drift away from the executable script.
 */
export interface RunflowDescriptor {
  id: string;
  /** Cross-persona semantic intent used to compare equivalent native flows. */
  intent: string;
  scenario: string;
  title: string;
  summary: string;
  kind: RunflowKind;
  danger: RunflowDanger;
  tags: string[];
  defaultStimulus: Record<string, unknown>;
  defaultSpeed: number;
  /** Derived executable metadata. */
  steps: number;
  events: string[];
  channels: string[];
  requiresClient: boolean;
}

export interface OpInvocation {
  op: string;
  with?: Record<string, unknown>;
}

export interface PersonaDocument {
  vendor: string;
  /**
   * Where the ASM lives. With `package`, it is resolved through that package's
   * manifest — captured truth, Surface-owned. Without it, `path` is
   * relative to the persona directory, which is only legitimate for a vendor
   * that has no captures because it does not exist (see personas/synthetic).
   */
  asm: { package?: string; path: string };
  /** Vendor binary names this persona answers to, resolved via argv0 (§6). */
  shimNames: string[];
  /**
   * Fields merged into every emission on this persona's event channel, as a
   * substitution template (`$sessionId`, `$transcriptPath`, `$cwd`, …).
   *
   * This is persona-owned rather than hard-coded because the envelope is
   * vendor vocabulary: claude sends `session_id`/`transcript_path`, and a
   * vendor that sends something else must be describable without editing the
   * session. Hard-coding claude's shape here was the single most claude-shaped
   * thing left in the contract (found 2026-08-08 by writing a second persona).
   */
  envelope: Record<string, unknown>;
  /**
   * Field the event's own name is written into before delivery — claude's
   * `hook_event_name`. Omit when the vendor's transport carries the name out
   * of band and the payload must not gain a field the ASM has never seen.
   */
  eventNameField?: string;
  /**
   * When set (Hermes `event`), JSON-RPC notifications are wrapped as
   * `{ method, params: { type, session_id, payload } }` so the wire matches
   * tui_gateway rather than using the event name as the RPC method.
   */
  jsonrpcEventMethod?: string;
  /** Template used only when argv does not provide a native session id. */
  sessionIdTemplate?: string;
  /**
   * Session-scoped vocabulary this vendor mints at start, as templates resolved
   * once against the base bindings (`$uuid:thread`, `$cwd`, …).
   *
   * Codex needs it because its ids exist before any client does: a real `codex`
   * TUI owns a thread from launch, and only the SERVE fork mints one from
   * `thread/start`. Without this, interactive `session.start` templated
   * `$threadId` against nothing and substitution left the literal — so the
   * imposter recorded a `thread/started` whose id was the string "$threadId"
   * (caught 2026-08-09 by asserting on the emitted log, which the ASM cannot
   * catch: "$threadId" is a perfectly good string).
   *
   * It belongs to the persona and not to the session because `$threadId` is
   * codex's word. The session stays vendor-neutral, exactly as it does for the
   * envelope.
   */
  bindings?: Record<string, unknown>;
  /** Optional vendor-native durable session store. */
  nativeStore?: NativeStoreDocument;
  /** Ops emitted when a session starts, before any stimulus. */
  boot: OpInvocation[];
  /**
   * Ops emitted instead of `boot` when the launch resumes a session by id (the persona's `resume`
   * flag names one): a vendor that announces a resumed session differently says so here. Absent,
   * a resume boots like a fresh start.
   */
  resumeBoot?: OpInvocation[];
}

export interface Persona {
  vendor: string;
  /**
   * The JSON-RPC serve table, when this vendor is served rather than only
   * emitted (§9.3). REST-native vendors use `httpServe` beside it.
   */
  serve?: ServeDocument;
  /** Declarative HTTP/SSE server surface for REST-native vendors. */
  httpServe?: HttpServeDocument;
  version: string;
  document: PersonaDocument;
  model: SurfaceModel;
  ops: OpsDocument;
  /** Curated scenarios for one-click devkit execution; never native evidence. */
  runflows: RunflowDescriptor[];
  /** Declared channels, from the ASM, under the vendor's own names. */
  channels: string[];
  /**
   * The vendor's channel name for one delivery kind — `hook` is called `hook`
   * by claude and could be called anything by anyone else. Without this the
   * session would drop `hook` while the console showed the vendor's real name
   * still live, and a channel-drop fault would silently do nothing.
   */
  channelFor(kind: OpChannel): string | undefined;
  schemaFor(event: string): PayloadSchema | undefined;
  resultSchemaFor(event: string): PayloadSchema | undefined;
  recordSchemaFor(event: string): PayloadSchema | undefined;
  /** ASM validation for one wire payload; empty means valid. */
  validate(event: string, payload: Record<string, unknown>): string[];
  /** ASM validation for one served request result; empty means valid/unmodelled. */
  validateResult(event: string, result: unknown): string[];
  /** ASM validation for the complete native transport record. */
  validateRecord(event: string, record: unknown, channel?: string): string[];
  /**
   * Argv flag aliases for a launch-recipe key, from `detection.json`
   * (`probedFlags` + `launchFlags`), e.g. `name` -> ['-n', '--name'].
   */
  flagsFor(key: string, fallback: string): string[];
}
