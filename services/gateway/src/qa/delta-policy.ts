import { isDeepStrictEqual } from 'node:util';

import {
  decideQaDelta,
  type PriorQaReference,
  type QaDeltaDecision,
  type Run,
} from '@farmslot/protocol';

import { loadSlotVars } from '../core/index.js';
import { readQaDelta } from '../host-services/qa-delta-git.js';
import { BROWSE_LINK } from '../run-engine/ticket-data.js';
import { getRun, persistRunNow, updateRun } from '../runs/store.js';

import { provedQaCases } from './carried-forward.js';
import type { explicitPriorQa } from './lineage.js';

/** Whether every ticket the PR links was read. A failed fetch leaves an empty or missing entry. */
function criteriaKnown({ ticketData }: Run): boolean {
  if (!ticketData) return false;
  const { source, jiraKey, description, linkedTickets = [] } = ticketData;
  if (source === 'github' && !linkedTickets.length && (jiraKey || BROWSE_LINK.test(description)))
    return false;
  return linkedTickets.every((ticket) => ticket.title || ticket.description);
}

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
  return (
    criteriaKnown(prior) && criteriaKnown(next) && isDeepStrictEqual(source(prior), source(next))
  );
}

/**
 * The instructions that map a case id to its criterion and recipe. An uncommitted source has no
 * exact identity, so it never counts as unchanged. `renderedSha256` holds per-run values.
 */
function sameTemplateSource(prior: Run, next: Run): boolean {
  const source = ({ executionTemplate: template }: Run) => {
    if (!template) return undefined;
    const { id, sourceId, relativePath, sha256, sourceRevision, skillsSourceOverride } = template;
    if (skillsSourceOverride ? skillsSourceOverride.dirty : template.sourceDirty) return undefined;
    return { id, sourceId, relativePath, sha256, sourceRevision, skillsSourceOverride };
  };
  const known = source(prior);
  return known !== undefined && isDeepStrictEqual(known, source(next));
}

/** A receipt's cases count only while the retained proof is the document its gate accepted. */
function provedCases(candidate: Run, prior: PriorQaReference) {
  return prior.proofDigest ? provedQaCases(candidate, prior.headSha, prior.proofDigest) : [];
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
  const recorded = getRun(run.id);
  if (recorded?.priorQa?.delta && recorded.priorQa.delta.headSha === headSha) {
    await persistRunNow(recorded, 'qa delta decision', true);
    return recorded.priorQa.delta;
  }
  const { deltaRelation, deltaFiles } =
    headSha && run.slotId
      ? await readQaDelta(await loadSlotVars(run.slotId), prior.headSha, headSha)
      : { deltaRelation: 'unknown' as const, deltaFiles: [] };
  const delta = decideQaDelta({
    headSha,
    deltaRelation,
    deltaFiles,
    branch: run.branch,
    provedCases: provedCases(source.candidate, prior),
    sameInputs: isDeepStrictEqual(source.candidate.qa, run.qa),
    sameTemplate: sameTemplateSource(source.candidate, run),
    sameCriteria: sameCriteriaSource(source.candidate, run),
  });
  // On disk before inputs/qa.json exists: a restarted gateway must reuse it, not decide again.
  await persistRunNow(
    updateRun(run.id, { priorQa: { ...prior, delta } }),
    'qa delta decision',
    true,
  );
  return delta;
}
