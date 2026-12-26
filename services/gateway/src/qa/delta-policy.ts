import { isDeepStrictEqual } from 'node:util';

import {
  decideQaDelta,
  type PriorQaReference,
  type QaDeltaDecision,
  type Run,
} from '@farmslot/protocol';

import { loadSlotVars } from '../core/index.js';
import { readQaDelta } from '../host-services/qa-delta-git.js';
import { getRun, updateRun } from '../runs/store.js';

import type { explicitPriorQa } from './lineage.js';

/**
 * Settle an explicit `delta-only` request once, when the head is frozen and the inputs are
 * staged, and record it on the run. A retried staging reuses the recorded decision.
 */
export async function settleQaDelta(
  run: Run,
  prior: PriorQaReference,
  source: Awaited<ReturnType<typeof explicitPriorQa>>,
): Promise<QaDeltaDecision | undefined> {
  if (prior.requestedDeltaPolicy !== 'delta-only') return undefined;
  const headSha = run.qaSource?.headSha;
  const recorded = getRun(run.id)?.priorQa?.delta;
  if (recorded && recorded.headSha === headSha) return recorded;
  const { deltaRelation, deltaFiles } =
    headSha && run.slotId
      ? await readQaDelta(await loadSlotVars(run.slotId), prior.headSha, headSha)
      : { deltaRelation: 'unknown' as const, deltaFiles: [] };
  const delta = decideQaDelta({
    headSha,
    deltaRelation,
    deltaFiles,
    branch: run.branch,
    priorProved: source.reference.priorStatus === 'done' && Boolean(prior.proofDigest),
    sameInputs: isDeepStrictEqual(source.qa, run.qa),
    priorCaseOutcomes: source.data.priorCaseOutcomes,
  });
  updateRun(run.id, { priorQa: { ...prior, delta } });
  return delta;
}
