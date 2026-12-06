import { randomUUID } from 'node:crypto';

import { isTerminalRunStatus } from '@farmslot/protocol';

import { getQueueSnapshot } from '../backlog/dispatch-queue.js';
import { getNode } from '../fleet/machine-registry.js';
import { reviewWorkspacePendingPRs } from '../methods/pr-rules.js';
import { cancelReviewWorkspaceWorker } from '../runners/native/review-workspace.js';
import { getRunnerDefinition } from '../runners/registry.js';
import { reviewTmuxOperation } from '../runners/review-tmux.js';
import {
  getAllRuns,
  getAllRunsWithArchived,
  getRun,
  persistRunNow,
  updateRun,
} from '../runs/store.js';

import {
  reviewPR,
  reviewWorkspaceExpiry,
  workspaceRetentionProtected,
} from './retention-policy.js';
import {
  hasReviewWorkspaceRetirement,
  noteReviewWorkspaceRetirement,
  reclaimReviewWorkspaceStorage,
  reviewWorkspaceRetirementRunIds,
} from './storage-use.js';
import { purgeReviewWorkspace, type ReviewWorkspaceSessionCleanup } from './workspace.js';

const SWEEP_INTERVAL_MS = 5 * 60_000;
/** Per-run exponential backoff schedule for failed review-workspace cleanups: 5m -> 15m -> 60m max. */
export const REVIEW_WORKSPACE_CLEANUP_BACKOFF_MS = [5 * 60_000, 15 * 60_000, 60 * 60_000] as const;

interface CleanupRetryBackoff {
  attempts: number;
  nextAttemptAt: number;
}

let nextSweep = 0;
const cleanupBackoff = new Map<string, CleanupRetryBackoff>();

/** Reset sweep cooldown and per-run backoff state (for isolated unit tests). */
export function resetReviewWorkspaceRetentionState(): void {
  nextSweep = 0;
  cleanupBackoff.clear();
}

function recordCleanupFailure(runId: string, now: number): void {
  const attempts = (cleanupBackoff.get(runId)?.attempts ?? 0) + 1;
  const delay =
    REVIEW_WORKSPACE_CLEANUP_BACKOFF_MS[
      Math.min(attempts - 1, REVIEW_WORKSPACE_CLEANUP_BACKOFF_MS.length - 1)
    ]!;
  cleanupBackoff.set(runId, { attempts, nextAttemptAt: now + delay });
}

function hasDueReviewWorkspaceRetirement(now: number): boolean {
  for (const runId of reviewWorkspaceRetirementRunIds()) {
    const backoff = cleanupBackoff.get(runId);
    if (backoff && now < backoff.nextAttemptAt) continue;
    const run = getRun(runId);
    const nodeId = run?.reviewWorkspace?.executionNodeId;
    if (nodeId && nodeId !== 'local' && !getNode(nodeId)) continue;
    return true;
  }
  return false;
}

