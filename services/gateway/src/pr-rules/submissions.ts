import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import {
  type AcceptedReviewRequest,
  monitoredPRKey,
  type PRQaSourceReview,
  type PRReviewContribution,
  type PRReviewRequest,
  type PRReviewSubmission,
  prReviewWorkflow,
  type PRRulePreviewItem,
  samePRReviewOptions,
} from '@farmslot/protocol';

import { matchesPrincipalOwner, principalOwnerStamp } from '../security/work-originator.js';

import {
  reconcileReviewIntent,
  reviewIntentId,
  sameReviewPurpose,
  setReviewContribution,
  updateReviewDisplay,
} from './intents.js';
import { samePublicationAuthority } from './publication-policy.js';
import type { PRRuleStoreData } from './store.js';

export function createReviewSubmission(
  data: PRRuleStoreData,
  ownerId: string,
  request: PRReviewRequest,
  sourceReview?: PRQaSourceReview,
  accepted?: AcceptedReviewRequest,
): PRReviewSubmission {
  const normalized = structuredClone(request);
  normalized.pr = {
    ...request.pr,
    host: request.pr.host.toLowerCase(),
    repo: request.pr.repo.toLowerCase(),
  };
  const existing = data.submissions?.find(
    (item) =>
      matchesPrincipalOwner(item, ownerId) &&
      item.request.idempotencyKey === request.idempotencyKey,
  );
  if (existing) {
    if (!isDeepStrictEqual(existing.request, normalized))
      throw new Error('Idempotency key was already used for a different review request');
    return existing;
  }
  if (accepted && data.submissions?.some((item) => item.accepted?.requestId === accepted.requestId))
    throw new Error('This review request was already accepted');
  if (request.sourceReviewRunId !== sourceReview?.runId)
    throw new Error('Linked QA requires gateway-verified source review provenance');
  const team = data.teams.find(
    (item) => item.id === request.teamId && matchesPrincipalOwner(item, ownerId),
  );
  if (!team) throw new Error('Team profile not found');
  if (request.pr.host.toLowerCase() !== team.config.account.host.toLowerCase())
    throw new Error('Review PR host must match the team account');
  const now = new Date().toISOString();
  const submission: PRReviewSubmission = {
    id: randomUUID(),
    ownerId,
    ...principalOwnerStamp(ownerId),
    revision: 1,
    request: normalized,
    ...(sourceReview ? { sourceReview: structuredClone(sourceReview) } : {}),
    ...(accepted ? { accepted: structuredClone(accepted) } : {}),
    priorExecutionIds: data.intents
      .filter(
        (intent) =>
          intent.runId &&
          monitoredPRKey(intent.pr) === monitoredPRKey(normalized.pr) &&
          intent.contributions.some((source) => matchesPrincipalOwner(source, ownerId)),
      )
      .map((intent) => intent.id),
    createdAt: now,
    updatedAt: now,
  };
  (data.submissions ??= []).push(submission);
  return submission;
}

/** An acceptance covers one commit under one team revision. */
function supersededReason(
  accepted: AcceptedReviewRequest | undefined,
  item: PRRulePreviewItem,
  teamRevision: number,
): string | undefined {
  if (accepted && accepted.headSha !== item.subject.headSha)
    return 'The pull request changed after this review request was accepted; it needs a new request';
  if (accepted && accepted.teamRevision !== teamRevision)
    return 'The team policy changed after this review request was accepted; it needs a new request';
  return undefined;
}

/** Why this PR may not be reviewed now. A superseded acceptance is over; anything else may pass. */
function submissionProblem(
  submission: PRReviewSubmission,
  item: PRRulePreviewItem,
  teamRevision: number,
): string | undefined {
  const superseded = supersededReason(submission.accepted, item, teamRevision);
  if (superseded) {
    submission.supersededAt = submission.checkedAt;
    return superseded;
  }
  if (item.match.state === 'match') return undefined;
  return item.match.reasons.join('; ') || 'PR does not match the team review policy';
}

/** Who asked, and the note their team owner chose to pass on. */
function requesterOf(
  accepted: AcceptedReviewRequest | undefined,
): Pick<PRReviewContribution, 'requestedBy' | 'requesterNote'> {
  if (!accepted) return {};
  const { requestedBy, note } = accepted;
  return { requestedBy, ...(note ? { requesterNote: note } : {}) };
}

/** Nothing refreshes or runs it again. */
export function submissionEnded(submission: PRReviewSubmission): boolean {
  return Boolean(submission.cancelledAt ?? submission.supersededAt);
}

