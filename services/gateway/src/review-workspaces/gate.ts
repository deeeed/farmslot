import { isDeepStrictEqual } from 'node:util';

import {
  isTerminalRunStatus,
  type ProjectConfig,
  type ReviewGatePayload,
  reviewPublicationPolicyForRun,
  type Run,
  type RunDecision,
} from '@farmslot/protocol';

import { loadProjectConfig } from '../fleet/state.js';
import {
  assertDirectPublicationAuthorized,
  captureDirectReviewPublication,
  MISSING_OWNED_PR_TEAM_MESSAGE,
} from '../review-publication/direct.js';
import { selectedReviewResult } from '../review-publication/selection.js';
import { findLatestResolvedDecision } from '../run-engine/decision-replay.js';
import { createEngineDecision } from '../run-engine/engine-decisions.js';
import { supersedeStaleHumanGateDecisions } from '../run-engine/gate-policy.js';
import { readReviewWorkspaceWorker } from '../runners/native/review-workspace.js';
import { getRun, persistRunNow, updateRun } from '../runs/store.js';
import { readCredentialStoreSnapshot } from '../security/credential-store.js';
import { isGenerationZeroPrincipal } from '../security/native-node.js';
import { configuredLocalNativeOwner } from '../security/native-owner.js';
import {
  type PrincipalOwner,
  runWithPrincipalOwner,
  samePrincipalOwner,
} from '../security/work-originator.js';

import { wakeQueuedReviews } from './queue-wake.js';
import { readReviewWorkspaceCompletion } from './task.js';

function policyOwnerForRun(run: Run): PrincipalOwner | undefined {
  return (
    run.reviewPublication?.gate?.publication ?? run.prWork?.review ?? run.reviewPublication?.direct
  );
}

function decisionApproverOwner(decision: RunDecision): PrincipalOwner | undefined {
  if (!decision.resolvedByPrincipalId) return undefined;
  return {
    ownerId: decision.resolvedByPrincipalId,
    ...(decision.resolvedByPrincipalGeneration
      ? { ownerGeneration: decision.resolvedByPrincipalGeneration }
      : {}),
  };
}

function isServiceNativeOwnerFallbackEligible(
  nativeOwnerId: string | undefined,
  approver: PrincipalOwner,
): nativeOwnerId is string {
  if (!nativeOwnerId || nativeOwnerId === approver.ownerId) return false;
  const configured = configuredLocalNativeOwner();
  if (!configured || nativeOwnerId !== configured) return false;
  const principals = readCredentialStoreSnapshot().principals;
  return (
    isGenerationZeroPrincipal(principals, nativeOwnerId) &&
    principals.some(
      (principal) => principal.id === nativeOwnerId && principal.subject.type === 'service',
    )
  );
}

function captureDirectPublicationForOwner(
  run: Run,
  projectConfig: ProjectConfig | null,
  action: 'post' | 'dismiss',
  owner: PrincipalOwner,
  policy: ReturnType<typeof reviewPublicationPolicyForRun>,
  policyOwner: PrincipalOwner | undefined,
) {
  const reuseTeamId =
    action === 'post' && policy?.teamId && policyOwner && samePrincipalOwner(policyOwner, owner)
      ? policy.teamId
      : undefined;
  return runWithPrincipalOwner(owner, () =>
    captureDirectReviewPublication(
      {
        flowType: 'review-pr',
        project: run.project,
        ticketOrPr: run.ticketOrPr,
        publishReview: action === 'post',
        ...(reuseTeamId ? { reviewTeamId: reuseTeamId } : {}),
      },
      projectConfig,
      owner.ownerId,
    ),
  );
}

function captureGateReviewPublication(
  run: Run,
  decision: RunDecision,
  action: 'post' | 'dismiss',
  projectConfig: ProjectConfig | null,
) {
  const policy = reviewPublicationPolicyForRun(run);
  const policyOwner = policyOwnerForRun(run);
  const approver = decisionApproverOwner(decision);
  const nativeOwner = run.nativeOwnerPrincipalId
    ? { ownerId: run.nativeOwnerPrincipalId }
    : undefined;
  if (!approver) {
    if (!nativeOwner) throw new Error('Review publication needs an authorized account');
    return captureDirectPublicationForOwner(
      run,
      projectConfig,
      action,
      nativeOwner,
      policy,
      policyOwner,
    );
  }
  if (action === 'dismiss') {
    return captureDirectPublicationForOwner(
      run,
      projectConfig,
      action,
      approver,
      policy,
      policyOwner,
    );
  }
  try {
    return captureDirectPublicationForOwner(
      run,
      projectConfig,
      action,
      approver,
      policy,
      policyOwner,
    );
  } catch (approverError) {
    // Only fall back to a distinct generation-0 configured service native owner (e.g. a shared
    // automation principal) when the approving principal is still authorized and simply owns no
    // PR team for this repository. Never cross-use another human principal's PR team (FSR-12).
    if (
      !(approverError instanceof Error) ||
      approverError.message !== MISSING_OWNED_PR_TEAM_MESSAGE ||
      !isServiceNativeOwnerFallbackEligible(run.nativeOwnerPrincipalId, approver)
    ) {
      throw approverError;
    }
    runWithPrincipalOwner(approver, () => assertDirectPublicationAuthorized(approver.ownerId));
    try {
      return captureDirectPublicationForOwner(
        run,
        projectConfig,
        action,
        nativeOwner!,
        policy,
        policyOwner,
      );
    } catch {
      throw approverError;
    }
  }
}

