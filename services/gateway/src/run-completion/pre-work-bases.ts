import { isRecord, PipelineSteps, type Run } from '@farmslot/protocol';

import { getRun } from '../runs/store.js';

/**
 * Steps whose replay re-reads HEAD, so `worktreeHeadAtDispatch` after one of
 * them may name a commit that already contains the fix.
 */
export const DISPATCH_BASELINE_STEPS: ReadonlySet<string> = new Set([
  PipelineSteps.FIND_SLOT,
  PipelineSteps.GRADE,
  PipelineSteps.WRITE_TASK,
  PipelineSteps.PREPARE,
  PipelineSteps.DISPATCH,
]);

/** The commits `run` recorded before its work started, in base-preference order. */
export function recordedPreWorkBases(run: Run): {
  fullReviewBase?: string;
  preWorkBase?: string;
  startBase?: string;
  dispatchBase?: string;
} {
  const review = run.steps.find((step) => step.name === 'review')?.outputs;
  const snapshot = review?.reviewSnapshot;
  const fullReviewBase =
    review?.mode !== 'warm' &&
    isRecord(snapshot) &&
    snapshot.mergeBaseProven !== false &&
    (snapshot.source === 'local-git' || snapshot.source === 'github-pr') &&
    typeof snapshot.baseSha === 'string' &&
    /^[a-f0-9]{40}$/iu.test(snapshot.baseSha) &&
    typeof snapshot.headSha === 'string' &&
    /^[a-f0-9]{40}$/iu.test(snapshot.headSha)
      ? snapshot.baseSha
      : undefined;
  // The ref the run was created from. A replay re-resolves it against the
  // commit the run already recorded (`run-engine/dispatch-lifecycle-steps.ts`),
  // so it names the same commit for the life of the run: a pre-work identity
  // nothing later moves. Set only by the flows that record one.
  const startBase =
    typeof run.startRef?.resolvedSha === 'string' &&
    /^[a-f0-9]{40}$/iu.test(run.startRef.resolvedSha)
      ? run.startRef.resolvedSha
      : undefined;
  // The head of the FIRST dispatch, written once and never rewritten.
  const preWorkBase =
    typeof run.preWorkBaseSha === 'string' && /^[a-f0-9]{40}$/iu.test(run.preWorkBaseSha)
      ? run.preWorkBaseSha
      : undefined;
  // `worktreeHeadAtDispatch` is NOT immutable: a later prepare overwrites it
  // with whatever HEAD is then (`methods/dispatch/execute.ts`), so after a
  // re-dispatch it can name a POST-fix commit, which must never pass as a
  // pre-work base; that is what the attestation path is for. Runs first
  // dispatched before `preWorkBaseSha` existed have no frozen record, so for
  // those it stands in only while no replay of dispatch, or of a step before
  // it, has had a chance to move it.
  const dispatchMoved = (run.recoveryAttempts ?? []).some((attempt) =>
    DISPATCH_BASELINE_STEPS.has(attempt.stepName),
  );
  const dispatchBase =
    preWorkBase === undefined &&
    !dispatchMoved &&
    typeof run.worktreeHeadAtDispatch === 'string' &&
    /^[a-f0-9]{40}$/iu.test(run.worktreeHeadAtDispatch)
      ? run.worktreeHeadAtDispatch
      : undefined;
  return { fullReviewBase, preWorkBase, startBase, dispatchBase };
}

/**
 * Pre-work bases the run's family parents recorded. A follow-up on a published PR
 * (`pr-complete`, `ci-fix`) dispatches on the PR head, so its own records never name
 * the base the PR started from; its parent's do, and that base is just as unchanged.
 */
export function ancestorPreWorkBases(run: Run): string[] {
  const bases: string[] = [];
  const seen = new Set([run.id]);
  let parent = run.parentRunId ? getRun(run.parentRunId) : undefined;
  for (let hops = 0; parent && !seen.has(parent.id) && hops < 20; hops += 1) {
    seen.add(parent.id);
    bases.push(...Object.values(recordedPreWorkBases(parent)).filter((sha) => sha !== undefined));
    parent = parent.parentRunId ? getRun(parent.parentRunId) : undefined;
  }
  return bases;
}
