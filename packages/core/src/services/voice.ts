/**
 * A spoken call with an agent that is already running: a person's device at one end, the agent's vendor at the other,
 * held on the agent's own thread, so what is said and what is done stand in one conversation.
 *
 * The sound never comes here. The device offers a WebRTC line and the agent answers it; both voices then run between
 * the device and the vendor. What passes through this service is the offer and its answer, the words as the agent
 * writes them down, and what the host tells the voice. It keeps none of them, and no `reason` or `detail` it gives
 * holds any of them, so a host may write those down.
 *
 * A thread holds one call. `start` while one stands is refused as `busy`: whose call ends is the host's to decide, and
 * `stop` ends it.
 */

/** What a call begins with: who the voice is, what it should know, and what was said before. */
export interface AgentVoiceItem {
  readonly role: 'developer' | 'user' | 'assistant';
  readonly text: string;
}

export interface AgentVoiceStart {
  /** The device's WebRTC offer (SDP). It holds the line's own secrets. */
  readonly offer: string;
  /**
   * Oldest first. The voice reads them before it hears anything. An agent has a limit for them: Codex takes 128, and
   * 8,192 tokens of text in all by its own estimate.
   */
  readonly items: readonly AgentVoiceItem[];
}

/**
 * Why a call was refused, for a host to say in its own words. `unsupported`: this agent, as it is installed or signed
 * in, never holds a call. `signed-out`: nobody is signed in. `busy`: the thread already holds a call. `unavailable`:
 * the agent or its vendor did not answer, and a later start may be answered.
 */
export type AgentVoiceRefusal = 'unsupported' | 'signed-out' | 'busy' | 'unavailable';

/** `answer`: the vendor's side of the WebRTC line (SDP), good for this one offer. */
export type AgentVoiceStartReceipt =
  { status: 'answered'; answer: string } | { status: 'rejected'; code: AgentVoiceRefusal; reason: string };

/** `sent` = the agent took it, never that the voice said it. */
export type AgentVoiceReceipt = { status: 'sent' } | { status: 'rejected'; reason: string };

export type AgentVoiceEvent =
  /** A piece of a line while it is said, whichever side says it; `said` ends the line. */
  | { type: 'saying'; who: 'person' | 'agent'; text: string }
  /** A whole line, as the agent wrote it down. */
  | { type: 'said'; who: 'person' | 'agent'; text: string }
  /** The voice passed work on: `text` is what was asked, and a turn of the thread does it. */
  | { type: 'handed-over'; text: string }
  /**
   * The call is over, and nothing more is told of it. `asked`: somebody stopped it. `lost`: its line, its thread or its
   * agent went away. `failed`: the agent gave it up; `detail` is the agent's own word for why, where it has one.
   */
  | { type: 'ended'; reason: 'asked' | 'lost' | 'failed'; detail?: string | undefined };

export interface AgentVoiceService {
  /** Dial. Settles once the line is answered or refused; what is said then arrives through `subscribe`. */
  start(request: AgentVoiceStart): Promise<AgentVoiceStartReceipt>;
  /**
   * Take the agent back onto a line that still stands after `stop`, by the vendor's id of it, which the device knows.
   * For a move that failed: the line it was leaving is the one to go on with.
   */
  rejoin(lineId: string): Promise<AgentVoiceReceipt>;
  /** Tell the voice something as its developer, never as the person. What the text asks decides whether it speaks. */
  tell(text: string): Promise<AgentVoiceReceipt>;
  /** Have the voice say this now. */
  speak(text: string): Promise<AgentVoiceReceipt>;
  /**
   * Have the agent let go of the call: the one this service placed, or the one a `start` was refused as `busy` for.
   * Settles once the agent says that it has, and also when that word does not come: after a time, or as soon as the
   * connection to the agent drops. The call may still stand then, and the next `stop` or `start` asks again. The
   * device's own line is the device's to close.
   */
  stop(): Promise<void>;
  /** Hear of every call from here on. A host does so before it dials: a call can end in the breath it is answered in. */
  subscribe(listener: (event: AgentVoiceEvent) => void): () => void;
}
