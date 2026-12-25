import { isDeepStrictEqual } from 'node:util';

import {
  isTerminalRunStatus,
  nativeWorkerBindingIsHeld,
  type NativeWorkerSessionBinding,
  type Run,
} from '@farmslot/protocol';

import { assertReviewWorkspaceAdmissionOpen } from '../../review-workspaces/storage-use.js';

import {
  fallbackProfileSwitchAuthorization,
  unsentNativeReservationReleaseAuthorization,
  workerAdoptionAuthorization,
} from './types.js';

function assertReviewWorkspaceUpdateAllowed(run: Run, partial: Partial<Run>): void {
  if (
    run.reviewWorkspace?.retirement &&
    !run.reviewWorkspace.cleanedAt &&
    (['project', 'ticketOrPr', 'prNumber', 'prWork'] as const).some(
      (key) => key in partial && !isDeepStrictEqual(partial[key], run[key]),
    )
  )
    throw new Error('Review identity cannot change while its workspace retirement is pending');
  if (
    run.reviewWorkspace?.retirement &&
    !run.reviewWorkspace.cleanedAt &&
    'reviewWorkspace' in partial &&
    (!partial.reviewWorkspace ||
      partial.reviewWorkspace.workspaceId !== run.reviewWorkspace.workspaceId ||
      !isDeepStrictEqual(partial.reviewWorkspace.retirement, run.reviewWorkspace.retirement))
  )
    throw new Error('Review workspace retirement identity cannot change before durable closeout');
  if (
    run.flowType === 'review-pr' &&
    isTerminalRunStatus(run.status) &&
    ((partial.status !== undefined && !isTerminalRunStatus(partial.status)) ||
      (partial.engineState !== undefined &&
        partial.engineState.generation !== run.engineState?.generation))
  )
    assertReviewWorkspaceAdmissionOpen(run);
}

function assertImmutableRunReceiptsUnchanged(run: Run, partial: Partial<Run>): void {
  if (
    'decisionHistoryCount' in partial &&
    partial.decisionHistoryCount !== run.decisionHistoryCount
  )
    throw new Error('Decision history count is managed by the run store and cannot be replaced');
  if (
    'engineState' in partial &&
    !isDeepStrictEqual(
      partial.engineState?.publishGate?.humanPublicationAdoption,
      run.engineState?.publishGate?.humanPublicationAdoption,
    )
  )
    throw new Error('Human publication adoption receipts require the verified publication writer');
  const adopted = run.engineState?.publishGate?.humanPublicationAdoption;
  if (adopted && partial.prNumber != null && partial.prNumber !== adopted.prNumber)
    throw new Error('The attested publication PR identity is immutable');
  if (
    'visualJudgmentReceipts' in partial &&
    !isDeepStrictEqual(partial.visualJudgmentReceipts, run.visualJudgmentReceipts)
  )
    throw new Error('Visual judgment receipts require the verified gateway writer');
  if (
    'claimOverrideReceipts' in partial &&
    !isDeepStrictEqual(partial.claimOverrideReceipts, run.claimOverrideReceipts)
  )
    throw new Error('Claim override receipts require the verified gateway writer');
  if (
    'beforeAttemptAttestations' in partial &&
    !isDeepStrictEqual(partial.beforeAttemptAttestations, run.beforeAttemptAttestations)
  )
    throw new Error('Before attempt attestations require the verified gateway writer');
  if (
    'reviewPublication' in partial &&
    !isDeepStrictEqual(partial.reviewPublication?.direct, run.reviewPublication?.direct)
  )
    throw new Error('Direct publication authority is immutable');
}

function assertQaAfterReviewImmutable(run: Run, partial: Partial<Run>): void {
  if (!('qaAfterReview' in partial)) return;
  const before = run.qaAfterReview;
  const after = partial.qaAfterReview;
  if (
    !before ||
    !after ||
    before.version !== after.version ||
    before.capturedAt !== after.capturedAt ||
    !isDeepStrictEqual(before.selection, after.selection) ||
    !isDeepStrictEqual(before.execution, after.execution) ||
    !isDeepStrictEqual(before.review, after.review)
  ) {
    throw new Error('Automatic QA admission snapshot cannot be added, removed or changed');
  }
}

function assertTransportAndOwnershipUnchanged(
  run: Run,
  partial: Partial<Run>,
  authorization?: symbol,
): void {
  if (
    'transport' in partial &&
    (partial.transport ?? 'tmux') !== (run.transport ?? 'tmux') &&
    authorization !== workerAdoptionAuthorization
  )
    throw new Error('Worker transport is fixed for the run; create a new run to switch transport');
  if (
    'nativeProfile' in partial &&
    !isDeepStrictEqual(partial.nativeProfile, run.nativeProfile) &&
    authorization !== fallbackProfileSwitchAuthorization
  )
    throw new Error(
      'Native configuration is fixed for the run; login rotation keeps the same profile',
    );
  if (
    'nativeOwnerPrincipalId' in partial &&
    partial.nativeOwnerPrincipalId !== run.nativeOwnerPrincipalId
  )
    throw new Error('Native run ownership cannot be changed');
  if (
    'createdByPrincipalId' in partial &&
    partial.createdByPrincipalId !== run.createdByPrincipalId
  )
    throw new Error('Run creator cannot be changed');
  if (
    'createdByPrincipalGeneration' in partial &&
    partial.createdByPrincipalGeneration !== run.createdByPrincipalGeneration
  )
    throw new Error('Run creator generation cannot be changed');
}