/** Existing recovery maintenance invokes this; run history is never deleted. */
export async function cleanupExpiredReviewWorkspaces(now = Date.now()): Promise<string[]> {
  if (now < nextSweep && !hasDueReviewWorkspaceRetirement(now)) return [];
  const intents = reviewWorkspacePendingPRs();
  if (!intents) return [];
  return reclaimReviewWorkspaceStorage(async () => {
    const removed: string[] = [];
    const history = await getAllRunsWithArchived();
    const allRuns = getAllRuns();
    const activeRunIds = new Set(allRuns.map((run) => run.id));
    for (const runId of cleanupBackoff.keys()) {
      if (!activeRunIds.has(runId)) cleanupBackoff.delete(runId);
    }
    for (const snapshot of allRuns) {
      const workspace = snapshot.reviewWorkspace;
      if (workspace?.transferredTo) {
        cleanupBackoff.delete(snapshot.id);
        continue;
      }
      const expiry = reviewWorkspaceExpiry(snapshot);
      if (workspace?.cleanedAt) {
        if (hasReviewWorkspaceRetirement(snapshot.id)) {
          const backoff = cleanupBackoff.get(snapshot.id);
          if (backoff && now < backoff.nextAttemptAt) continue;
          try {
            await persistRunNow(snapshot, 'retry durable review workspace closeout');
            noteReviewWorkspaceRetirement(snapshot, true);
            cleanupBackoff.delete(snapshot.id);
            removed.push(workspace.checkoutPath);
          } catch (error) {
            recordCleanupFailure(snapshot.id, now);
            throw error;
          }
        } else {
          cleanupBackoff.delete(snapshot.id);
        }
        continue;
      }
      if (!workspace?.retainedAt || !expiry || now < Date.parse(expiry)) continue;
      if (workspace.executionNodeId !== 'local' && !getNode(workspace.executionNodeId)) continue;
      const backoff = cleanupBackoff.get(snapshot.id);
      if (backoff && now < backoff.nextAttemptAt) continue;
      const pending = () => {
        const requests = reviewWorkspacePendingPRs();
        if (!requests) throw new Error('Review intake state is not available for cleanup');
        return [
          ...getQueueSnapshot({ forRetention: true }).filter(
            (item) =>
              item.flowType === 'review-pr' && ['queued', 'dispatching'].includes(item.status),
          ),
          ...requests.map((pr) => ({ ticketOrPr: `${pr.repo}#${pr.number}` })),
        ];
      };
      const check = () => {
        const current = getRun(snapshot.id);
        if (
          !current ||
          current.reviewWorkspace?.workspaceId !== workspace.workspaceId ||
          workspaceRetentionProtected(current, getAllRuns(), pending())
        )
          throw new Error(
            'Review workspace retention is protected by an active or pending PR review',
          );
      };
      if (workspaceRetentionProtected(snapshot, getAllRuns(), pending())) continue;
      try {
        check();
        if (!workspace.retirement) {
          if (snapshot.transport === 'native') await cancelReviewWorkspaceWorker(snapshot.id);
          else if (snapshot.agentContexts?.some((context) => context.target))
            await reviewTmuxOperation(snapshot, 'stop');
        }
        check();
        const current = getRun(snapshot.id)!;
        const context = current.agentContexts?.find((c) => c.id === 'review');
        const sessionId = context?.runnerSessionId;
        const shared =
          sessionId &&
          getAllRuns().some(
            (other) =>
              other.id !== current.id &&
              other.agentContexts?.some(
                (c) => c.runner === context?.runner && c.runnerSessionId === sessionId,
              ) &&
              (!isTerminalRunStatus(other.status) ||
                (!other.reviewWorkspace?.cleanedAt &&
                  (!reviewWorkspaceExpiry(other) ||
                    now < Date.parse(reviewWorkspaceExpiry(other)!)))),
          );
        if (
          shared &&
          [context?.runnerSessionPath, context?.nativeSession?.stateDirectory].some((file) =>
            file?.includes('/runs/' + workspace.workspaceId + '/'),
          )
        )
          continue;
        let session: ReviewWorkspaceSessionCleanup | undefined;
        if (!shared && context) {
          const native = context.nativeSession;
          session = {
            runnerSessionId: sessionId ?? undefined,
            ...(getRunnerDefinition(context.runner).workspaceSessionFileCleanup
              ? {
                  format: getRunnerDefinition(context.runner).workspaceSessionFileCleanup,
                  path: context.runnerSessionPath ?? undefined,
                }
              : {}),
            ...(native?.closedAt && native.stateDirectory
              ? {
                  stateDirectory: native.stateDirectory,
                  nativeSessionId: native.sessionId,
                  ownerPrincipalId: native.ownerPrincipalId,
                }
              : {}),
            cwd: workspace.checkoutPath,
            cwds: history
              .filter(
                (other) =>
                  other.nativeOwnerPrincipalId === current.nativeOwnerPrincipalId &&
                  other.agentContexts?.some(
                    (c) => c.runner === context.runner && c.runnerSessionId === sessionId,
                  ),
              )
              .flatMap((other) =>
                other.reviewWorkspace ? [other.reviewWorkspace.checkoutPath] : [],
              ),
          };
        }
        if (!getRun(current.id)!.reviewWorkspace!.retirement) {
          const pr = reviewPR(current);
          if (!pr)
            throw new Error('Review PR identity is unavailable for the durable cleanup fence');
          updateRun(current.id, {
            reviewWorkspace: {
              ...getRun(current.id)!.reviewWorkspace!,
              retirement: { id: randomUUID(), startedAt: new Date(now).toISOString(), pr },
            },
          });
        }
        // A previous write may have failed after installing the in-memory marker.
        // Recheck its durability on every attempt before sending a destructive node command.
        await persistRunNow(
          getRun(current.id)!,
          'checkpoint review workspace retirement before node deletion',
        );
        await purgeReviewWorkspace(current.id, {
          assertCurrent: check,
          session,
        });
        check();
        await persistRunNow(
          updateRun(current.id, {
            reviewWorkspace: {
              ...getRun(current.id)!.reviewWorkspace!,
              cleanedAt: new Date(now).toISOString(),
            },
            reviewWorkspaceCleanupError: undefined,
          }),
          'expired review workspace reclaimed',
        );
        noteReviewWorkspaceRetirement(getRun(current.id)!, true);
        cleanupBackoff.delete(current.id);
        removed.push(workspace.checkoutPath);
      } catch (error) {
        // The files stay owned and visible until a later maintenance pass can confirm closure/deletion.
        const message = error instanceof Error ? error.message : String(error);
        const current = getRun(snapshot.id);
        if (current?.reviewWorkspace?.cleanedAt && hasReviewWorkspaceRetirement(current.id)) {
          // Node deletion is confirmed. Keep admission fenced until its metadata reaches disk.
          try {
            await persistRunNow(
              current,
              'retry durable review workspace closeout after node deletion',
            );
            noteReviewWorkspaceRetirement(current, true);
            cleanupBackoff.delete(current.id);
            removed.push(workspace.checkoutPath);
            continue;
          } catch (retryError) {
            recordCleanupFailure(snapshot.id, now);
            throw retryError;
          }
        }
        recordCleanupFailure(snapshot.id, now);
        if (current && current.reviewWorkspaceCleanupError !== message)
          await persistRunNow(
            updateRun(current.id, { reviewWorkspaceCleanupError: message }),
            'retained review cleanup deferred',
          );
      }
    }
    nextSweep = now + SWEEP_INTERVAL_MS;
    return removed;
  });
}
