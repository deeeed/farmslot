import { isDeepStrictEqual } from 'node:util';

import {
  priorQaInput,
  type Run,
  type RunCreateParams,
  stripSourcePatchContent,
} from '@farmslot/protocol';

// Compile-time completeness keeps new dispatch inputs in queued revalidation.
const REQUEST_FIELDS = {
  sourceSelections: true,
  qaMode: true,
  priorQaRunId: true,
  qaDeltaPolicy: true,
  qaProfileId: true,
  qaInputs: true,
  flowType: true,
  project: true,
  ticketOrPr: true,
  familyId: true,
  parentRunId: true,
  familyRootTicketOrPr: true,
  lane: true,
  variant: true,
  taskTemplate: true,
  executionTemplateId: true,
  skillsSourceOverride: true,
  skillsRef: true,
  reviewWorkspaceTarget: true,
  slotId: true,
  taskFile: true,
  branch: true,
  ticketData: true,
  engineState: true,
  completionPolicy: true,
  pipelineReview: true,
  startRef: true,
  startRefSource: true,
  prNumber: true,
  nativeSession: true,
  model: true,
  runner: true,
  harnessProfile: true,
  transport: true,
  nativeProfile: true,
  scripted: true,
  effort: true,
  app: true,
  domain: true,
  mode: true,
  skipPrepare: true,
  startRefSkipPrepareVerified: true,
  prepareProfile: true,
  waitPolicy: true,
  branchUpdateStrategy: true,
  nudgeReuse: true,
  freshReuse: true,
  replaceFailed: true,
  reviewTier: true,
  publishReview: true,
  reviewTeamId: true,
  reviewAutoFinish: true,
  reviewMode: true,
  reviewValidationDepth: true,
  reviewPolicy: true,
  reviewSequence: true,
  reviewContext: true,
  reviewSequenceContext: true,
  safetyTier: true,
  privacyTier: true,
  autoFailover: true,
  pressureOverride: true,
  pressureAdmissionRef: true,
  allowedSlots: true,
  requiredCapabilities: true,
  backlogItemId: true,
  workGraphId: true,
  workNodeId: true,
  launchPlanId: true,
  launchCandidateId: true,
  launchGroupId: true,
  launchSlotPolicy: true,
  launchAttempt: true,
  devInteractiveProfile: true,
  tags: true,
  initialContext: true,
  devChecklist: true,
  taskNote: true,
  interactive: true,
  parentSession: true,
} satisfies Record<keyof RunCreateParams, true>;

/** Retain caller choices without copying unknown wire fields or trusted verification flags. */
export function captureRunCreationRequest(params: RunCreateParams): RunCreateParams {
  const result: RunCreateParams = {
    flowType: params.flowType,
    project: params.project,
    ticketOrPr: params.ticketOrPr,
  };
  const copy = <Key extends keyof RunCreateParams>(key: Key): void => {
    if (key !== 'startRefSkipPrepareVerified' && params[key] !== undefined)
      result[key] = structuredClone(params[key]);
  };
  for (const key of Object.keys(REQUEST_FIELDS) as Array<keyof RunCreateParams>) copy(key);
  // Local patch bytes are sealed at ingress; retained requests keep only their digests.
  if (result.sourceSelections)
    result.sourceSelections = result.sourceSelections.map(stripSourcePatchContent);
  return result;
}

export function assertReplannedQa(
  run: Pick<Run, 'priorQa' | 'qaAfterReview'>,
  plan: Pick<Run, 'priorQa' | 'qaAfterReview'>,
) {
  if (!isDeepStrictEqual(priorQaInput(plan.priorQa), priorQaInput(run.priorQa)))
    throw new Error('Prior QA changed during source revalidation');
  const originalQa = run.qaAfterReview;
  const plannedQa = plan.qaAfterReview;
  if (
    originalQa?.version !== plannedQa?.version ||
    !isDeepStrictEqual(originalQa?.selection, plannedQa?.selection) ||
    !isDeepStrictEqual(originalQa?.execution, plannedQa?.execution) ||
    !isDeepStrictEqual(originalQa?.review, plannedQa?.review)
  )
    throw new Error('Automatic QA admission contract changed during source revalidation');
}
