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

import { provedQaCases } from './carried-forward.js';
import type { explicitPriorQa } from './lineage.js';

/** The requirement text QA criteria are derived from. Unknown text never counts as unchanged. */
function sameCriteriaSource(prior: Run, next: Run): boolean {
  const source = ({ ticketData }: Run) =>
    ticketData && {
      title: ticketData.title,
      description: ticketData.description,
      acceptanceCriteria: ticketData.acceptanceCriteria,
      linked: (ticketData.linkedTickets ?? []).map(({ ref, title, description }) => [
        ref,
        title,
        description,
      ]),
    };
  return Boolean(prior.ticketData) && isDeepStrictEqual(source(prior), source(next));
}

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
    provedCases: prior.proofDigest ? provedQaCases(source.candidate, prior.headSha) : [],
    sameInputs: isDeepStrictEqual(source.candidate.qa, run.qa),
    sameCriteria: sameCriteriaSource(source.candidate, run),
  });
  updateRun(run.id, { priorQa: { ...prior, delta } });
  return delta;
}
