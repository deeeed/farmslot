import {
  adoptedPublicationTarget,
  type FlowType,
  isPiFarmslotHarnessProfileId,
  PR_BOUND_FLOW_TYPES,
  publishedBranchOf,
  type Run,
  type RunCreateParams,
} from '@farmslot/protocol';

import {
  buildFollowUpClassification,
  buildFollowUpLineage,
} from '../family-observability/context.js';

import { resolveCIWatchChainFlowType } from './dispatch-policy.js';
import { hasValidPrNumber } from './gate-policy.js';

export function buildCIWatchChainedRunParams(
  current: Pick<
    Run,
    | 'engineState'
    | 'project'
    | 'ticketOrPr'
    | 'slotId'
    | 'branch'
    | 'mode'
    | 'prNumber'
    | 'summary'
    | 'metrics'
    | 'id'
    | 'familyId'
    | 'familyRootTicketOrPr'
    | 'parentRunId'
    | 'lane'
    | 'variant'
    | 'safetyTier'
    | 'allowedSlots'
    | 'backlogItemId'
    | 'ticketData'
    | 'effort'
    | 'requestedHarnessProfile'
    | 'harnessProfile'
  >,
  dispatchAction: string | null | undefined,
  ciRepo?: string | null,
): {
  flowType: FlowType;
  createParams: RunCreateParams;
  updateFields: Partial<Run>;
  engineFlags: { skipPrepare?: true; warmSessionReuse?: true };
} | null {
  const adopted = adoptedPublicationTarget(current);
  ciRepo = adopted?.repository ?? ciRepo;
  const flowType = resolveCIWatchChainFlowType(dispatchAction);
  if (!flowType) return null;
  // prNumber === 0 is the invalid sentinel (review-input capture rejects it);
  // chaining a PR-bound flow on owner/repo#0 would dispatch against an invalid PR.
  const validPr = hasValidPrNumber(current);
  // Both chained flows (pr-complete, update-branch) are PR-bound: they must carry
  // an owner/repo#N ref, not the parent's inherited MANUAL-*/PROJ-* ticket, or
  // runCreate's validateTicketRef rejects them. There is a valid prNumber by
  // construction on the CI-conflict / CI-fail chain paths.
  const ticketOrPr =
    PR_BOUND_FLOW_TYPES.has(flowType) && validPr && ciRepo
      ? `${ciRepo}#${current.prNumber}`
      : current.ticketOrPr;
  return {
    flowType,
    createParams: {
      flowType,
      project: current.project,
      ticketOrPr,
      slotId: current.slotId ?? undefined,
      // Work follows the PR, whose branch may differ from the run's (an adopted, republished PR).
      branch: publishedBranchOf(current),
      // Chained runs inherit the parent's runner+model unchanged. The parent
      // already validated that combo at runCreate, so propagating it can't
      // produce an impossible runner+model wedge. Flow-specific model
      // preferences (e.g. "update-branch wants the strongest model") belong in
      // project config, not hard-coded constants — see project.json.
      model: current.metrics.model ?? undefined,
      runner: current.metrics.runner ?? undefined,
      ...(current.requestedHarnessProfile
        ? { harnessProfile: current.requestedHarnessProfile }
        : current.harnessProfile && isPiFarmslotHarnessProfileId(current.harnessProfile.id)
          ? { harnessProfile: current.harnessProfile.id }
          : {}),
      effort: current.effort,
      // Continue the execution mode the operator chose for this run family.
      mode: current.mode,
      // Chained CI-watch runs inherit parent's safety tier (ADR-023) and
      // the operator's machine/allowed-slot restriction so the chain
      // doesn't leak onto a machine the user filtered out.
      safetyTier: current.safetyTier,
      backlogItemId: current.backlogItemId,
      // update-branch prefers rebase for agent-owned PR branches (ADR-042); the
      // worker downgrades to merge when project policy disallows force-push.
      ...(flowType === 'update-branch' ? { branchUpdateStrategy: 'rebase' as const } : {}),
      allowedSlots:
        current.allowedSlots && current.allowedSlots.length > 0
          ? [...current.allowedSlots]
          : undefined,
      ...buildFollowUpLineage(current),
      ...buildFollowUpClassification(current),
    },
    updateFields: {
      ...(validPr ? { prNumber: current.prNumber } : {}),
      ...(current.summary ? { summary: current.summary } : {}),
    },
    // CI-watch follow-ups are intentionally chained onto the just-completed,
    // keep-warm slot. Re-running full PREPARE here tears down that known-good
    // browser/profile and can fail before the follow-up worker even sees the
    // task (for example on Example App unlock actionability flakes). Prefer
    // warmSessionReuse so DISPATCH hands the task to the still-alive parent
    // worker; fall back to fresh launch when the session is gone.
    // An adopted PR on another branch is not the slot's checkout: prepare the PR instead of reusing it.
    engineFlags:
      current.slotId && publishedBranchOf(current) === current.branch
        ? { skipPrepare: true, warmSessionReuse: true }
        : {},
  };
}
