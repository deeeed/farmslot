// ADR-088: `run.review` gives the lead a second model's read of a run that stays open.
import { randomUUID } from 'node:crypto';
import path from 'node:path';

import {
  isTerminalRunStatus,
  leadDrivenState,
  type Run,
  type RunLeadReview,
  type RunLeadReviewResult,
  type RunReviewParams,
} from '@farmslot/protocol';
import {
  executionModelFromSelection,
  runnerDefersOmittedEffort,
  workerModelFromSelection,
} from '@farmslot/review-dispatch';

import { GatewayMethodError } from '../../core/method-error.js';
import { tellLead, updateLeadState } from '../../native-control/lead-driven-worker.js';
import { resolveReviewRunnerModel } from '../../review/orchestrator/policy.js';
import { DEFAULT_REVIEW_TIMEOUT_MIN } from '../../review/orchestrator/types.js';
import type { ReviewAgentResult } from '../../review/review-agent.js';
import { getReviewConfig, resolveWorkerTaskDir } from '../../review/templates.js';
import { normalizeRunner } from '../../runners/registry.js';
import { getRun, persistRunNow } from '../../runs/store.js';
import { assertOwnNativeRun } from '../../security/native-worker-owner.js';

import { readLeadCheckout } from './lead-checkout.js';

const LISTED_FINDINGS = 20;
/** Reviews this gateway process is running, by review ID. */
const active = new Set<string>();

function reviewable(runId: string): Run {
  const run = getRun(runId);
  if (!run) throw new GatewayMethodError('NOT_FOUND', `Run not found: ${runId}`);
  assertOwnNativeRun(run);
  const state = leadDrivenState(run);
  if (!state)
    throw new GatewayMethodError(
      'INVALID_STATE',
      `Run ${runId.slice(0, 8)} is not lead-driven; use \`farmslot run resolve-interactive\``,
    );
  if (isTerminalRunStatus(run.status) || state.close)
    throw new GatewayMethodError('INVALID_STATE', `Run ${runId.slice(0, 8)} is closed`);
  if (state.reviews?.some((review) => active.has(review.id)))
    throw new GatewayMethodError('INVALID_STATE', 'A review of this run is still running');
  if (state.waitingOn === 'worker')
    throw new GatewayMethodError('INVALID_STATE', 'The worker is mid-turn; review once it stops');
  return run;
}

/** No choice and no pack reviewer: a second opinion comes from the other model family. */
function otherFamily(run: Run): string {
  const worker = `${run.metrics.runner ?? ''} ${run.metrics.model ?? ''}`;
  return /claude|opus|sonnet|haiku|fable/i.test(worker) ? 'codex' : 'claude';
}

async function selectReviewer(run: Run, requested: RunReviewParams['reviewer']) {
  const config = await getReviewConfig(run.project);
  const chosen = requested?.runner ? normalizeRunner(requested.runner) : undefined;
  const { reviewRunner: runner, model } = resolveReviewRunnerModel(config, {
    reviewRunner: chosen ?? (config.runner ? undefined : otherFamily(run)),
    ...(requested?.model ? { model: requested.model } : {}),
  });
  const packReviewer = config.runner && normalizeRunner(config.runner) === runner;
  const selection = {
    runner,
    model,
    effort: requested?.effort ?? (packReviewer ? (config.effort ?? null) : null),
    mode: 'cold' as const,
  };
  const effort = runnerDefersOmittedEffort(runner)
    ? workerModelFromSelection(selection).effort
    : executionModelFromSelection(selection).effort;
  return {
    runner,
    model,
    ...(effort ? { effort } : {}),
    timeoutMs: (config.review_timeout_min ?? DEFAULT_REVIEW_TIMEOUT_MIN) * 60_000,
  };
}

/** Starts the reviewer and returns; the findings reach the lead's queue and the run. */
export async function runReview(params: RunReviewParams): Promise<RunLeadReviewResult> {
  const run = reviewable(params.runId);
  const checkout = await readLeadCheckout(run);
  if (checkout.files.length)
    throw new GatewayMethodError(
      'INVALID_STATE',
      `A review needs a commit to point at. Uncommitted files:\n${checkout.files.join('\n')}`,
      { userAction: 'Ask the worker to commit, then review again.', details: checkout.files },
    );
  const baseSha = run.worktreeHeadAtDispatch;
  if (!baseSha)
    throw new GatewayMethodError('INVALID_STATE', 'The run has no recorded dispatch commit');
  if (baseSha === checkout.headSha)
    throw new GatewayMethodError('INVALID_STATE', 'The worker has not committed anything yet');
  const [{ timeoutMs, ...reviewer }, taskDir] = await Promise.all([
    selectReviewer(run, params.reviewer),
    resolveWorkerTaskDir(checkout.vars, run.project, run.taskFile),
  ]);
  if (!taskDir) throw new GatewayMethodError('INVALID_STATE', 'The run has no task directory');

  // Checked again after the reads above: only one of two concurrent calls may start.
  reviewable(run.id);
  const review: RunLeadReview = {
    id: `lead-review-${randomUUID().slice(0, 8)}`,
    status: 'running',
    ...reviewer,
    baseSha,
    headSha: checkout.headSha,
    startedAt: new Date().toISOString(),
  };
  active.add(review.id);
  const started = updateLeadState(run.id, (state) => ({
    ...state,
    reviews: [...(state.reviews ?? []), review],
  }));
  if (!started) {
    active.delete(review.id);
    throw new GatewayMethodError('INVALID_STATE', 'The run changed before its review started');
  }
  const { runNativeReviewAgent } = await import('../../review/native-review-agent.js');
  void runNativeReviewAgent({
    vars: checkout.vars,
    runner: reviewer.runner,
    model: reviewer.model,
    effort: reviewer.effort ?? null,
    taskDir,
    runId: run.id,
    reviewTimeoutMs: timeoutMs,
    loopNumber: 1,
    validationDepth: 'static-code',
    artifactScope: review.id,
    mode: 'cold',
    reviewId: review.id,
    baseRef: baseSha,
    commits: { baseSha, headSha: checkout.headSha },
  })
    .then(
      async (result) => {
        const outcome = reviewOutcome(result);
        await saveReviewFiles(run.id, review.id, outcome.artifactPaths);
        return finishReview(run, review, outcome);
      },
      (error: unknown) =>
        finishReview(run, review, {
          status: 'failed',
          error: error instanceof Error ? error.message : String(error),
        }),
    )
    .catch((error: unknown) =>
      console.error(`[lead-review] ${review.id} could not be recorded: ${String(error)}`),
    )
    .finally(() => active.delete(review.id));
  return { run: started, review };
}

