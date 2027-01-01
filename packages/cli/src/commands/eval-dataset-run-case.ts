// eval dataset add-case --run — an eval case from a finished run (ADR-039 Amendment 14)
import {
  type EvalDatasetCaseFields,
  type EvalTaskProfile,
  isFullCommit,
  type Run,
} from '@farmslot/protocol';

/** Lowercase, so the dataset store matches the same commit however a run spelled it. */
const fullCommit = (value: string | null | undefined) =>
  isFullCommit(value ?? undefined) ? value?.toLowerCase() : undefined;

const refuse = (runId: string, reason: string) =>
  Object.assign(new Error(`Run ${runId} cannot become an eval case: ${reason}`), {
    code: 'EVAL_DATASET_USAGE',
    userAction: 'Use --pr <owner/repo#N> once the work is merged, or --file <json>.',
  });

function caseProfile(run: Run): EvalTaskProfile {
  if (run.flowType === 'dev' || run.flowType === 'fix-bug') return run.flowType;
  throw refuse(run.id, `its flow is ${run.flowType}, and only dev and fix-bug runs are supported.`);
}

/** Title, description and acceptance criteria: what the worker was asked, not what it did. */
function problemStatement(run: Run): string {
  const ticket = run.ticketData;
  const criteria = ticket?.acceptanceCriteria ?? [];
  return [
    ticket?.title ?? run.summary ?? run.ticketOrPr,
    ticket?.description ?? '',
    criteria.length
      ? `Acceptance criteria:\n${criteria.map((criterion) => `- ${criterion}`).join('\n')}`
      : '',
  ]
    .map((part) => part.trim())
    .filter(Boolean)
    .join('\n\n');
}

export function caseFromRun(run: Run): EvalDatasetCaseFields {
  const taskProfile = caseProfile(run);
  const origin = run.importProvenance?.origin;
  const repository = origin?.repo ?? run.prPublications?.at(-1)?.pr.repo;
  const baseSha = fullCommit(origin ? origin.baseSha : run.startRef?.resolvedSha);
  const head = fullCommit(origin ? origin.headSha : run.finalHead);
  if (!repository) throw refuse(run.id, 'it records no repository.');
  if (!baseSha) throw refuse(run.id, 'it records no full base commit.');
  return {
    source: {
      kind: 'git-ref',
      ref: head ?? baseSha,
      repository,
      baseSha,
      ...(head ? { headSha: head } : {}),
    },
    taskProfile,
    problemStatement: problemStatement(run),
  };
}
