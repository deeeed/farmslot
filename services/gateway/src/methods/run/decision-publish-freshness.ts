// Ready-gate publication freshness and base-mergeability checks.
import {
  Events,
  type ReadyGatePayload,
  type ReadyGatePrPackage,
  type Run,
  type RunResolveDecisionParams,
} from '@farmslot/protocol';

import { loadSlotVars, SlotConfigError } from '../../core/config.js';
import { GatewayMethodError } from '../../core/method-error.js';
import { readSlotGitHead } from '../../host-services/run-slot-ops.js';
import { assertReadyGatePackageInputsCurrent } from '../../run-completion/orchestrator.js';
import {
  assertLiveHeadMatchesPackage,
  packageChangedError,
  readReadyGatePreparedPackage,
  readyGateCurrentDescription,
  verifyReadyGatePackageHash,
  verifyReadyGateSelectedEvidenceFiles,
} from '../../run-completion/ready-gate-package.js';
import {
  APPROVE_PUBLISH_EVIDENCE_REFRESH_ACTION,
  APPROVE_PUBLISH_SNAPSHOT_UNAVAILABLE_ACTION,
  APPROVE_PUBLISH_UNRESOLVED_ACTION,
  assertEvidenceRefreshOverrideAvailable,
  assertPublicationReviewPolicySatisfied,
  assertUnavailableSnapshotOverrideAvailable,
  isPublishApprovalAction,
  validatePackageApprovalSelection,
} from '../../run-engine/gate-policy.js';
import { publicationReviewPolicyForRun } from '../../run-engine/publication-policy.js';
import { getRun, persistRunNow, updateRun } from '../../runs/store.js';

import type { RunEmit } from './create-types.js';
import type { RunResolveDecisionDependencies } from './decision-types.js';

/**
 * Refuses a stale publish approval. Returns the description approval will
 * publish when it differs from the reviewed package's, for the gate to show.
 */
export async function assertReadyPublishResolveIsFresh(
  run: Run,
  decision: Run['decisions'][number],
  params: RunResolveDecisionParams,
  readLiveInputs = true,
): Promise<ReadyGatePayload['currentDescription']> {
  if (!isPublishApprovalAction(params.actionId)) return undefined;
  const payload = decision.payload as ReadyGatePayload | undefined;
  const prPackage: ReadyGatePrPackage | undefined =
    payload?.kind === 'ready' ? payload.prPackage : undefined;
  if (!prPackage) return undefined;

  const currentPackage = await readReadyGatePreparedPackage(run);
  if (!currentPackage) {
    throw packageChangedError(run.id, 'prepared package snapshot missing');
  }
  if (currentPackage.packageHash !== prPackage.packageHash) {
    throw packageChangedError(
      run.id,
      `visible package ${prPackage.packageHash} but current package is ${currentPackage.packageHash}`,
    );
  }
  const decisionWithSelection = { ...decision, selectionData: params.selectionData };
  verifyReadyGatePackageHash(currentPackage);
  validatePackageApprovalSelection(currentPackage, decisionWithSelection);
  if (params.actionId === APPROVE_PUBLISH_EVIDENCE_REFRESH_ACTION) {
    // The override restamps stale reviews later in executeReadyGate, so the
    // policy is not yet satisfied here. Gate the resolve on the override's
    // precondition instead: staleness must be evidence-only (HEAD unchanged).
    assertEvidenceRefreshOverrideAvailable(
      run.engineState?.publishGate?.reviews ?? [],
      currentPackage,
    );
  } else if (params.actionId === APPROVE_PUBLISH_SNAPSHOT_UNAVAILABLE_ACTION) {
    const reviewPolicy = currentPackage.reviewPolicy ?? publicationReviewPolicyForRun(run);
    assertUnavailableSnapshotOverrideAvailable(
      run.engineState?.publishGate?.reviews ?? [],
      currentPackage,
      reviewPolicy,
    );
  } else if (params.actionId !== APPROVE_PUBLISH_UNRESOLVED_ACTION) {
    assertPublicationReviewPolicySatisfied(run, currentPackage);
  }
  await verifyReadyGateSelectedEvidenceFiles(
    run,
    currentPackage,
    currentPackage.selectedEvidenceKeys ?? [],
  );
  if (!readLiveInputs) return undefined;
  const currentDescription = readyGateCurrentDescription(
    currentPackage,
    await assertReadyGatePackageInputsCurrent(run, currentPackage),
  );
  if (!currentPackage.headSha || !run.slotId) return currentDescription;

  let vars: Awaited<ReturnType<typeof loadSlotVars>>;
  try {
    vars = await loadSlotVars(run.slotId);
  } catch (error) {
    if (
      params.actionId === APPROVE_PUBLISH_SNAPSHOT_UNAVAILABLE_ACTION &&
      currentPackage.reviewSnapshot?.source === 'unavailable' &&
      error instanceof SlotConfigError &&
      error.code === 'SLOT_NOT_FOUND'
    ) {
      return currentDescription;
    }
    throw error;
  }
  const liveHead = await readSlotGitHead(vars, 15_000);
  assertLiveHeadMatchesPackage(run.id, currentPackage.headSha, liveHead);
  return currentDescription;
}

/**
 * Refuse approval of a package whose branch conflicts with its publication base. The conflict is
 * written to the decision first, so the gate stops offering approval.
 */
export async function assertPublicationBaseMergeable(
  run: Run,
  decisionId: string,
  payload: ReadyGatePayload,
  emit: RunEmit,
  probe?: RunResolveDecisionDependencies['probePublicationBase'],
): Promise<void> {
  const { approvalBaseMergeConflict, applyBranchFreshnessToReadyGatePayload } =
    await import('../../run-engine/branch-freshness.js');
  const conflict = await approvalBaseMergeConflict(run, payload, probe);
  if (!conflict) return;
  const gate = getRun(run.id)?.decisions.find((entry) => entry.id === decisionId);
  if (gate && !gate.resolvedAt && gate.payload === payload) {
    updateRun(run.id, {
      decisions: getRun(run.id)!.decisions.map((entry) =>
        entry === gate
          ? {
              ...entry,
              payload: applyBranchFreshnessToReadyGatePayload(payload, conflict.observed),
            }
          : entry,
      ),
    });
    const { refreshRunGateReadiness } = await import('../../run-engine/gate-prerequisites.js');
    const refreshed = await refreshRunGateReadiness(getRun(run.id)!);
    await persistRunNow(refreshed, 'publication base conflict found at approval');
    emit(Events.RUN_UPDATED, { run: refreshed });
  }
  throw new GatewayMethodError('RUN_GATE_NOT_READY', conflict.refusal);
}
