import {
  isTerminalRunStatus,
  pendingSessionUsageLeaseIds,
  primaryRoleForFlow,
  removeFinalizedLiveSessionUsage,
  type Run,
  type RunnerSessionUsage,
  verifiedSessionUsageLeaseIds,
} from '@farmslot/protocol';

import { loadSlotVars } from '../core/config.js';
import { reviewWorkspaceCommandEnvOptions } from '../review-workspaces/skills.js';
import { reviewWorkspaceRunnerVars } from '../runners/review-workspace-context.js';
import { recoverWorkspaceUsageBindings } from '../runners/session-usage-recovery.js';
import { accountUsageForReceipt } from '../runs/account-attribution.js';
import { getRun, getRunWithArchived, persistRunNow, updateRun } from '../runs/store.js';

import {
  recoveredWorkerSessionReceipt,
  sessionUsageKey,
  upsertSessionUsage,
} from './agent-session-rows.js';
import { clearLiveSessionUsageThrottle } from './live-session-usage.js';
import { extractNativeAgentSessionUsage, nativeRunUsageWindow } from './native-session-usage.js';
import {
  contextChecklistMarks,
  extractRunnerSessionUsage,
  extractRunWorkerSessionUsage,
  receiptChecklistMarks,
  unavailableRunnerSessionUsage,
} from './session-usage.js';
import {
  resolvePriorReviewSessionTotal,
  usesReviewChainSessionTotal,
  workspaceUsageMetrics,
} from './session-usage-result.js';

export function recordRunSessionUsage(runId: string, receipt: RunnerSessionUsage): void {
  const run = getRun(runId);
  if (!run) return;
  const sessionUsage = upsertSessionUsage(run.sessionUsage ?? [], receipt);
  const nextLive = removeFinalizedLiveSessionUsage(run.liveSessionUsage, receipt);
  const previousCount = run.liveSessionUsage ? Object.keys(run.liveSessionUsage).length : 0;
  const nextCount = nextLive ? Object.keys(nextLive).length : 0;
  updateRun(runId, {
    sessionUsage,
    ...accountUsageForReceipt(run, receipt, sessionUsageKey(receipt)),
    ...(previousCount !== nextCount ? { liveSessionUsage: nextLive } : {}),
  });
}

/** Completion's worker discovery can recover sessions whose old context was replaced. */
export function recordRecoveredWorkerUsage(
  run: Run,
  session: import('../runners/session-usage-provider.js').RecoveredUsageSession,
  usage: RunnerSessionUsage,
): void {
  recordRunSessionUsage(run.id, recoveredWorkerSessionReceipt(run, session, usage));
}

/**
 * Slot release runs worker discovery too: a run whose review failed skips finalize, and a
 * fix round whose session was never bound must still reach the run total.
 */
