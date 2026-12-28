// Which runs, publications and recorded receipts a published-PR adoption accepts.
import {
  type HumanPublicationAdoptionReceipt,
  parseGitHubPullUrl,
  type PublicationAdopter,
  type Run,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../../core/method-error.js';

export function adoptionIdentity(run: Run): string {
  return JSON.stringify({
    generation: run.engineState?.generation ?? 0,
    archivedAt: run.archivedAt ?? null,
    project: run.project,
    branch: run.branch,
    status: run.status,
    sourcePlan: run.sourcePlan,
    sourceProvenance: run.sourceProvenance,
    gate: run.engineState?.publishGate,
    prNumber: run.prNumber,
    publications: run.prPublications,
    decisions: run.decisions,
  });
}

export function assertPublicationRun(run: Run): void {
  if (
    run.readOnly ||
    !['dev', 'fix-bug'].includes(run.flowType) ||
    run.completionPolicy === 'artifact-only'
  )
    throw new Error(
      'Only writable dev or fix-bug publication runs accept human-published PR adoption',
    );
  if (!run.branch) throw new Error('Publication adoption requires the retained run branch');
  if (run.engineState?.publishGate?.publicationStatus === 'pending_publish')
    throw new Error('Reconcile the in-flight publication before adoption');
}

export function assertMatchingPublication(run: Run, repository: string, number: number): void {
  const numbers = [run.prNumber, run.engineState?.publishGate?.prNumber, run.prWork?.pr.number];
  if (numbers.some((entry) => entry != null && entry > 0 && entry !== number))
    throw new Error('The run already links a different PR');
  for (const publication of run.prPublications ?? []) {
    if (
      publication.pr.repo.toLowerCase() !== repository.toLowerCase() ||
      publication.pr.number !== number
    )
      throw new Error('The run already records a different publication');
  }
  for (const link of run.links ?? []) {
    if (link.label.toLowerCase() !== 'pr') continue;
    const ref = parseGitHubPullUrl(link.url);
    if (!ref || ref.repo.toLowerCase() !== repository.toLowerCase() || ref.number !== number)
      throw new Error('The run already links a different publication repository or PR');
  }
}

/**
 * A recorded adoption answers a repeated request only for the same PR and head. A service adopts
 * by content match alone, so it never continues a run on a person's attestation.
 */
export function assertSameAdoption(
  recorded: HumanPublicationAdoptionReceipt,
  ref: { repo: string; number: number },
  headSha: string | undefined,
  adopter: PublicationAdopter,
): void {
  if (
    recorded.repository.toLowerCase() !== ref.repo.toLowerCase() ||
    recorded.prNumber !== ref.number ||
    (headSha !== undefined && recorded.headSha !== headSha)
  )
    throw new Error('Conflicting human publication adoption');
  // `match` compares the observed head; an attested older head was never shown to match.
  const matched =
    recorded.match?.type === 'content-match' &&
    recorded.match.compared.headSha === recorded.headSha;
  if (adopter.subjectKind === 'service' && !matched)
    throw new GatewayMethodError(
      'AUTH_FORBIDDEN',
      'This publication was adopted on a person attestation; only a person may continue it.',
    );
}
