import { decisionNeedsOperator, evalRunIdentityView, type Run } from '@farmslot/protocol';

import type { DecisionPresentation } from '../../lib/decision-presentation';
import { colors } from '../../lib/theme';

export const TONE_COLORS: Record<DecisionPresentation['tone'], string> = {
  ok: colors.statusOk,
  warn: colors.statusWarn,
  fail: colors.statusFail,
  info: colors.accent,
};

/** Open decisions a person has to make; a queued slot wait is not one. */
export function pendingDecisionCount(run: Pick<Run, 'decisions'>): number {
  return (run.decisions ?? []).filter(decisionNeedsOperator).length;
}

/** The Run evidence heading: an eval trial reads as its source, any other run as its summary. */
export function runEvidenceTitle(run: Run): { title: string; verbatim: boolean } {
  const source = evalRunIdentityView(run)?.title;
  return { title: source ?? run.summary ?? run.ticketOrPr, verbatim: source !== undefined };
}
