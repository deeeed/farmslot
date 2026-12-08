import { createHash } from 'node:crypto';

import {
  assertMonitoredPRIdentity,
  type MonitoredPRIdentity,
  parseGitHubRef,
  type PRSourceAccount,
  type ReviewPublicationReceipt,
  type Run,
} from '@farmslot/protocol';

import { github } from '../integrations/github-client.js';
import { GitHubHttpError } from '../integrations/github-errors.js';
import { resolvePRSourceAccount } from '../pr-monitoring/github-account.js';
import { samePrincipalOwner } from '../security/work-originator.js';

import { locatePublicationComments } from './diff-comments.js';
import { approvedReviewDecision, selectedReviewResult } from './selection.js';
import { markReviewedFilesViewed } from './viewed-files.js';

export type { ReviewPublicationReceipt } from '@farmslot/protocol';

export interface PublishWorkspaceReviewInput {
  run: Run;
  ownerId: string;
  ownerGeneration?: number;
  account: PRSourceAccount;
  pr: MonitoredPRIdentity;
  /** Re-check the current principal, project/account mapping and publication opt-in. */
  authorize: () => Promise<void>;
  /** Read and durably update the receipt before any provider mutation. */
  readReceipt: () => Promise<ReviewPublicationReceipt | undefined>;
  saveReceipt: (receipt: ReviewPublicationReceipt) => Promise<void>;
  /** Explicit RPC retries may adopt a verified manual post; background sweeps never do. */
  reconcileExisting?: boolean;
}

export class ReviewPublicationInProgressError extends Error {
  constructor() {
    super('Review publication is already in progress');
    this.name = 'ReviewPublicationInProgressError';
  }
}

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const flights = new Map<string, Promise<ReviewPublicationReceipt>>();

/** One in-process flight per run; a durable attempted receipt prevents blind reposts after restart. */
export function publishWorkspaceReview(
  input: PublishWorkspaceReviewInput,
): Promise<ReviewPublicationReceipt> {
  if (flights.has(input.run.id)) throw new ReviewPublicationInProgressError();
  const flight = publishOnce(input).finally(() => flights.delete(input.run.id));
  flights.set(input.run.id, flight);
  return flight;
}

function assertReviewPublicationOwnerMatchesRun(
  run: Run,
  ownerId: string,
  ownerGeneration?: number,
): void {
  const owners = [
    run.createdByPrincipalId,
    run.nativeOwnerPrincipalId,
    run.prWork?.review?.ownerId,
  ].filter(Boolean);
  if (!owners.length) throw new Error('Review publication owner does not match the run');
  if (owners.every((owner) => owner === ownerId)) return;
  const gate = run.reviewPublication?.gate;
  const candidate = { ownerId, ownerGeneration };
  if (gate && samePrincipalOwner(gate.publication, candidate)) {
    const decision = approvedReviewDecision(run);
    if (
      decision?.id === gate.decisionId &&
      decision.resolvedByPrincipalId &&
      samePrincipalOwner(
        {
          ownerId: decision.resolvedByPrincipalId,
          ownerGeneration: decision.resolvedByPrincipalGeneration,
        },
        candidate,
      )
    ) {
      return;
    }
  }
  throw new Error('Review publication owner does not match the run');
}