export function waitingAtReviewGate(run: Run): boolean {
  return run.decisions.some(
    (decision) => decision.type === 'engine_review_posting' && !decision.resolvedAt,
  );
}

/** Reuse the review decision UI; the reviewer remains alive until an explicit finish. */
export async function holdWorkspaceReview(runId: string) {
  let run = getRun(runId)!;
  if (run.prWork?.review?.options.autoFinish === true || run.reviewAutoFinish === true)
    return { skipped: true, reason: 'explicit-auto-finish' };
  // An explicit --no-publish-review has nothing to publish, so the review finishes and frees its slot.
  if (run.reviewPublication?.direct?.requested === false)
    return { skipped: true, reason: 'publication-not-requested' };
  if (supersedeStaleHumanGateDecisions(run.decisions))
    await persistRunNow(updateRun(runId, { decisions: run.decisions }), 'review gate reentry');
  let retryError: string | undefined;
  const generation = run.engineState?.generation ?? 0;
  for (;;) {
    if (!run.reviewResult || !run.reviewWorkspaceSubject)
      throw new Error('Review result is unavailable');
    const result = run.reviewResult;
    const subject = run.reviewWorkspaceSubject;
    const payload: ReviewGatePayload = {
      kind: 'review',
      repo: subject.repository,
      prNumber: run.prNumber ?? null,

      ...result,
    };
    // A replay can recover an uncommitted gate snapshot without requesting a retry.
    let explicitDecisionId: string | undefined;
    const action = await createEngineDecision(
      runId,
      'review_posting',
      retryError ??
        (run.reviewWorkspace?.cleanedAt
          ? 'Saved review is ready for your publication decision. The original worktree has already been cleaned.'
          : 'Review is ready. Use the original reviewer terminal or conversation for follow-up questions before finishing.'),
      [
        { id: 'post', label: 'Publish review and finish', style: 'primary' },
        { id: 'dismiss', label: 'Finish without publishing', style: 'secondary' },
      ],
      payload,
      {
        generation,
        onWaiting: (decisionId) => {
          explicitDecisionId = decisionId;
          // An idle reviewer at its posting decision no longer holds capacity (retention-policy).
          wakeQueuedReviews(getRun(runId));
        },
        canReplay: (decision) =>
          !retryError &&
          isDeepStrictEqual((decision.payload as ReviewGatePayload)?.reviewMd, result.reviewMd) &&
          isDeepStrictEqual(
            (decision.payload as ReviewGatePayload)?.lineComments,
            result.lineComments,
          ) &&
          isDeepStrictEqual(
            (decision.payload as ReviewGatePayload)?.reviewSnapshot,
            result.reviewSnapshot,
          ),
      },
    );
    run = getRun(runId)!;
    // Freeze the accepted report and finding identities before follow-up reads.
    const acceptedRun = structuredClone(run);
    try {
      const decision = findLatestResolvedDecision(acceptedRun.decisions, 'review_posting');
      if (!decision || !['post', 'dismiss'].includes(action))
        throw new Error('Review gate has no publication decision');
      if (action === 'post' && !run.reviewWorkspace?.cleanedAt) {
        if (run.transport === 'native') {
          const snapshot = await readReviewWorkspaceWorker(runId, { allowGate: true });
          if (snapshot.commands.some((command) => !command.outcome))
            throw new Error('Wait for the reviewer to finish its follow-up before publishing');
        }
        const completion = await readReviewWorkspaceCompletion(runId);
        if (
          !completion?.result ||
          (completion.signal.outcome !== 'success' && completion.signal.status !== 'blocked')
        )
          throw new Error('Reviewer must finish its updated result before publication');
        const presented = decision.payload as ReviewGatePayload;
        if (
          !isDeepStrictEqual(completion.result.reviewMd, presented.reviewMd) ||
          !isDeepStrictEqual(completion.result.lineComments, presented.lineComments) ||
          !isDeepStrictEqual(completion.result.recommendation, presented.recommendation) ||
          !isDeepStrictEqual(completion.result.reviewSnapshot, presented.reviewSnapshot)
        ) {
          await persistRunNow(
            updateRun(runId, { reviewResult: completion.result }),
            'refresh review gate',
          );
          run = getRun(runId)!;
          retryError =
            'The reviewer changed the report. Inspect the updated review before publishing or dismissing it.';
          continue;
        }
      }
      if (action === 'post') selectedReviewResult(acceptedRun);
      const selected = captureGateReviewPublication(
        run,
        decision,
        action as 'post' | 'dismiss',
        await loadProjectConfig(run.project),
      );
      if (!selected || (action === 'post' && !selected.policy.enabled))
        throw new Error('Review publication needs an authorized account');
      await persistRunNow(
        updateRun(runId, {
          error: undefined,
          reviewPublication: {
            ...run.reviewPublication,
            ...(action === 'post' && decision.id === explicitDecisionId
              ? { error: undefined }
              : {}),
            gate: { decisionId: decision.id, publication: selected },
            checkedAt: new Date().toISOString(),
          },
        }),
        'review publication decision',
      );
      return { action, reviewerRetainedUntilFinish: true };
    } catch (error) {
      run = getRun(runId)!;
      if (
        !run ||
        (run.engineState?.generation ?? 0) !== generation ||
        isTerminalRunStatus(run.status)
      )
        throw error;
      // Keep the reviewer and publish workspace available for a corrected choice.
      retryError = error instanceof Error ? error.message : String(error);
      await persistRunNow(updateRun(runId, { error: retryError }), 'review gate needs attention');
    }
  }
}