export async function recoverReleasedRunWorkerUsage(runId: string): Promise<void> {
  const run = getRun(runId);
  if (!run?.slotId) return;
  try {
    await extractRunWorkerSessionUsage(run, undefined, (session, usage) =>
      recordRecoveredWorkerUsage(run, session, usage),
    );
  } catch (error) {
    // Release must still free the slot. Bound receipts stay measured; the run records
    // that its worker total may be missing a session.
    const latest = getRun(runId) ?? run;
    updateRun(runId, {
      metrics: {
        ...latest.metrics,
        sessionUsageError: `Worker session discovery at slot release failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      },
    });
  }
}

function completedMeasurement(
  row: RunnerSessionUsage,
  usage: RunnerSessionUsage,
): RunnerSessionUsage {
  const { error: _oldError, ...metadata } = row;
  const coveredLeases = new Set(verifiedSessionUsageLeaseIds(usage));
  const costUsd = usage.costUsd ?? null;
  const startedAt = row.startedAt ? Date.parse(row.startedAt) : NaN;
  const end = Date.parse(row.completedAt ?? usage.measuredAt);
  return {
    ...metadata,
    ...usage,
    usageLeaseIdsVerified: usage.usageLeaseIdsVerified,
    pendingUsageLeaseIds: pendingSessionUsageLeaseIds(row).filter(
      (lease) => !coveredLeases.has(lease),
    ),
    costUsd,
    costStatus: costUsd === null ? 'unpriced' : 'estimated',
    costReason:
      costUsd === null
        ? (usage.costReason ?? 'Runner accounting has no verified price for this model')
        : undefined,
    durationMs:
      Number.isFinite(startedAt) && Number.isFinite(end)
        ? Math.max(0, end - startedAt)
        : (row.durationMs ?? null),
    captureGaps: [
      ...(usage.captureGaps ?? []),
      ...(usage.source === 'unavailable' ? [usage.error ?? 'Session usage unavailable'] : []),
      ...(!Number.isFinite(startedAt) ? ['Session start time is unavailable'] : []),
      ...(!usage.actualModel ? ['Actual model has not been reported'] : []),
      ...(row.effort == null ? ['Effective effort has not been reported'] : []),
    ],
  };
}

/** Run metrics hold the worker checklist's marks; other roles' sessions are not split by them. */
function workerChecklistMarks(run: Run, row: RunnerSessionUsage) {
  if (row.role !== primaryRoleForFlow(run.flowType)) return undefined;
  // A warm tmux reviewer resumes the earlier review's transcript, whose calls would land in this
  // review's first step. Its session stays unsplit, as before marks were kept.
  if (
    !row.slotId &&
    !row.nativeSession &&
    run.reviewWorkspace &&
    run.repeatReviewContext?.mode === 'warm'
  )
    return undefined;
  const context = run.agentContexts?.find((item) => row.contextIds?.includes(item.id));
  // Transcripts, not receipts: a pending launch has neither a path nor a conversation id, while a
  // native conversation can be known by its id before its path is recorded.
  const transcripts = new Set(
    (run.sessionUsage ?? [])
      .filter(
        (other) =>
          other.role === row.role && other.contextIds?.some((id) => row.contextIds?.includes(id)),
      )
      .flatMap((other) => {
        const transcript = other.runnerSessionPath ?? other.runnerSessionId;
        return transcript ? [transcript] : [];
      }),
  );
  return {
    checklistMarks: receiptChecklistMarks(run, context, Math.max(1, transcripts.size)),
    parentChecklistMarks: contextChecklistMarks(run, context),
  };
}

async function measure(run: Run, row: RunnerSessionUsage): Promise<RunnerSessionUsage> {
  try {
    const slotId = row.slotId ?? run.slotId ?? run.id;
    const marks = workerChecklistMarks(run, row);
    if (row.nativeSession) {
      const workspace = row.role === 'review' ? run.reviewWorkspace : undefined;
      return completedMeasurement(
        row,
        await extractNativeAgentSessionUsage({
          vars: {
            slotId,
            remoteRepo: workspace?.checkoutPath ?? '',
            projectName: run.project,
            domain: run.domain,
          },
          commandEnvOptions: workspace
            ? reviewWorkspaceCommandEnvOptions(workspace, run.domain)
            : undefined,
          runner: row.runner ?? '',
          runnerSessionId: row.runnerSessionId ?? null,
          runnerSessionPath: row.runnerSessionPath,
          nativeSession: row.nativeSession,
          usageWindow: nativeRunUsageWindow(run, row),
          ...marks,
        }),
      );
    }
    const vars = row.slotId
      ? await loadSlotVars(row.slotId)
      : run.reviewWorkspace
        ? ((await reviewWorkspaceRunnerVars(run)) ?? undefined)
        : undefined;
    return completedMeasurement(
      row,
      await extractRunnerSessionUsage({
        slotId,
        vars,
        runner: row.runner,
        runnerSessionId: row.runnerSessionId,
        runnerSessionPath: row.runnerSessionPath,
        ...marks,
        ...(!row.slotId && run.reviewWorkspace
          ? {
              launchPricing: {
                environment: async () =>
                  (await import('../runners/review-tmux.js')).reviewEnvironment(run),
              },
            }
          : {}),
      }),
    );
  } catch {
    return completedMeasurement(
      row,
      unavailableRunnerSessionUsage({
        runner: row.runner,
        runnerSessionId: row.runnerSessionId,
        error: 'Session source is unavailable on its recorded execution slot',
      }),
    );
  }
}

const pending = new Map<string, Promise<void>>();

export interface CaptureRunSessionUsageOptions {
  /** Re-measure receipts whose cost is currently unpriced (`costUsd == null`). */
  remeasureUnpriced?: boolean;
}

async function persistCapturedRunUsage(runId: string): Promise<void> {
  const latest = getRun(runId);
  if (!latest) return;
  const terminal = isTerminalRunStatus(latest.status);
  if (terminal) clearLiveSessionUsageThrottle(runId);
  const priorTotal =
    latest.reviewWorkspace && !latest.slotId && usesReviewChainSessionTotal(latest)
      ? await resolvePriorReviewSessionTotal(latest, (id) => getRunWithArchived(id))
      : undefined;
  const fresh = getRun(runId) ?? latest;
  await persistRunNow(
    updateRun(runId, {
      metrics: workspaceUsageMetrics(fresh, priorTotal),
      ...(terminal && fresh.liveSessionUsage !== undefined ? { liveSessionUsage: undefined } : {}),
    }),
    'agent session usage captured',
  );
}

/** Awaited at lifecycle settlement/cleanup. Stored source identity outlives its context. */
export function captureRunSessionUsage(
  runId: string,
  options?: CaptureRunSessionUsageOptions,
): Promise<void> {
  const previous = pending.get(runId) ?? Promise.resolve();
  const operation = previous
    .catch(() => {})
    .then(async () => {
      const current = getRun(runId);
      if (!current) return;
      const recovered = await recoverWorkspaceUsageBindings(current);
      const run =
        recovered === current
          ? current
          : updateRun(runId, { agentContexts: recovered.agentContexts });
      // Settlement follows the active bindings, independently of the last receipt's bounds.
      const nativeCompletion = new Map<string, string | null>();
      for (const context of run.agentContexts ?? []) {
        if (!context.nativeSession) continue;
        const key = sessionUsageKey(context);
        if (!key) continue;
        const completed =
          context.completedAt ??
          context.nativeSession.closedAt ??
          context.nativeSession.releasedAt ??
          null;
        const previous = nativeCompletion.get(key);
        nativeCompletion.set(
          key,
          !completed || previous === null
            ? null
            : previous && previous > completed
              ? previous
              : completed,
        );
      }
      for (const row of run.sessionUsage ?? []) {
        if (row.identityKind === 'request') continue;
        const key = row.nativeSession && sessionUsageKey(row);
        const completedAt =
          key && nativeCompletion.has(key) ? nativeCompletion.get(key) : row.completedAt;
        // Only a settled measurement covering all observed leases can skip the read.
        const shouldRemeasureUnpriced = options?.remeasureUnpriced === true && row.costUsd == null;
        if (
          !shouldRemeasureUnpriced &&
          !pendingSessionUsageLeaseIds(row).length &&
          row.source !== 'unavailable' &&
          !row.error &&
          completedAt &&
          row.measuredAt >= completedAt
        )
          continue;
        const measured = await measure(run, { ...row, completedAt });
        // Preserve an already-measured unpriced receipt if re-measurement fails on a pruned transcript.
        if (
          shouldRemeasureUnpriced &&
          row.source !== 'unavailable' &&
          !row.error &&
          (measured.source === 'unavailable' || Boolean(measured.error))
        )
          continue;
        recordRunSessionUsage(runId, measured);
      }
      await persistCapturedRunUsage(runId);
    })
    .catch(() => {
      console.warn('[agent-usage] Session capture could not be persisted');
    });
  pending.set(runId, operation);
  void operation
    .finally(() => {
      if (pending.get(runId) === operation) pending.delete(runId);
    })
    .catch(() => {});
  return operation;
}