async function publishOnce(input: PublishWorkspaceReviewInput): Promise<ReviewPublicationReceipt> {
  const { run, pr, account, ownerId } = input;
  assertMonitoredPRIdentity(pr);
  if (pr.host !== 'github.com' || account.host.toLowerCase() !== pr.host)
    throw new Error('Review publication requires a matching supported GitHub account');
  if (
    run.flowType !== 'review-pr' ||
    (!input.reconcileExisting && run.status !== 'done') ||
    !run.reviewWorkspaceSubject
  )
    throw new Error('Only a completed workspace static review can be published');
  assertReviewPublicationOwnerMatchesRun(run, ownerId, input.ownerGeneration);
  const ref = parseGitHubRef(run.ticketOrPr);
  if (!ref || ref.repo.toLowerCase() !== pr.repo.toLowerCase() || ref.number !== pr.number)
    throw new Error('Publication PR differs from the original review request');
  const subject = run.reviewWorkspaceSubject;
  const result = selectedReviewResult(run);
  if (
    !result?.reviewMd?.trim() ||
    ('stale' in result && result.stale === true) ||
    result.reviewSnapshot?.headSha !== subject.headSha ||
    subject.repository.toLowerCase() !== pr.repo.toLowerCase() ||
    (run.prWork &&
      (run.prWork.headSha !== subject.headSha ||
        run.prWork.pr.number !== pr.number ||
        run.prWork.pr.repo.toLowerCase() !== pr.repo.toLowerCase()))
  )
    throw new Error('Review result does not match its frozen PR source');
  if (!/^[a-f0-9]{40}$/.test(subject.headSha))
    throw new Error('Review head is not an exact commit');
  const recommendation = result.recommendation;
  if (
    recommendation !== 'APPROVE' &&
    recommendation !== 'REQUEST_CHANGES' &&
    recommendation !== 'COMMENT'
  )
    throw new Error('Review recommendation is unsupported');
  const comments = result.lineComments.map((comment) => {
    if (
      !comment.path ||
      !Number.isSafeInteger(comment.line) ||
      comment.line < 1 ||
      !comment.body.trim()
    )
      throw new Error('Review has an invalid inline finding');
    const labels: Record<string, string> = {
      blocker: 'Blocker',
      major: 'Major',
      minor: 'Minor',
      must_fix: 'Must fix',
      suggestion: 'Suggestion',
      nit: 'Nit',
    };
    const label = labels[comment.severity];
    return {
      path: comment.path,
      line: comment.line,
      side: 'RIGHT',
      body: label ? `**${label}.** ${comment.body}` : comment.body,
    };
  });
  const contentSha256 = createHash('sha256')
    .update(JSON.stringify([subject.headSha, recommendation, result.reviewMd, comments]))
    .digest('hex');
  const marker = `<!-- farmslot-review:${createHash('sha256')
    .update(
      JSON.stringify([run.id, ownerId, pr.host.toLowerCase(), pr.repo.toLowerCase(), pr.number]),
    )
    .digest('hex')} -->`;
  const report = result.reviewMd.trim();
  let publishedBody = `${report}\n\n${marker}`;
  await input.authorize();
  const binding = await resolvePRSourceAccount(account, ownerId);
  type LivePR = {
    number?: number;
    state?: string;
    user?: { login?: string } | null;
    base?: { repo?: { full_name?: string } } | null;
    head?: { sha?: string } | null;
  };
  const endpoint = `repos/${pr.repo}/pulls/${pr.number}`;
  const get = async <T = LivePR>(suffix: string, paginate = false) =>
    github.rest<T>('GET', suffix.startsWith('repos/') ? suffix : `${endpoint}${suffix}`, {
      host: pr.host,
      account: binding,
      force: true,
      paginate,
    });
  const prior = await input.readReceipt();
  if (
    prior &&
    (prior.runId !== run.id ||
      prior.ownerId !== ownerId ||
      (prior.ownerGeneration ?? 0) !== (input.ownerGeneration ?? 0) ||
      prior.headSha !== subject.headSha ||
      prior.contentSha256 !== contentSha256 ||
      prior.marker !== marker ||
      prior.account.host.toLowerCase() !== account.host.toLowerCase() ||
      prior.account.login.toLowerCase() !== account.login.toLowerCase())
  )
    throw new Error('Publication receipt does not match the selected review/account');
  if (prior?.state === 'published') return prior;
  const pages = await get('/reviews?per_page=100', true);
  if (!Array.isArray(pages)) throw new Error('GitHub review history is incomplete');
  const exactManualReview = (review: Record<string, unknown>) =>
    typeof review.body === 'string' &&
    review.body.trim() === report &&
    review.commit_id === subject.headSha &&
    record(review.user) &&
    typeof review.user.login === 'string' &&
    review.user.login.toLowerCase() === account.login.toLowerCase();
  const matches = pages
    .flat()
    .filter(
      (review: unknown): review is Record<string, unknown> =>
        record(review) &&
        typeof review.body === 'string' &&
        (review.body.includes(marker) || exactManualReview(review)),
    );
  if (matches.length > 1)
    throw new Error('Multiple provider reviews contain this publication marker');
  const retain = async (
    review: Record<string, unknown>,
    receipt: ReviewPublicationReceipt,
    updateViewedFiles = true,
  ) => {
    if (
      typeof review.id !== 'number' ||
      !Number.isSafeInteger(review.id) ||
      review.id <= 0 ||
      review.commit_id !== subject.headSha ||
      !record(review.user) ||
      typeof review.user.login !== 'string' ||
      review.user.login.toLowerCase() !== account.login.toLowerCase() ||
      typeof review.body !== 'string' ||
      createHash('sha256').update(review.body).digest('hex') !==
        (receipt.bodySha256 ?? createHash('sha256').update(publishedBody).digest('hex')) ||
      typeof review.submitted_at !== 'string' ||
      !Number.isFinite(Date.parse(review.submitted_at)) ||
      review.state !==
        { APPROVE: 'APPROVED', REQUEST_CHANGES: 'CHANGES_REQUESTED', COMMENT: 'COMMENTED' }[
          receipt.event
        ]
    )
      throw new Error('Provider receipt does not confirm the pinned review');
    const published: ReviewPublicationReceipt = {
      ...receipt,
      state: 'published',
      reviewId: review.id,
      url: typeof review.html_url === 'string' ? review.html_url : undefined,
      publishedAt: review.submitted_at,
    };
    await input.saveReceipt(published);
    if (!updateViewedFiles) return published;
    const viewedFiles = await markReviewedFilesViewed(
      { pr, headSha: subject.headSha, account, binding },
      async (viewedFiles) => input.saveReceipt({ ...published, viewedFiles }),
    );
    return { ...published, viewedFiles };
  };
  if (matches.length) {
    if (!prior && input.reconcileExisting) {
      const review = matches[0];
      const manual = exactManualReview(review);
      const body = typeof review.body === 'string' ? review.body : '';
      const plain = `${report}\n\n${marker}`;
      const notice =
        body.startsWith(`${report}\n\n`) && body.endsWith(`\n\n${marker}`)
          ? body.slice(report.length + 2, -(marker.length + 2))
          : '';
      const noticeMatch =
        /^Reviewed head: `([a-f0-9]{40})`\. The PR advanced to `[a-f0-9]{40}` after this review; these findings concern the reviewed head\.$/u.exec(
          notice,
        );
      if (!manual && body !== plain && noticeMatch?.[1] !== subject.headSha)
        throw new Error('Provider review body differs from the gated report');
      if (typeof review.id !== 'number' || !Number.isSafeInteger(review.id) || review.id <= 0)
        throw new Error('Provider review identity is invalid');
      const pages = await get<unknown>(`/reviews/${review.id}/comments?per_page=100`, true);
      if (!Array.isArray(pages)) throw new Error('Provider inline findings are incomplete');
      const actual: string[] = [];
      for (const comment of pages) {
        if (
          !record(comment) ||
          typeof comment.id !== 'number' ||
          !Number.isSafeInteger(comment.id) ||
          comment.id <= 0
        )
          throw new Error('Provider inline findings have an invalid identity');
        // The review-comments collection omits line fields; individual comments retain them.
        const detail = await get<unknown>(`repos/${pr.repo}/pulls/comments/${comment.id}`);
        if (
          !record(detail) ||
          detail.pull_request_review_id !== review.id ||
          detail.original_commit_id !== subject.headSha ||
          !record(detail.user) ||
          typeof detail.user.login !== 'string' ||
          detail.user.login.toLowerCase() !== account.login.toLowerCase()
        )
          throw new Error('Provider inline findings do not match the reviewed source/account');
        actual.push(JSON.stringify([detail.path, detail.original_line, detail.side, detail.body]));
      }
      const expected = (manual ? result.lineComments : comments).map((comment) =>
        JSON.stringify([comment.path, comment.line, 'RIGHT', comment.body]),
      );
      if (JSON.stringify(actual.sort()) !== JSON.stringify(expected.sort()))
        throw new Error('Provider inline findings differ from the gated review');
      const live = await get('');
      const event =
        live.user?.login?.toLowerCase() === account.login.toLowerCase()
          ? 'COMMENT'
          : recommendation;
      await input.authorize();
      return retain(
        review,
        {
          version: 1,
          state: 'posting',
          runId: run.id,
          ownerId,
          ...(input.ownerGeneration !== undefined
            ? { ownerGeneration: input.ownerGeneration }
            : {}),
          account: structuredClone(account),
          pr: structuredClone(pr),
          headSha: subject.headSha,
          contentSha256,
          marker,
          event,
          attemptedAt:
            typeof review.submitted_at === 'string'
              ? review.submitted_at
              : new Date().toISOString(),
          bodySha256: createHash('sha256').update(body).digest('hex'),
        },
        !manual,
      );
    }
    if (!prior)
      throw new Error(
        'Provider review exists without a local attempted receipt; inspect publication history',
      );
    return retain(matches[0], prior);
  }
  if (run.status !== 'done') throw new Error('Review must complete before publication');
  if (prior && prior.state !== 'prepared')
    throw new Error(
      'Publication outcome is uncertain; no duplicate was sent. Retry reconciliation after checking GitHub.',
    );
  const live = await get('');
  if (
    live.number !== pr.number ||
    live.base?.repo?.full_name?.toLowerCase() !== pr.repo.toLowerCase() ||
    live.head?.sha !== subject.headSha ||
    live.state !== 'open'
  )
    throw new Error('PR is closed, unavailable or changed since the static review');
  const event =
    live.user?.login?.toLowerCase() === account.login.toLowerCase() ? 'COMMENT' : recommendation;
  const located = locatePublicationComments(
    comments,
    // Kept page by page: the locator refuses a file list with a page that is not an array.
    comments.length
      ? await github.rest<unknown>('GET', `${endpoint}/files?per_page=100`, {
          host: pr.host,
          account: binding,
          force: true,
          paginate: true,
          slurp: true,
        })
      : [],
    { host: pr.host, repo: pr.repo, headSha: subject.headSha },
  );
  publishedBody = `${report}${located.bodySuffix}\n\n${marker}`;
  const receipt: ReviewPublicationReceipt = {
    version: 1,
    state: 'posting',
    runId: run.id,
    ownerId,
    ...(input.ownerGeneration !== undefined ? { ownerGeneration: input.ownerGeneration } : {}),
    account: structuredClone(account),
    pr: structuredClone(pr),
    headSha: subject.headSha,
    contentSha256,
    marker,
    event,
    attemptedAt: new Date().toISOString(),
    bodySha256: createHash('sha256').update(publishedBody).digest('hex'),
  };
  await input.authorize();
  await input.saveReceipt(receipt);
  try {
    await input.authorize();
  } catch (error) {
    // No provider mutation has been attempted; preserve a retryable reservation.
    await input.saveReceipt({ ...receipt, state: 'prepared' });
    throw error;
  }
  let posted: unknown;
  try {
    posted = await github.rest<unknown>('POST', `${endpoint}/reviews`, {
      host: pr.host,
      account: binding,
      force: true,
      body: { commit_id: subject.headSha, event, body: publishedBody, comments: located.inline },
    });
  } catch (error) {
    // These explicit provider rejections confirm no review was created. Transport failures,
    // timeouts and server errors keep the uncertain receipt to prevent duplicate reviews.
    if (
      error instanceof GitHubHttpError &&
      [400, 401, 403, 404, 409, 422, 429].includes(error.status)
    ) {
      await input.saveReceipt({ ...receipt, state: 'prepared' });
    }
    throw error;
  }
  if (!record(posted)) throw new Error('Provider returned an invalid review');
  return retain(posted, receipt);
}
