import {
  githubPullUrl,
  isTerminalRunStatus,
  parseGitHubPullUrl,
  pendingResultDecision,
  type Run,
  type RunAdoptPublishedPrAttestedParams,
  type RunAdoptPublishedPrResult,
} from '@farmslot/protocol';

export interface AdoptionDraft {
  prUrl: string;
  headSha: string;
  reason: string;
}

const pendingReadyGate = (run: Run) =>
  run.decisions.find((decision) => !decision.resolvedAt && decision.payload?.kind === 'ready');

/**
 * Whether the run waits on a publication a person could settle by adopting a PR. The gateway
 * checks the same run facts again (`assertPublicationRun`); this only keeps the action off runs
 * it always refuses.
 */
export function canOfferAdoption(run: Run): boolean {
  const gate = run.engineState?.publishGate;
  if (
    run.readOnly ||
    !['dev', 'fix-bug'].includes(run.flowType) ||
    run.completionPolicy === 'artifact-only' ||
    !run.branch ||
    gate?.humanPublicationAdoption ||
    (gate?.publicationStatus && gate.publicationStatus !== 'not_published')
  )
    return false;
  return Boolean(
    pendingReadyGate(run) || pendingResultDecision(run) || (gate && run.status === 'blocked'),
  );
}

/** The publish gate shows the action itself; run detail shows it for every other hold. */
export function adoptionShownInGate(run: Run): boolean {
  return Boolean(pendingReadyGate(run));
}

/** An attested adoption accepts a held review result, which finishes the run. */
export function adoptionAcceptsResult(run: Run): boolean {
  return pendingResultDecision(run)?.payload.stoppedAt === 'review';
}

/** Whether `result` still describes the run: its receipt is kept, or the run has not moved on. */
export function adoptionDescribesRun(result: RunAdoptPublishedPrResult, run: Run): boolean {
  return (
    run.engineState?.publishGate?.humanPublicationAdoption?.id === result.receipt.id ||
    result.receipt.generation === (run.engineState?.generation ?? 0)
  );
}

/** The head the pipeline reviewed, shown beside the field and never filled in by itself. */
export function reviewedHeadSha(run: Run): string | undefined {
  const payload = pendingReadyGate(run)?.payload;
  const head = payload?.kind === 'ready' ? payload.prPackage?.headSha : undefined;
  return head && FULL_SHA.test(head) ? head : undefined;
}

/** The PR the run already links, to confirm; empty when it links none. */
export function linkedPrUrl(run: Run): string {
  const payload = pendingReadyGate(run)?.payload;
  if (payload?.kind === 'ready' && payload.repo && payload.prNumber)
    return githubPullUrl({ repo: payload.repo, number: payload.prNumber });
  const link = run.links?.find((entry) => entry.label.toLowerCase() === 'pr');
  return link && parseGitHubPullUrl(link.url) ? link.url : '';
}

const FULL_SHA = /^[a-f0-9]{40}$/i;

export type AdoptionRequest =
  | { params: RunAdoptPublishedPrAttestedParams; missing?: undefined }
  | { params?: undefined; missing: string };

/** The attested request, or the first thing still missing from it. */
export function adoptionRequest(runId: string, draft: AdoptionDraft): AdoptionRequest {
  const prRef = draft.prUrl.trim();
  const headSha = draft.headSha.trim();
  const reason = draft.reason.trim();
  if (!parseGitHubPullUrl(prRef)) return { missing: 'Enter the GitHub pull request URL.' };
  if (!FULL_SHA.test(headSha)) return { missing: 'Enter the full 40-character commit SHA.' };
  if (!reason) return { missing: 'Say why this commit is approved.' };
  return { params: { runId, prRef, headSha, reason, attestReviewedPublication: true } };
}

/** What the adoption did, in one line; refusals are listed beside it. */
export function adoptionOutcomeText(result: RunAdoptPublishedPrResult, run: Run): string {
  const { prNumber, headSha } = result.receipt;
  const next = {
    archived: 'The archived run now records it.',
    waiting: 'The run is waiting for its next step.',
    resumed:
      isTerminalRunStatus(run.status) || isTerminalRunStatus(result.run.status)
        ? 'The run is closed.'
        : 'The run continues.',
    refused: 'The run did not continue:',
  }[result.continuation];
  return `Adopted PR #${prNumber} at ${headSha.slice(0, 10)}. ${next}`;
}
