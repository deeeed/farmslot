import {
  isSettledBlockedRun,
  parseGitHubPullUrl,
  parseGitHubRef,
  type PriorQaReference,
  QaDeltaPolicyError,
  qaDispatchMode,
  ReviewQaConfigurationError,
  type Run,
  type RunCreateParams,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { getAllRunsWithArchived, getRunWithArchived } from '../runs/store.js';

import { priorArtifacts } from './prior-artifacts.js';

/** Prior-QA refusals stay typed through per-slot source planning instead of flattening. */
export class PriorQaRefusal extends GatewayMethodError {}

export function assertQaAdmission(params: RunCreateParams) {
  if ('priorQa' in params)
    throw new GatewayMethodError('INVALID_PARAMS', 'Prior QA references are gateway-owned');
  if (params.qaDeltaPolicy === 'delta-only' && params.engineState?.evalExperiment?.blind?.proof)
    throw new GatewayMethodError(
      'QA_DELTA_POLICY_REFUSED',
      'Blind proof evals cannot use delta-only QA: every case must be proved at the trial head.',
    );
  try {
    const mode = qaDispatchMode(params);
    if (mode === 'warm' && params.engineState?.evalExperiment?.blind?.proof)
      throw new GatewayMethodError('INVALID_PARAMS', 'Blind proof evals cannot use prior QA');
    return mode;
  } catch (error) {
    if (error instanceof QaDeltaPolicyError)
      throw new GatewayMethodError(error.code, error.message);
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
  if ('unreadable' in data) {
    const { stage, bundleDigest, cause } = data.unreadable;
    throw new PriorQaRefusal(
      'FAILED_PRECONDITION',
      `Prior QA run ${candidate.id} retained bundle ${bundleDigest} failed at ${stage}: ${cause}`,
    );
  }
  const { headSha, baseSha, proofDigest, draftsDigest } = data;
  // A keepWork release moves the slot to releasedCheckout and clears slotId.
  const priorSlotId = candidate.slotId ?? candidate.releasedCheckout?.slotId;
  const reference: PriorQaReference = {
    version: 1,
    runId: candidate.id,
    headSha,
    baseSha,
    ...(proofDigest ? { proofDigest } : {}),
    stagedDir: 'inputs/prior-qa',
    draftsDigest,
    priorStatus: candidate.status,
    ...(priorSlotId ? { priorSlotId } : {}),
  };
  return { reference, data, qa: candidate.qa };
}

export async function explicitPriorQa(params: RunCreateParams, id: string) {
  const candidate = await getRunWithArchived(id);
  if (!candidate || !matchesPriorQa(candidate, params))
    throw new PriorQaRefusal(
      'INVALID_PARAMS',
      'Prior QA run must be a settled non-blind QA run for the same project, ticket or PR and profile.',
    );
  const result = await resolveCandidate(candidate);
  if (!result)
    throw new PriorQaRefusal(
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
  const reference = await selectPriorQaRun(params);
  return reference && params.qaDeltaPolicy === 'delta-only'
    ? { ...reference, requestedDeltaPolicy: 'delta-only' }
    : reference;
}

async function selectPriorQaRun(params: RunCreateParams): Promise<PriorQaReference | undefined> {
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
      throw new PriorQaRefusal(
        'FAILED_PRECONDITION',
        'Ambiguous prior QA lineage. Select --prior-qa-run explicitly.',
      );
    selected = { run, reference: result.reference };
  }
  if (!selected)
    throw new PriorQaRefusal(
      'FAILED_PRECONDITION',
      'No eligible prior QA run with retained qa-scope.json. Use cold QA.',
    );
  return selected.reference;
}

/** One resolution per request: candidate-slot planning shares it instead of rereading bundles. */
export function priorQaResolver(): typeof resolvePriorQaRun {
  const resolved = new Map<string, ReturnType<typeof resolvePriorQaRun>>();
  return (params) => {
    const { flowType, project, ticketOrPr, qaProfileId, branch, qaMode, priorQaRunId } = params;
    const { qaDeltaPolicy } = params;
    const key = JSON.stringify([
      flowType,
      project,
      ticketOrPr,
      qaProfileId,
      branch,
      qaMode,
      priorQaRunId,
      qaDeltaPolicy,
    ]);
    let result = resolved.get(key);
    if (!result) resolved.set(key, (result = resolvePriorQaRun(params)));
    return result;
  };
}
