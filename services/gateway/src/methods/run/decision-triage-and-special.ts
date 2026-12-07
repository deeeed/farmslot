// Triage assessment verification and pre-restore decision validation helpers.
import { isDeepStrictEqual } from 'node:util';

import {
  assertReviewCurationFresh,
  Events,
  failureTriageCause,
  isAllowedRunDecisionAction,
  isHeldForResultDecision,
  isTerminalRunStatus,
  NATIVE_WORKER_RESUME_ACTION,
  needsGateParkRestore,
  RETROSPECTIVE_BATCH_EXTRACTED_ACTION,
  type Run,
  runClaimOverrideSnapshotIdentity,
  type RunDecision,
  type RunResolveDecisionParams,
  type RunResolveDecisionResult,
  SEND_BACK_TO_AGENT_ACTION,
} from '@farmslot/protocol';

import { digest, RUBRIC_VERSION } from '../../assessment/failure-triage/packet.js';
import { assessmentRecord } from '../../assessment/store.js';
import { GatewayMethodError } from '../../core/method-error.js';
import { readTriagePolicy } from '../../intelligence/triage/policy.js';
import { admittedFailureSnapshot } from '../../intelligence/triage/snapshot.js';
import { runGateDefinitionActions } from '../../run-engine/gate-prerequisites.js';
import { admitVisualRepair, type VisualRepairAdmission } from '../../run-engine/visual-repair.js';
import { currentSessionOriginator } from '../../security/work-originator.js';
import { assertAllowedSlotSelection } from '../dispatch/slot-scoring.js';

import type { RunEmit } from './create-types.js';
import type { RunResolveDecisionDependencies, TriageAssessmentPrice } from './decision-types.js';

export async function currentTriageSnapshot(
  runId: string,
  step: string,
  price: TriageAssessmentPrice,
) {
  const policy = await readTriagePolicy();
  if (!policy.enabled)
    throw new Error('Triage source approval is disabled; cannot verify saved advice');
  return admittedFailureSnapshot(runId, step, { ...policy, price });
}

export async function assertTriageDecisionReference(
  run: Run,
  assessmentId: string,
  getSnapshot: NonNullable<RunResolveDecisionDependencies['triageSnapshot']>,
): Promise<void> {
  const origin = currentSessionOriginator();
  if (origin.kind !== 'principal') throw new Error('Authenticated principal required');
  const record = await assessmentRecord(origin.principalId, assessmentId);
  const subject = record.subject.run;
  const step = run.steps.filter((candidate) => candidate.status === 'failed').at(-1);
  const identity = record.requestedIdentity;
  const price = record.reservation?.price;
  if (
    run.flowType !== 'dev' ||
    !step ||
    record.consumer !== 'failure-triage' ||
    record.status !== 'completed' ||
    record.result?.status !== 'completed' ||
    !failureTriageCause(record) ||
    subject?.id !== run.id ||
    subject.project !== run.project ||
    subject.step !== step.name ||
    !subject.sources ||
    !price ||
    !identity?.inputDigest ||
    !identity.questionSchemaHash ||
    !identity.provider ||
    !identity.model ||
    identity.provider !== price.provider ||
    identity.model !== price.model
  )
    throw new Error('Select a completed failure-triage assessment of this run and failed step');
  const snapshot = await getSnapshot(run.id, step.name, price);
  if (
    !isDeepStrictEqual(snapshot.sources, subject.sources) ||
    subject.snapshotHash !==
      digest({
        source: snapshot.snapshotHash,
        packet: identity.inputDigest,
        questions: identity.questionSchemaHash,
        provider: identity.provider,
        model: identity.model,
        rubric: RUBRIC_VERSION,
      })
  )
    throw new Error('Triage assessment is stale; refresh this failed step before deciding');
}

