import { decisionNeedsOperator, type Run } from '@farmslot/protocol';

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