/** Keeps the reviewer's files with the run before its page links to them. */
async function saveReviewFiles(
  runId: string,
  reviewId: string,
  artifactPaths: string[] | undefined,
): Promise<void> {
  if (!artifactPaths?.length) return;
  const { captureRunOutput } = await import('../../run-completion/output.js');
  updateLeadState(runId, (state) => ({
    ...state,
    reviews: state.reviews?.map((entry) =>
      entry.id === reviewId ? { ...entry, artifactPaths } : entry,
    ),
  }));
  try {
    await captureRunOutput(runId);
  } catch (error) {
    // The findings themselves still reach the lead, and the close copies the files again.
    console.error(`[lead-review] ${reviewId} files not copied yet: ${String(error)}`);
  }
}

function reviewOutcome(result: ReviewAgentResult): Partial<RunLeadReview> {
  if (result.incomplete) return { status: 'failed', error: 'The reviewer wrote no findings' };
  const listed = result.issues.slice(0, LISTED_FINDINGS).map((issue) => {
    const where = issue.line ? `${issue.file}:${issue.line}` : issue.file;
    return `- ${issue.severity ? `${issue.severity} ` : ''}${where}: ${issue.description.trim()}`;
  });
  const more = result.issues.length - listed.length;
  const document = result.artifactPaths?.find((file) => /review[^/]*\.md$/i.test(file));
  return {
    status: 'completed',
    verdict: result.verdict === 'pass' ? 'approve' : 'issues',
    issueCount: result.issues.length,
    ...(listed.length
      ? { summary: [...listed, ...(more > 0 ? [`- and ${more} more`] : [])].join('\n') }
      : {}),
    ...(document ? { artifactPath: document } : {}),
    ...(result.artifactPaths?.length ? { artifactPaths: result.artifactPaths } : {}),
  };
}

async function finishReview(
  run: Run,
  review: RunLeadReview,
  outcome: Partial<RunLeadReview>,
): Promise<void> {
  const finished = { ...review, ...outcome, finishedAt: new Date().toISOString() };
  const updated = updateLeadState(run.id, (state) => ({
    ...state,
    reviews: state.reviews?.map((entry) => (entry.id === review.id ? finished : entry)),
  }));
  if (!updated) return;
  await persistRunNow(updated, 'lead review finished');
  // A close stopped the reviewer; the lead already knows.
  if (isTerminalRunStatus(updated.status) || leadDrivenState(updated)?.close) return;
  const by = `${finished.runner}${finished.model ? ` ${finished.model}` : ''}`;
  const range = `${path.basename(finished.baseSha).slice(0, 8)}..${finished.headSha.slice(0, 8)}`;
  tellLead(
    run.id,
    review.id,
    'review',
    finished.status === 'failed'
      ? `Review by ${by} of ${range} failed: ${finished.error}`
      : finished.verdict === 'approve'
        ? `Review by ${by} of ${range}: approved, no blocking findings.${finished.summary ? `\n${finished.summary}` : ''}`
        : `Review by ${by} of ${range}: ${finished.issueCount} finding(s). The worker has not seen them.\n${finished.summary}`,
  );
}

/** A gateway restart ends the reads of a running review; without this it would run forever. */
export async function settleInterruptedReviews(run: Run): Promise<void> {
  for (const review of leadDrivenState(run)?.reviews ?? []) {
    if (review.status !== 'running' || active.has(review.id)) continue;
    const reviewer = run.agentContexts?.find((context) => context.artifactScope === review.id);
    if (reviewer) {
      const { stopSettledReviewer } = await import('../../review/native-review-agent.js');
      await stopSettledReviewer(run.id, reviewer.id);
    }
    await finishReview(run, review, {
      status: 'failed',
      error: 'The gateway restarted during the review. Run it again.',
    });
  }
}