function isUnadmittedNativeReservation(binding: NativeWorkerSessionBinding): boolean {
  if (binding.acceptedAt || binding.recovery) return false;
  return binding.handoffFrom ? !binding.handoffCompletedAt : !binding.generation;
}

function assertHeldNativeSessionsUnchanged(
  run: Run,
  partial: Partial<Run>,
  authorization?: symbol,
): void {
  if (
    run.agentContexts?.some((context) => nativeWorkerBindingIsHeld(context.nativeSession)) &&
    (('slotId' in partial && partial.slotId !== run.slotId) ||
      ('project' in partial && partial.project !== run.project))
  )
    throw new Error('Close or transfer the native worker before changing its slot or project');
  if (!('agentContexts' in partial)) return;
  const allowUnsentReservationClear = authorization === unsentNativeReservationReleaseAuthorization;
  for (const context of run.agentContexts ?? []) {
    const binding = context.nativeSession;
    if (!binding || !nativeWorkerBindingIsHeld(binding)) continue;
    const nextContext = partial.agentContexts?.find((item) => item.id === context.id);
    const next = nextContext?.nativeSession;
    if (next?.sessionId === binding.sessionId && next.leaseId === binding.leaseId) continue;
    if (
      allowUnsentReservationClear &&
      nextContext !== undefined &&
      next === undefined &&
      isUnadmittedNativeReservation(binding)
    )
      continue;
    throw new Error(
      'Native worker ownership cannot be discarded before confirmed close or transfer',
    );
  }
}

export function assertRunUpdateAllowed(
  run: Run,
  partial: Partial<Run>,
  authorization?: symbol,
): void {
  assertReviewWorkspaceUpdateAllowed(run, partial);
  assertImmutableRunReceiptsUnchanged(run, partial);
  assertQaAfterReviewImmutable(run, partial);
  assertTransportAndOwnershipUnchanged(run, partial, authorization);
  assertHeldNativeSessionsUnchanged(run, partial, authorization);
}

export function shouldInvalidateRecipeRunGroupsForUpdate(run: Run, partial: Partial<Run>): boolean {
  return (
    (Object.prototype.hasOwnProperty.call(partial, 'liveRecipeContext') &&
      !isDeepStrictEqual(partial.liveRecipeContext ?? null, run.liveRecipeContext ?? null)) ||
    (Object.prototype.hasOwnProperty.call(partial, 'taskFile') &&
      partial.taskFile !== run.taskFile) ||
    (Object.prototype.hasOwnProperty.call(partial, 'slotId') && partial.slotId !== run.slotId) ||
    (Object.prototype.hasOwnProperty.call(partial, 'project') && partial.project !== run.project)
  );
}

// Invalidate the per-run live-recipe-context memo only when fields that
// affect what attachLiveRecipeContext reads from disk actually change.
// Hot-path mutations (engineState, ciWatchState, monitorState, status flips,
// bumpRunGeneration, mutateDedup ticks) do NOT touch artifact files, so
// invalidating on those would defeat the memo's whole purpose — the
// 4-9 callers fanning out per panel-open burst would each redo the load
// every time a step ticked through. The fields below are the ones that
// genuinely change the disk-resolution path or the recipe context payload.
//
// ⚠ MAINTAINERS: if loadLiveRecipeContextForRun ever starts reading another
// Run field, ADD IT HERE. The first 4 mirror LiveRecipeReadCtx
// (live-recipe-context.ts) — that's the canonical surface for disk-affecting
// fields. Without this list staying in sync, mutations to the new field
// would silently leave the memo serving stale data for up to 1s.
const LIVE_RECIPE_MEMO_INVALIDATING_FIELDS: ReadonlyArray<keyof Run> = [
  'liveRecipeContext',
  'taskFile',
  'slotId',
  'project',
  'prNumber',
  'branch',
  'flowType',
  'familyId',
];

export function shouldInvalidateLiveRecipeMemoForUpdate(partial: Partial<Run>): boolean {
  return LIVE_RECIPE_MEMO_INVALIDATING_FIELDS.some((field) =>
    Object.prototype.hasOwnProperty.call(partial, field),
  );
}

export function needsPRRunActivationCheck(run: Run, partial: Partial<Run>): boolean {
  if (isTerminalRunStatus(partial.status ?? run.status)) return false;
  const activating =
    isTerminalRunStatus(run.status) &&
    partial.status !== undefined &&
    !isTerminalRunStatus(partial.status);
  const rebindingPR =
    partial.prNumber !== undefined ||
    partial.prWork !== undefined ||
    partial.prPublications !== undefined ||
    partial.ticketOrPr !== undefined ||
    partial.project !== undefined ||
    partial.links !== undefined;
  return activating || rebindingPR;
}
