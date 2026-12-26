import { isDeepStrictEqual } from 'node:util';

import {
  type QaCarriedForwardVerdict,
  type QaProvedCase,
  type QaResult,
  renderQaVerdicts,
  type Run,
} from '@farmslot/protocol';

import { proofTextDigest } from './prior-artifacts.js';
import { record, requireProof } from './require-proof.js';

const FIELDS = [
  'caseId',
  'verdict',
  'recipeDigest',
  'provedAtSha',
  'priorProofDigest',
  'priorRunId',
];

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
  const proved = new Map(delta.carryForwardCases.map((item) => [item.caseId, item.recipeDigest]));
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
    const recipeDigest = proved.get(caseId);
    requireProof(recipeDigest, `carried case ${caseId} was not proved by the prior run`);
    requireProof(
      entry.recipeDigest === recipeDigest,
      `carried case ${caseId} names another recipe than the one that proved it`,
    );
    requireProof(
      !Object.hasOwn(result.packages, caseId) && caseId !== result.smoke.caseId,
      `case ${caseId} is both executed and carried forward`,
    );
    return {
      caseId,
      verdict: 'CARRIED_FORWARD',
      recipeDigest,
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

export interface QaPackageSelection {
  caseId: string;
  path: string;
  summary: unknown;
  smokeProofTarget?: string;
}

export interface QaEvidenceReceipt {
  /** One validated package per executed case; `digest` identifies its recipe. Older receipts
   * have no `caseId`. */
  packages: Array<{ caseId?: string; path: string; digest: string }>;
  headSha: string;
  /** Exact `qa-proof.json` bytes, present only when that document describes this result. */
  proofDigest?: string;
  carriedForward?: QaResult['carriedForward'];
  /** Set only with carried cases, which it names apart from the cases proved at this head. */
  verdicts?: string;
}

/** The digest a later run may cite, or none when the proof document describes another result. */
function boundProofDigest(text: string | undefined, result: QaResult): string | undefined {
  if (text === undefined) return undefined;
  let proof: unknown;
  try {
    proof = JSON.parse(text);
  } catch (error) {
    // The proof document is optional; a malformed one only makes this run's cases uncarryable.
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  const { source, suitePath, scope, packages, smoke, carriedForward } = result;
  const expected = { source, suitePath, scope, packages, smoke, carriedForward };
  const matches =
    record(proof) &&
    Object.entries(expected).every(([key, value]) => isDeepStrictEqual(proof[key], value));
  return matches ? proofTextDigest(text) : undefined;
}

export function qaEvidenceReceipt(
  packages: QaEvidenceReceipt['packages'],
  result: QaResult,
  proofText: string | undefined,
): QaEvidenceReceipt {
  const { carriedForward } = result;
  const { headSha } = result.source;
  const proofDigest = boundProofDigest(proofText, result);
  const receipt = { packages, headSha, ...(proofDigest ? { proofDigest } : {}) };
  if (!carriedForward) return receipt;
  const verdicts = renderQaVerdicts(packages.length, headSha, carriedForward);
  return { ...receipt, carriedForward, verdicts };
}

/**
 * The cases a completed run proved at `headSha`, from the receipt MONITOR writes only after the
 * evidence gate validated them. Drafts and claimed verdicts are never consulted, and cases that
 * run carried forward itself are absent, so a proof cannot be carried twice.
 */
export function provedQaCases(run: Run, headSha: string, proofDigest: string): QaProvedCase[] {
  if (run.status !== 'done') return [];
  const receipt = run.steps.find((step) => step.name === 'monitor' && step.status === 'done')
    ?.outputs?.qaEvidence;
  if (
    !record(receipt) ||
    receipt.headSha !== headSha ||
    receipt.proofDigest !== proofDigest ||
    !Array.isArray(receipt.packages)
  )
    return [];
  const proved: QaProvedCase[] = [];
  for (const item of receipt.packages) {
    // Receipts from before case ids were recorded cannot name what they proved.
    if (!record(item) || typeof item.caseId !== 'string' || typeof item.digest !== 'string')
      return [];
    proved.push({ caseId: item.caseId, recipeDigest: item.digest });
  }
  return proved.sort((a, b) => (a.caseId < b.caseId ? -1 : 1));
}
