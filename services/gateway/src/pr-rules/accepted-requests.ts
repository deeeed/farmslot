// What an accepted member request (ADR-084) adds to the work a review starts.
import { isDeepStrictEqual } from 'node:util';

import type { PRReviewIntent, PRWorkReference, QueueItem } from '@farmslot/protocol';

/** Who asked for this review, and the notes a team owner chose to pass on. */
export function acceptedRequests(
  intent: PRReviewIntent,
): Pick<PRWorkReference, 'requestedBy' | 'requesterNote'> {
  const served = intent.contributions.filter((item) => item.eligible && item.requestedBy);
  const people = new Map(
    served.flatMap(({ requestedBy }) =>
      requestedBy ? [[`${requestedBy.principalId}:${requestedBy.generation}`, requestedBy]] : [],
    ),
  );
  const notes = served.flatMap(({ requestedBy, requesterNote }) =>
    requesterNote
      ? [`Note from ${requestedBy?.login}, who asked for this review:\n${requesterNote}`]
      : [],
  );
  return {
    ...(people.size ? { requestedBy: [...people.values()] } : {}),
    ...(notes.length ? { requesterNote: notes.join('\n\n') } : {}),
  };
}

/** A withdrawn request must not leave its requester or note on work another source keeps alive. */
export function requestersChanged(intent: PRReviewIntent, queued: QueueItem): string | undefined {
  const { requestedBy, requesterNote } = acceptedRequests(intent);
  return isDeepStrictEqual(queued.prWork?.requestedBy, requestedBy) &&
    queued.prWork?.requesterNote === requesterNote
    ? undefined
    : 'The people who asked for this review changed; queue replacement is pending';
}

/** Whether a waiting queue item still carries exactly this review; if not, it is queued again. */
export function queuedForSameReview(
  queued: QueueItem,
  work: Pick<PRWorkReference, 'review' | 'publication' | 'requestedBy' | 'requesterNote'>,
): boolean {
  const { review, publication, requestedBy, requesterNote } = queued.prWork ?? {};
  return (
    queued.qaProfileId === work.review?.options.qaProfileId &&
    isDeepStrictEqual(queued.qaInputs, work.review?.options.qaInputs) &&
    isDeepStrictEqual(review, work.review) &&
    isDeepStrictEqual(publication, work.publication) &&
    isDeepStrictEqual(requestedBy, work.requestedBy) &&
    requesterNote === work.requesterNote
  );
}