/** Updates the same intent collection used by rules; submission receipts retain replay identity. */
export async function applyReviewSubmission(
  data: PRRuleStoreData,
  ownerId: string,
  id: string,
  revision: number,
  teamRevision: number,
  result: { item: PRRulePreviewItem } | { error: string },
): Promise<PRReviewSubmission> {
  const submission = data.submissions?.find(
    (entry) => entry.id === id && matchesPrincipalOwner(entry, ownerId),
  );
  if (!submission) throw new Error('Review request not found');
  if (submissionEnded(submission)) return submission;
  const team = data.teams.find(
    (item) => item.id === submission.request.teamId && matchesPrincipalOwner(item, ownerId),
  );
  if (submission.revision !== revision || team?.revision !== teamRevision)
    throw new Error('Review request or team policy changed; refresh before admission');
  const linked = data.intents.find((item) => item.id === submission.intentId);
  if (linked?.runId || ['running', 'completed', 'failed'].includes(linked?.status ?? ''))
    return submission;
  const previous = linked?.contributions.find((source) => source.submissionId === id);
  for (const intent of data.intents) {
    for (const source of intent.contributions)
      if (source.submissionId === id) source.eligible = false;
  }
  submission.revision += 1;
  submission.checkedAt = new Date().toISOString();
  submission.updatedAt = submission.checkedAt;
  if ('error' in result) submission.error = result.error;
  else {
    const { item } = result;
    if (!isDeepStrictEqual(item.sourceReview, submission.sourceReview))
      throw new Error('QA source review provenance changed');
    if (
      item.sourceReview &&
      (prReviewWorkflow(item.review) !== 'qa' || item.subject.headSha !== item.sourceReview.headSha)
    )
      throw new Error('Linked QA must retain the reviewed source head');
    if (monitoredPRKey(item.subject.pr) !== monitoredPRKey(submission.request.pr))
      throw new Error('Review observation returned a different PR');
    delete submission.error;
    const problem = submissionProblem(submission, item, team.revision);
    if (problem) submission.error = problem;
    else {
      const allRounds = data.intents.filter(
        (entry) =>
          monitoredPRKey(entry.pr) === monitoredPRKey(item.subject.pr) &&
          entry.headSha === item.subject.headSha &&
          entry.reviewProfile === item.reviewProfile,
      );
      const rounds = allRounds.filter((entry) => sameReviewPurpose(entry, item));
      // A receipt that predates execution is still concurrent intake when its
      // provider read finishes late. Only identical authorized requirements can
      // join that running assignment; never change its execution configuration.
      const concurrent = rounds.find(
        (entry) =>
          entry.runId &&
          submission.priorExecutionIds &&
          !submission.priorExecutionIds.includes(entry.id) &&
          entry.contributions.some((source) => source.eligible) &&
          entry.contributions
            .filter((source) => source.eligible)
            .every(
              (source) =>
                source.project === item.project &&
                isDeepStrictEqual(source.execution, item.execution) &&
                samePRReviewOptions(source.review, item.review) &&
                (item.review?.publishReview !== true ||
                  samePublicationAuthority(
                    source,
                    { ownerId, ownerGeneration: submission.ownerGeneration, teamId: team.id },
                    data.teams,
                  )),
            ),
      );
      let intent =
        concurrent ??
        rounds.find(
          (entry) => !entry.runId && !['running', 'completed', 'failed'].includes(entry.status),
        );
      if (!intent) {
        const round = Math.max(0, ...allRounds.map((entry) => entry.round ?? 1)) + 1;
        intent = {
          id: reviewIntentId(item, round),
          round,
          pr: item.subject.pr,
          headSha: item.subject.headSha,
          reviewProfile: item.reviewProfile,
          status: 'held',
          contributions: [],
          createdAt: submission.checkedAt,
          updatedAt: submission.checkedAt,
        };
        data.intents.push(intent);
      }
      updateReviewDisplay(intent, item);
      const source: PRReviewContribution = {
        reviewObservation: item.subject.reviewObservation,
        submissionId: id,
        submissionRevision: submission.revision,
        ownerId,
        ...(submission.ownerGeneration !== undefined
          ? { ownerGeneration: submission.ownerGeneration }
          : {}),
        ...requesterOf(submission.accepted),
        teamId: team.id,
        teamRevision: team.revision,
        reasons: item.match.reasons,
        project: item.project,
        execution: item.execution,
        review: item.review,
        policySources: item.policySources,
        reviewPurpose: item.reviewPurpose,
        ...(item.sourceReview ? { sourceReview: item.sourceReview } : {}),
        autoStart: submission.request.autoStart,
        eligible: true,
        configurationErrors: item.configurationErrors,
        ...(previous?.teamRevision === team.revision
          ? { acceptedAt: previous.acceptedAt, deferredAt: previous.deferredAt }
          : {}),
      };
      setReviewContribution(intent, source);
      intent.updatedAt = submission.checkedAt;
      submission.intentId = intent.id;
    }
  }
  for (const intent of data.intents) await reconcileReviewIntent(intent, data.teams);
  return submission;
}
