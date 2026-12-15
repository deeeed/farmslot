import {
  isSettledBlockedRun,
  parseGitHubPullUrl,
  parseGitHubRef,
  type PriorQaReference,
  qaDispatchMode,
  ReviewQaConfigurationError,
  type Run,
  type RunCreateParams,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { getAllRunsWithArchived, getRunWithArchived } from '../runs/store.js';

import { priorArtifacts } from './prior-artifacts.js';

export function assertQaAdmission(params: RunCreateParams) {
  if ('priorQa' in params)
    throw new GatewayMethodError('INVALID_PARAMS', 'Prior QA references are gateway-owned');
  try {
    const mode = qaDispatchMode(params);
    if (mode === 'warm' && params.engineState?.evalExperiment?.blind?.proof)
      throw new GatewayMethodError('INVALID_PARAMS', 'Blind proof evals cannot use prior QA');
    return mode;
  } catch (error) {
    if (error instanceof ReviewQaConfigurationError)
      throw new GatewayMethodError('INVALID_PARAMS', error.message);
    throw error;
  }
}

function identity(ref: string) {
  const pr = parseGitHubRef(ref) ?? parseGitHubPullUrl(ref);
  return pr ? pr.repo.toLowerCase() + '#' + pr.number : ref.trim();
}

export function matchesPriorQa(candidate: Run, params: RunCreateParams) {
  return (
    candidate.flowType === 'qa' &&
    candidate.project === params.project &&
    identity(candidate.ticketOrPr) === identity(params.ticketOrPr) &&
    !!params.qaProfileId &&
    candidate.qa?.profile.id === params.qaProfileId &&
    !candidate.engineState?.evalExperiment?.blind?.proof &&
    (candidate.status === 'done' || candidate.status === 'failed' || isSettledBlockedRun(candidate))
  );
}

async function resolveCandidate(candidate: Run) {
  const data = await priorArtifacts(candidate);
  if (!data) return;
  const { headSha, baseSha, proofDigest } = data;
  const reference: PriorQaReference = {
    version: 1,
    runId: candidate.id,
    headSha,
    baseSha,
    ...(proofDigest ? { proofDigest } : {}),
    stagedDir: 'inputs/prior-qa',
    priorStatus: candidate.status,
    ...(candidate.slotId ? { priorSlotId: candidate.slotId } : {}),
  };
  return { reference, data };
}

export async function explicitPriorQa(params: RunCreateParams, id: string) {
  const candidate = await getRunWithArchived(id);
  if (!candidate || !matchesPriorQa(candidate, params))
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      'Prior QA run must be a settled non-blind QA run for the same project, ticket or PR and profile.',
    );
  const result = await resolveCandidate(candidate);
  if (!result)
    throw new GatewayMethodError(
      'FAILED_PRECONDITION',
      'Prior QA run lacks a retained qa-scope.json with usable source commits.',
    );
  return result;
}

function timestamp(run: Run) {
  return Date.parse(run.completedAt ?? run.updatedAt ?? run.createdAt);
}

/** Recency breaks ties within a branch only. Never compare unrelated branches by age. */
export async function resolvePriorQaRun(
  params: RunCreateParams,
): Promise<PriorQaReference | undefined> {
  if (assertQaAdmission(params) !== 'warm') return;
  if (params.priorQaRunId) return (await explicitPriorQa(params, params.priorQaRunId)).reference;
  const candidates = (await getAllRunsWithArchived())
    .filter(
      (run) => matchesPriorQa(run, params) && (!params.branch || run.branch === params.branch),
    )
    .sort((a, b) => timestamp(b) - timestamp(a));
  let selected: { run: Run; reference: PriorQaReference } | undefined;
  for (const run of candidates) {
    if (selected && selected.run.branch === run.branch && timestamp(selected.run) > timestamp(run))
      continue;
    const result = await resolveCandidate(run);
    if (!result) continue;
    if (selected)
      throw new GatewayMethodError(
        'FAILED_PRECONDITION',
        'Ambiguous prior QA lineage. Select --prior-qa-run explicitly.',
      );
    selected = { run, reference: result.reference };
  }
  if (!selected)
    throw new GatewayMethodError(
      'FAILED_PRECONDITION',
      'No eligible prior QA run with retained qa-scope.json. Use cold QA.',
    );
  return selected.reference;
}
