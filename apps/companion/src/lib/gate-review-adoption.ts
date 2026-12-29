/**
 * Adopting a PR that was already published on GitHub, from an open publication gate. The gateway
 * owns every check (`run.adoptPublishedPr`); this only decides when to offer the form, fills in
 * what the run already knows and words the reply.
 */
import {
  githubPullUrl,
  HUMAN_GATE_DECISION_TYPE,
  parseGitHubPullUrl,
  type Run,
  type RunAdoptPublishedPrAttestedParams,
  type RunAdoptPublishedPrResult,
  type RunDecision,
} from '@farmslot/protocol';

export const ADOPT_PUBLISHED_PR_ACTION = 'adopt-published-pr';

type AdoptionRun = Pick<
  Run,
  | 'branch'
  | 'completionPolicy'
  | 'engineState'
  | 'flowType'
  | 'links'
  | 'prNumber'
  | 'prPublications'
  | 'readOnly'
>;

export interface PublishedPrAdoptionForm {
  prUrl: string;
  headSha: string;
  reason: string;
}

/** The PR the run or its gate already links, if any. */
function linkedPrUrl(run: AdoptionRun, payload: { repo: string | null; prNumber: number | null }) {
  const gate = run.engineState?.publishGate;
  const link = run.links?.find(
    ({ label, url }) => label.toLowerCase() === 'pr' && parseGitHubPullUrl(url),
  );
  if (gate?.humanPublicationAdoption) return gate.humanPublicationAdoption.prUrl;
  if (link) return link.url;
  const recorded = run.prPublications?.at(-1)?.pr;
  if (recorded) return githubPullUrl(recorded);
  const number = run.prNumber || gate?.prNumber || payload.prNumber;
  return number && payload.repo ? githubPullUrl({ repo: payload.repo, number }) : undefined;
}

/**
 * The prefilled form, or null when the gate does not offer adoption: the gateway takes it only for
 * writable dev and fix-bug publication runs. With no PR on record it is offered only while
 * publish approval is withheld, since the usual way out is then closed.
 */
export function publishedPrAdoption(
  run: AdoptionRun | null | undefined,
  decision: Pick<RunDecision, 'payload' | 'resolvedAt' | 'type'>,
  approvalWithheld: boolean,
): PublishedPrAdoptionForm | null {
  const payload = decision.payload;
  if (
    !run ||
    decision.resolvedAt ||
    decision.type !== HUMAN_GATE_DECISION_TYPE ||
    payload?.kind !== 'ready' ||
    run.readOnly ||
    !['dev', 'fix-bug'].includes(run.flowType) ||
    run.completionPolicy === 'artifact-only' ||
    !run.branch ||
    run.engineState?.publishGate?.publicationStatus === 'pending_publish'
  )
    return null;
  const linked = linkedPrUrl(run, payload);
  if (!linked && !approvalWithheld) return null;
  return {
    prUrl: linked ?? (payload.repo ? `https://github.com/${payload.repo}/pull/` : ''),
    headSha:
      run.engineState?.publishGate?.humanPublicationAdoption?.headSha ??
      payload.prPackage?.headSha ??
      payload.headSha ??
      '',
    reason: '',
  };
}

/** What the form still needs before it can be sent; null when it is complete. */
export function adoptionFormProblem(form: PublishedPrAdoptionForm): string | null {
  if (!parseGitHubPullUrl(form.prUrl)) return 'Enter the GitHub pull request URL.';
  if (!/^[a-f0-9]{40}$/i.test(form.headSha.trim())) return 'Enter the full 40-character head SHA.';
  return form.reason.trim() ? null : 'Enter why this head is approved.';
}

export function adoptionParams(
  runId: string,
  form: PublishedPrAdoptionForm,
): RunAdoptPublishedPrAttestedParams {
  return {
    runId,
    prRef: form.prUrl.trim(),
    headSha: form.headSha.trim(),
    reason: form.reason.trim(),
    attestReviewedPublication: true,
  };
}

/**
 * The adoption is recorded in every case. Refusals say what still holds the run, or which
 * follow-up (such as releasing the slot) failed after it continued.
 */
export function adoptionOutcome(
  result: Pick<RunAdoptPublishedPrResult, 'target' | 'continuation' | 'refusals'>,
): { adopted: string; message: string; incomplete: boolean } {
  const { continuation, refusals } = result;
  const progress =
    continuation === 'refused'
      ? 'The run has not continued.'
      : continuation === 'resumed'
        ? 'The run is continuing.'
        : 'The adoption is recorded on the run.';
  return {
    adopted: `Adopted PR #${result.target.prNumber}`,
    incomplete: continuation === 'refused' || refusals.length > 0,
    message: [progress, ...refusals.map(({ message }) => message)].join(' '),
  };
}
