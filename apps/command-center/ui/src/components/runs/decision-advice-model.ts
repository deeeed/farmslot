import {
  decisionNeedsOperator,
  isDecisionAdviceDeclineAction,
  type RunDecision,
} from '@farmslot/protocol';

/** The panel is only mounted for decisions an operator must make between two alternatives. */
export function supportsDecisionAdvice(
  decision: Pick<RunDecision, 'actions' | 'payload' | 'resolvedAt' | 'type'>,
): boolean {
  if (!decisionNeedsOperator(decision) || decision.actions.length < 3) return false;
  const distinct = new Set(decision.actions.map((action) => action.id));
  const meaningful = decision.actions.filter((action) => !isDecisionAdviceDeclineAction(action.id));
  return (
    distinct.size >= 3 &&
    meaningful.length >= 2 &&
    meaningful.every((action) => action.description?.trim())
  );
}