export async function resolveResultOrOutputReviewDecision(
  existing: Run,
  decision: RunDecision,
  params: RunResolveDecisionParams,
  emit: RunEmit,
): Promise<RunResolveDecisionResult | null> {
  if (decision.payload?.kind === 'result-decision') {
    const { resolveResultDecision } = await import('../../run-completion/result-decision.js');
    const run = await resolveResultDecision({
      runId: params.runId,
      decisionId: params.decisionId,
      actionId: params.actionId,
      ...(params.reason !== undefined ? { reason: params.reason } : {}),
    });
    emit(Events.RUN_UPDATED, { run });
    emit(Events.RUN_DECISION_RESOLVED, {
      runId: run.id,
      decisionId: decision.id,
      actionId: params.actionId,
    });
    return { run };
  }
  if (decision.payload?.kind === 'output-review' && isHeldForResultDecision(existing))
    throw new Error(
      'This run waits for a result decision. Send it back, accept or close it there; the output review is its evidence.',
    );
  if (decision.payload?.kind === 'output-review') {
    const overrideSnapshot = runClaimOverrideSnapshotIdentity(decision);
    if (
      (decision.payload.claimOverrideReceiptIds?.length ||
        decision.payload.visualJudgmentReceiptIds?.length) &&
      params.selectionData?.claimOverrideSnapshot !== runClaimOverrideSnapshotIdentity(decision)
    )
      throw new Error(
        'The claim override review changed. Refresh and confirm the current output snapshot.',
      );
    if (!['mark-reviewed', 'close-run'].includes(params.actionId))
      throw new Error('Invalid output review action');
    const { acknowledgeRunOutput } = await import('../../run-completion/output.js');
    const run =
      params.actionId === 'close-run'
        ? await (
            await import('../../run-completion/output-close.js')
          ).closeRunOutput(params.runId, params.decisionId, undefined, overrideSnapshot)
        : await acknowledgeRunOutput(params.runId, params.decisionId, overrideSnapshot);
    emit(Events.RUN_UPDATED, { run });
    emit(Events.RUN_DECISION_RESOLVED, {
      runId: run.id,
      decisionId: decision.id,
      actionId: params.actionId,
    });
    return { run };
  }
  return null;
}

export function assertDecisionActionShape(
  existing: Run,
  decision: RunDecision,
  params: RunResolveDecisionParams,
): boolean {
  if (['request-extra-review', 'request-cross-runner-review'].includes(params.actionId))
    throw new Error(
      'This review action was removed. Convert the pending decision and use request-review with runner, model, effort and mode.',
    );
  if (params.actionId === RETROSPECTIVE_BATCH_EXTRACTED_ACTION) {
    if (decision.type !== 'retrospective') {
      throw new Error(
        `Action '${RETROSPECTIVE_BATCH_EXTRACTED_ACTION}' is only valid for retrospective decisions.`,
      );
    }
    if (!isTerminalRunStatus(existing.status)) {
      throw new Error(
        `Action '${RETROSPECTIVE_BATCH_EXTRACTED_ACTION}' requires a terminal run (current status: ${existing.status}).`,
      );
    }
  }
  if (
    !isAllowedRunDecisionAction(
      { ...decision, actions: runGateDefinitionActions(decision) },
      params.actionId,
    )
  ) {
    throw new Error(`Action not found for decision ${params.decisionId}: ${params.actionId}`);
  }
  const resumeNative = params.actionId === NATIVE_WORKER_RESUME_ACTION;
  if (
    params.actionId === 'pick' &&
    decision.type === 'engine_no_suitable_slot' &&
    (typeof params.selectionData?.slotId !== 'string' || !params.selectionData.slotId.trim())
  )
    throw new Error('Select an eligible slot or wait for automatic selection.');
  if (
    params.actionId === 'pick' &&
    ['engine_no_suitable_slot', 'engine_branch_affinity_nudge'].includes(decision.type) &&
    typeof params.selectionData?.slotId === 'string'
  )
    assertAllowedSlotSelection(existing, params.selectionData.slotId);
  if (
    resumeNative &&
    (existing.transport !== 'native' ||
      existing.status !== 'blocked' ||
      decision.type !== 'monitor_interactive_handoff' ||
      needsGateParkRestore(existing))
  )
    throw new Error('Resume stopped worker requires an owned, unparked native monitor decision');
  return resumeNative;
}

export async function admitSendBackVisualRepair(
  existing: Run,
  decision: RunDecision,
  params: RunResolveDecisionParams,
  dependencies: RunResolveDecisionDependencies,
): Promise<VisualRepairAdmission | undefined> {
  if (params.actionId === 'post' && decision.payload?.kind === 'review')
    assertReviewCurationFresh(decision.payload, params.selectionData);
  if (decision.type !== 'engine_human_gate' || params.actionId !== SEND_BACK_TO_AGENT_ACTION) {
    return undefined;
  }
  if (
    params.selectionData &&
    Object.entries(params.selectionData).some(
      ([key, value]) => !['feedback', 'comment'].includes(key) || typeof value !== 'string',
    )
  )
    throw new GatewayMethodError(
      'VISUAL_REPAIR_REFUSED',
      'Send back derives its Issues from the gate. Only an operator feedback or comment note is accepted.',
    );
  return (dependencies.admitVisualRepair ?? admitVisualRepair)(existing, decision);
}
