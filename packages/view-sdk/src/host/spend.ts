/**
 * Spend over a window as a host lends it to a view (capability `spend`), as `history.ts` lends the past. The ask is
 * the manifest's, and the view names the window in its report (`ViewReport.spendSpan`).
 */

import type { MonitorSpendSnapshot, MonitorSpendSpan } from '../model.js';
import type { MonitorSpend, MonitorView } from '../view.js';

/** Whether the view declares the capability: the host's one reason to read the record. */
export function viewWantsSpend(view: Pick<MonitorView, 'manifest'>): boolean {
  return view.manifest.capabilities?.optional?.includes('spend') === true;
}

export interface LendSpendOptions {
  /** The window this answers. */
  readonly span: MonitorSpendSpan;
  /** The replica's theme function: a project's sequence, or the neutral ramp. */
  readonly colourFor: (seq: number | undefined) => string;
}

/** `spend` as a view sees it. Call it once per snapshot (and per theme), never per publish. */
export function lendSpend(spend: MonitorSpendSnapshot, { span, colourFor }: LendSpendOptions): MonitorSpend {
  const sessions = spend.sessions.map((session) =>
    Object.freeze({ ...session, colour: colourFor(session.project?.seq) }),
  );
  return Object.freeze({ ...spend, span, sessions: Object.freeze(sessions) });
}
