import { AsyncLocalStorage } from 'node:async_hooks';

import {
  isTerminalRunStatus,
  type MonitoredPRIdentity,
  nativeWorkerBindingIsHeld,
  type Run,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';

import { reviewPR } from './retention-policy.js';

export function runNeedsExecutionStorage(run: Run): boolean {
  return (
    hasReviewWorkspaceRetirement(run.id) ||
    (!run.archivedAt && !isTerminalRunStatus(run.status)) ||
    run.decisions.some((decision) => !decision.resolvedAt) ||
    Boolean(
      run.reviewWorkspace && !run.reviewWorkspace.cleanedAt && !run.reviewWorkspace.transferredTo,
    ) ||
    Boolean(run.output?.cleanupPending || run.output?.closeError) ||
    Boolean(
      run.agentContexts?.some(
        (context) => context.nativeSession && nativeWorkerBindingIsHeld(context.nativeSession),
      ),
    )
  );
}

// Allocations run concurrently; reclamation starts only at an idle storage boundary.
let users = 0;
let reclamation: Promise<void> | undefined;
const reclamationOwner = new AsyncLocalStorage<Promise<void>>();

const retirementWaiters = new Set<() => void>();
const retiringPRs = new Map<string, MonitoredPRIdentity | null>();
const prKey = (pr: MonitoredPRIdentity) =>
  `${pr.host.toLowerCase()}/${pr.repo.toLowerCase()}#${pr.number}`;

/** Hydrated by the run store before serving requests, and refreshed on every binding mutation. */
export function noteReviewWorkspaceRetirement(
  run: Pick<Run, 'id' | 'ticketOrPr' | 'prWork' | 'reviewWorkspace'>,
  durable = false,
): void {
  const marker = run.reviewWorkspace?.retirement;
  if (marker && !run.reviewWorkspace?.cleanedAt)
    retiringPRs.set(run.id, marker.pr ?? reviewPR(run));
  else if (durable && retiringPRs.delete(run.id)) {
    for (const resolve of retirementWaiters) resolve();
    retirementWaiters.clear();
  }
}
export function hasReviewWorkspaceRetirement(runId: string): boolean {
  return retiringPRs.has(runId);
}

export function hasReviewWorkspaceRetirements(): boolean {
  return retiringPRs.size > 0;
}

export function reviewWorkspaceRetirementRunIds(): Iterable<string> {
  return retiringPRs.keys();
}

export function reviewWorkspaceRetirementPending(pr: MonitoredPRIdentity): boolean {
  return [...retiringPRs.values()].some((retiring) => !retiring || prKey(retiring) === prKey(pr));
}

/** Wait outside a storage reader: cleanup must be able to settle the prior durable claim. */
export async function waitForReviewWorkspaceRetirements(
  prs: readonly MonitoredPRIdentity[],
): Promise<void> {
  while (prs.some(reviewWorkspaceRetirementPending))
    await new Promise<void>((resolve) => retirementWaiters.add(resolve));
}

/** A durable PR-specific fence survives a gateway restart while node deletion finishes. */
export function assertReviewWorkspaceAdmissionOpen(
  scope?: Pick<Run, 'ticketOrPr' | 'prWork'> | MonitoredPRIdentity,
): void {
  const pr = scope ? ('ticketOrPr' in scope ? reviewPR(scope) : scope) : null;
  if (
    reclamation ||
    [...retiringPRs.values()].some((retiring) => !pr || !retiring || prKey(retiring) === prKey(pr))
  )
    throw new GatewayMethodError(
      'REVIEW_WORKSPACE_CLEANUP_PENDING',
      'Review workspace cleanup is running; retry review admission after cleanup finishes',
    );
}

/** True once `pending` settles, false if `ms` passes first. */
function settlesWithin(pending: Promise<void>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    pending.then(() => true),
    new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), ms))),
  ]).finally(() => clearTimeout(timer));
}

/**
 * `waitMs` bounds the wait for a running reclamation (run retention or review-workspace
 * cleanup). The operation has not started when the wait gives up, so nothing is half done.
 */
export async function useReviewWorkspaceStorage<T>(
  operation: () => Promise<T>,
  waitMs?: number,
): Promise<T> {
  if (reclamation && reclamationOwner.getStore() === reclamation) return operation();
  if (waitMs === undefined) while (reclamation) await reclamation;
  const startedAt = Date.now();
  const deadline = startedAt + (waitMs ?? 0);
  while (reclamation) {
    const remaining = deadline - Date.now();
    if (remaining <= 0 || !(await settlesWithin(reclamation, remaining)))
      throw new GatewayMethodError(
        'STORAGE_RECLAMATION_PENDING',
        `Storage reclamation (run retention or review-workspace cleanup) still held the storage fence after a ${Math.round((Date.now() - startedAt) / 1000)}s wait; nothing was created. Retry once it finishes.`,
      );
  }
  users++;
  try {
    return await operation();
  } finally {
    users--;
  }
}

export async function reclaimReviewWorkspaceStorage(
  operation: () => Promise<string[]>,
): Promise<string[]> {
  while (reclamation) await reclamation;
  // An in-flight admission may have frozen a digest without publishing its run binding yet.
  if (users) return [];
  let release!: () => void;
  reclamation = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    return await reclamationOwner.run(reclamation, operation);
  } finally {
    reclamation = undefined;
    release();
  }
}
