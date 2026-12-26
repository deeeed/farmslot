import {
  type QaCarriedForwardVerdict,
  type QaResult,
  renderQaVerdicts,
  type Run,
} from '@farmslot/protocol';

import { record, requireProof } from './require-proof.js';

const FIELDS = ['caseId', 'verdict', 'provedAtSha', 'priorProofDigest', 'priorRunId'];

/**
 * Parse `qa-result.json.carriedForward` against the delta decision this run was staged with.
 * Only a `delta-only` decision for the reported head admits it, and each entry must name the
 * exact prior run, commit and proof that decision was made from.
 */
export function parseCarriedForward(
  value: Record<string, unknown>,
  run: Run,
  result: Pick<QaResult, 'source' | 'packages' | 'smoke'>,
): Pick<QaResult, 'carriedForward'> {
  if (value.carriedForward === undefined) return {};
  const prior = run.priorQa;
  const delta = prior?.delta;
  requireProof(
    prior &&
      delta?.policy === 'delta-only' &&
      delta.headSha === result.source.headSha &&
      !run.engineState?.evalExperiment?.blind?.proof,
    'only an admitted delta-only QA run may carry cases forward',
  );
  requireProof(
    Array.isArray(value.carriedForward) && value.carriedForward.length > 0,
    'carriedForward must be a non-empty array',
  );
  const seen = new Set<string>();
  const carriedForward = value.carriedForward.map((entry: unknown): QaCarriedForwardVerdict => {
    requireProof(
      record(entry) &&
        Object.keys(entry).every((key) => FIELDS.includes(key)) &&
        typeof entry.caseId === 'string' &&
        entry.verdict === 'CARRIED_FORWARD',
      'a carried case needs a caseId and the CARRIED_FORWARD verdict',
    );
    const { caseId } = entry;
    requireProof(!seen.has(caseId), `case ${caseId} is carried forward twice`);
    seen.add(caseId);
    requireProof(
      entry.provedAtSha === prior.headSha &&
        entry.priorRunId === prior.runId &&
        prior.proofDigest &&
        entry.priorProofDigest === prior.proofDigest,
      `carried case ${caseId} does not name the admitted prior run, commit and proof`,
    );
    requireProof(
      delta.carryForwardCases.includes(caseId),
      `carried case ${caseId} has no passing verdict in the prior run`,
    );
    requireProof(
      !Object.hasOwn(result.packages, caseId) && caseId !== result.smoke.caseId,
      `case ${caseId} is both executed and carried forward`,
    );
    return {
      caseId,
      verdict: 'CARRIED_FORWARD',
      provedAtSha: prior.headSha,
      priorProofDigest: prior.proofDigest,
      priorRunId: prior.runId,
    };
  });
  return { carriedForward };
}

/**
 * The suite resolutions this run must prove itself. Each carried case must be exactly one
 * `not_executed`/`carried_forward` resolution, so neither document can claim one alone.
 */
export function freshResolutions(
  resolutions: readonly unknown[],
  carriedForward: QaResult['carriedForward'] = [],
): unknown[] {
  const pending = new Set(carriedForward.map(({ caseId }) => caseId));
  const fresh = resolutions.filter((entry) => {
    if (!record(entry) || entry.reason_class !== 'carried_forward') return true;
    requireProof(
      entry.kind === 'not_executed' && typeof entry.id === 'string' && pending.delete(entry.id),
      `suite case ${String(entry.id)} is carried forward without a bound prior proof`,
    );
    return false;
  });
  requireProof(
    pending.size === 0,
    `carried cases are absent from the suite result: ${[...pending].join(', ')}`,
  );
  return fresh;
}

export interface QaEvidenceReceipt {
  packages: Array<{ path: string; digest: string }>;
  headSha: string;
  carriedForward?: QaResult['carriedForward'];
  /** Set only with carried cases, which it names apart from the cases proved at this head. */
  verdicts?: string;
}

export function qaEvidenceReceipt(
  packages: QaEvidenceReceipt['packages'],
  { source: { headSha }, carriedForward }: QaResult,
): QaEvidenceReceipt {
  if (!carriedForward) return { packages, headSha };
  const verdicts = renderQaVerdicts(packages.length, headSha, carriedForward);
  return { packages, headSha, carriedForward, verdicts };
}
