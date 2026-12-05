export interface DecisionDockActionInput {
  id: string;
  label: string;
  style: 'primary' | 'secondary' | 'danger';
  disabled: boolean;
  /** Actions requiring inline form pickers (e.g. review dispatch picker or attestation text). */
  requiresInlineForm?: boolean;
}

export interface DecisionDockInput {
  embedded?: boolean;
  resolved: boolean;
  isHumanGate: boolean;
  isResultDecision: boolean;
  requiresInlineSlotSelection: boolean;
  actions: readonly DecisionDockActionInput[];
}

export interface DecisionDockAction {
  id: string;
  label: string;
  style: 'primary' | 'secondary' | 'danger';
  disabled: boolean;
}

export type DecisionDockState =
  | { kind: 'hidden' }
  | {
      kind: 'jump';
      label: string;
      hint: string;
    }
  | {
      kind: 'actions';
      primary: DecisionDockAction | null;
      secondary: readonly DecisionDockAction[];
      overflowCount: number;
    };

export const MAX_DOCK_SECONDARY_ACTIONS = 2;

export interface EvaluateDecisionActionsContext {
  actionsCurrent: boolean;
  withheldActionIds: { has(id: string): boolean };
  attestedActionId: string;
  attestationValid: boolean;
  hasRunMeta: boolean;
  isReviewPosting: boolean;
  reviewPostBlocked: boolean;
  hasSlotPicker: boolean;
  hasSelectedSlot: boolean;
}

export function evaluateDecisionActions(
  actions: readonly {
    id: string;
    label: string;
    style: 'primary' | 'secondary' | 'danger';
    description?: string;
  }[],
  ctx: EvaluateDecisionActionsContext,
): Array<DecisionDockActionInput & { description?: string }> {
  return actions.map((action) => {
    const isAttested = action.id === ctx.attestedActionId;
    const disabled =
      !ctx.actionsCurrent ||
      ctx.withheldActionIds.has(action.id) ||
      (isAttested && (!ctx.attestationValid || !ctx.hasRunMeta)) ||
      (ctx.isReviewPosting && action.id === 'post' && (ctx.reviewPostBlocked || !ctx.hasRunMeta)) ||
      (ctx.hasSlotPicker && action.id === 'pick' && !ctx.hasSelectedSlot);
    return {
      id: action.id,
      label: action.label,
      style: action.style,
      description: action.description,
      disabled,
      requiresInlineForm: action.id === 'request-review' || (isAttested && !ctx.attestationValid),
    };
  });
}

export function deriveDecisionDockState(input: DecisionDockInput): DecisionDockState {
  if (input.embedded || input.resolved || input.actions.length === 0) {
    return { kind: 'hidden' };
  }

  if (input.isHumanGate) {
    return {
      kind: 'jump',
      label: 'Jump to Actions ↓',
      hint: 'Review gate checks & publish below',
    };
  }

  if (input.isResultDecision) {
    return {
      kind: 'jump',
      label: 'Jump to Actions ↓',
      hint: 'Complete decision controls below',
    };
  }

  if (input.requiresInlineSlotSelection) {
    return {
      kind: 'jump',
      label: 'Jump to Actions ↓',
      hint: 'Select a candidate slot below',
    };
  }

  const directActions: DecisionDockAction[] = [];
  let inlineOnlyCount = 0;

  for (const action of input.actions) {
    if (action.requiresInlineForm) {
      inlineOnlyCount += 1;
      continue;
    }
    directActions.push({
      id: action.id,
      label: action.label,
      style: action.style,
      disabled: action.disabled,
    });
  }

  if (directActions.length === 0) {
    return {
      kind: 'jump',
      label: 'Jump to Actions ↓',
      hint: 'Complete required options below',
    };
  }

  const primaryIndex = directActions.findIndex((action) => action.style === 'primary');
  const resolvedPrimaryIndex =
    primaryIndex >= 0
      ? primaryIndex
      : directActions.findIndex((action) => action.style !== 'danger');
  const effectivePrimaryIndex = resolvedPrimaryIndex >= 0 ? resolvedPrimaryIndex : 0;

  const primary = directActions[effectivePrimaryIndex] ?? null;
  const remaining = directActions.filter((_, index) => index !== effectivePrimaryIndex);
  const secondary = remaining.slice(0, MAX_DOCK_SECONDARY_ACTIONS);
  const overflowCount = Math.max(0, remaining.length - secondary.length) + inlineOnlyCount;

  return {
    kind: 'actions',
    primary,
    secondary,
    overflowCount,
  };
}
