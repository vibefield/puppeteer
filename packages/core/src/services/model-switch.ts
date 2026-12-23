/**
 * Changing the model, or one of its controls, of an agent that is already
 * running. It belongs to the adapter: the command that switches a model in one
 * TUI opens a picker in another and is ordinary prose to a third, so neither a
 * host nor a view may assume one.
 *
 * An adapter never types it. What a person has half written in the agent's
 * input would take the command with it, and both would go to the model as one
 * message. An agent that can be asked in no other way has no model switch.
 *
 * One request changes one thing.
 */

/** One change: the model, or one control of the model that is serving now. */
export type AgentModelSwitchRequest =
  | {
      kind: 'model';
      /** The model, as the agent's own catalog names it (`AgentModelChoice.id`). */
      modelId: string;
    }
  | {
      kind: 'control';
      /** The control, as the catalog names it (`AgentModelControl.id`). */
      controlId: string;
      /** One of that control's own values (`AgentModelControl.values[].id`). */
      value: string;
    };

/**
 * `sent` = the agent itself took the request, by whatever it answers an adapter with, never that the switch took. An
 * agent may still resolve the asked model to another one, or serve another until its next turn; what it serves
 * afterwards is its own `model:updated` and `effort:updated` evidence, and only that.
 */
export type AgentModelSwitchReceipt =
  | { status: 'sent' }
  | {
      status: 'rejected';
      reason: string;
      /** False: no later attempt can land. Absent means a later attempt may. */
      retryable?: boolean | undefined;
    };

/** What a running agent's model switch can change, so a host can offer exactly that. */
export interface AgentModelSwitchOffer {
  /** Whether the model itself can be changed. */
  readonly model: boolean;
  /** The roles of the controls that can be changed (`AgentModelControl.role`). */
  readonly controls: readonly string[];
  /**
   * How far the agent keeps a switch: `session` = this run alone; `default` = the agent also saves it as its own
   * default for the sessions it starts later. A host says so before it asks.
   */
  readonly persistence: 'session' | 'default';
  /**
   * What stands now for a control the agent's state has no word for, by its role: the state says the model and the
   * effort already. A role left out is not known, and a host shows it so, never as off.
   */
  readonly now?: Readonly<Record<string, string>>;
}

export interface AgentModelSwitchService {
  readonly offer: AgentModelSwitchOffer;
  /**
   * Whether this agent takes `request` whatever it is doing: in a turn, at a dialog, with no eye on its turns. Absent
   * or false, the runtime's `Agent.switchModel` asks it only of an agent it has seen idle.
   */
  takesWhileBusy?(request: AgentModelSwitchRequest): boolean;
  /** Ask for one change. It sends the request whatever the agent is doing; the runtime decides when it may. */
  submit(request: AgentModelSwitchRequest): Promise<AgentModelSwitchReceipt>;
}
