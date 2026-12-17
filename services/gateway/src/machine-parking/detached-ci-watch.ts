/**
 * Detached CI / PR watch for parked `ci-watching` runs (ADR-075 Phase 2 / ADR-077 Phase 3).
 *
 * Releases 100% of physical slot resources while polling PR/CI status: settles on green/merged,
 * enqueues high-priority restore on failure/review feedback, and notifies stacked downstream
 * work-graph children when a watched parent PR pushes a new head SHA or merges.
 */
import {
  type DetachedWatchDelta,
  Events,
  isTerminalRunStatus,
  PipelineSteps,
  type PRStatus,
  type QueueRestoreTrigger,
  type Run,
  type RunStep,
} from '@farmslot/protocol';

import { attemptDetachedAutoLongTermHandoff } from '../pr-monitoring/service.js';
import { getAllRuns, getRun, persistRunNow, updateRun, updateRunStep } from '../runs/store.js';

import { getMachineParkingMethodPort } from './method-ports.js';

export interface DetachedCiPrMeta {
  prNumber?: number;
  headBranch?: string;
  headSha?: string;
  mergeSha?: string;
}

export type DetachedCiStatus =
  | ({ state: 'pending'; summary?: string } & DetachedCiPrMeta)
  | ({ state: 'passed'; summary?: string; prMerged?: boolean } & DetachedCiPrMeta)
  | ({
      state: 'ci-failed';
      summary: string;
      details?: string;
      failedChecks?: string[];
    } & DetachedCiPrMeta)
  | ({ state: 'review-feedback'; summary: string; details?: string } & DetachedCiPrMeta);

export interface DetachedParentPrObservation {
  run: Run;
  project: string;
  prNumber: number;
  headBranch?: string;
  headSha?: string;
  previousHeadSha?: string;
  merged: boolean;
  mergeSha?: string;
}

export interface DetachedCiWatchTarget {
  runId: string;
  project: string;
  prNumber?: number;
  repo?: string;
  prUrl?: string;
  branch?: string | null;
  headSha?: string | null;
}

export type DetachedCiFetcher = (
  target: DetachedCiWatchTarget,
  run: Run,
) => Promise<DetachedCiStatus>;

export interface DetachedCiWatchDependencies {
  allRuns(): Run[];
  getRun(runId: string): Run | undefined;
  updateRun(runId: string, patch: Partial<Run>): Run;
  updateRunStep(runId: string, stepName: string, patch: Partial<RunStep>): Run;
  persistRun(run: Run, reason: string): Promise<void>;
  emit(event: string, payload: unknown): void | Promise<void>;
  enqueueRestore(params: {
    runId: string;
    project: string;
    machineId?: string;
    slotId?: string;
    trigger: QueueRestoreTrigger;
    label?: string;
  }): Promise<{ id: string }> | { id: string };
  fetchStatus: DetachedCiFetcher;
  /** When true, green CI transitions to `needs-decision` instead of `done`. */
  requiresFinalOperatorGate?(run: Run): boolean;
  /** Invoked when a watched PR merges or pushes a new head SHA for stacked child restack. */
  onParentPrObserved?(observation: DetachedParentPrObservation): Promise<void> | void;
  /** Optional ADR-078 callback enrolling 0-slot long-term PR monitoring before clearing detached watch. */
  onLongTermMonitoringHandoff?(run: Run): Promise<unknown> | unknown;
  now(): string;
}

export interface DetachedCiWatchPollResult {
  polled: number;
  settled: number;
  restored: number;
  pending: number;
  errors: number;
}

export interface DetachedCiWatchPoller {
  stop(): void;
  pollNow(): Promise<DetachedCiWatchPollResult>;
}

const DEFAULT_DETACHED_CI_WATCH_MS = 60_000;

/**
 * True when a run is parked with its slot freed and actively awaiting external
 * GitHub CI/PR signals via detached polling.
 */
export function isDetachedCiWatchRun(run: Run): boolean {
  const park = run.park;
  if (!park) return false;
  if (isTerminalRunStatus(run.status) || run.archivedAt) return false;
  if (park.detachedCiWatch !== true) return false;
  if (park.phase !== 'parked') return false;
  if (park.slotDisposition !== 'freed') return false;
  if (!park.slotFreedAt || park.slotReboundAt) return false;
  if (park.restorePending) return false;
  return true;
}

/** Map gateway `PRStatus` into the detached watcher's compact verdict. */
export function classifyPrStatusForDetachedWatch(pr: PRStatus): DetachedCiStatus {
  const meta: DetachedCiPrMeta = {
    prNumber: pr.pr,
    ...(pr.headRef ? { headBranch: pr.headRef } : {}),
    ...(pr.headSha ? { headSha: pr.headSha } : {}),
  };
  const state = pr.prState?.toUpperCase();
  if (pr.merged || state === 'MERGED') {
    return { ...meta, state: 'passed', prMerged: true, summary: `PR #${pr.pr} merged` };
  }
  if (state === 'CLOSED') {
    return {
      ...meta,
      state: 'ci-failed',
      summary: `PR #${pr.pr} was closed before CI completed`,
    };
  }
  const failedChecks = pr.checks
    .filter((check) => check.status === 'fail')
    .map((check) => check.watchName || check.name);
  if (failedChecks.length > 0 || pr.anyFailed) {
    const names = failedChecks.length > 0 ? failedChecks : pr.failedNames;
    const details = pr.checks
      .filter((check) => check.status === 'fail')
      .map((check) => {
        const name = check.watchName || check.name;
        const url = check.failureDetails?.find((detail) => detail.detailsUrl)?.detailsUrl;
        return url ? `- ${name} (${url})` : `- ${name}`;
      })
      .slice(0, 12)
      .join('\n');
    return {
      ...meta,
      state: 'ci-failed',
      summary: `CI failed: ${names.slice(0, 5).join(', ') || 'check failure'}`,
      failedChecks: names,
      ...(details ? { details } : {}),
    };
  }
  const actionableComments =
    pr.actionableBotComments?.filter((comment) => !comment.workerResponded) ?? [];
  const changesRequested =
    pr.reviewDecision === 'CHANGES_REQUESTED' && pr.pushedAfterChangesRequested !== true;
  if (changesRequested || actionableComments.length > 0) {
    const details = actionableComments
      .slice(0, 8)
      .map((comment) => `- ${comment.author}: ${comment.bodyPreview.trim().slice(0, 200)}`)
      .join('\n');
    const summary =
      actionableComments.length > 0
        ? `${actionableComments.length} actionable PR review comment${actionableComments.length === 1 ? '' : 's'} detected`
        : 'PR reviewer requested changes';
    return {
      ...meta,
      state: 'review-feedback',
      summary,
      ...(details ? { details } : {}),
    };
  }
  const hasPending =
    pr.checkSummary.pending > 0 ||
    pr.checks.some((check) => check.status === 'pending') ||
    (pr.checks.length === 0 && !pr.allPassed);
  if (hasPending) {
    return { ...meta, state: 'pending', summary: 'CI checks still running' };
  }
  return {
    ...meta,
    state: 'passed',
    summary: `All ${pr.checks.length || pr.checkSummary.passed} CI check(s) passed`,
  };
}

async function defaultFetchDetachedCiStatus(
  target: DetachedCiWatchTarget,
): Promise<DetachedCiStatus> {
  if (!target.prNumber || target.prNumber <= 0) {
    return { state: 'pending', summary: 'PR number not yet linked' };
  }
  const { pr } = await getMachineParkingMethodPort('prStatus')({
    pr: target.prNumber,
    project: target.project,
  });
  return classifyPrStatusForDetachedWatch(pr);
}

function defaultDetachedCiWatchDeps(): DetachedCiWatchDependencies {
  return {
    allRuns: getAllRuns,
    getRun,
    updateRun,
    updateRunStep,
    persistRun: persistRunNow,
    emit: async (event, payload) => {
      const { broadcastEvent } = await import('../server.js');
      broadcastEvent(event, payload);
    },
    enqueueRestore: async (params) => {
      const { enqueueRestore } = await import('../backlog/dispatch-queue.js');
      return enqueueRestore(params);
    },
    onParentPrObserved: async (observation) => {
      const { reconcileStackedChildrenForParentPr } = await import('../work-graph/store.js');
      await reconcileStackedChildrenForParentPr({
        parentRunId: observation.run.id,
        project: observation.project,
        prNumber: observation.prNumber,
        headBranch: observation.headBranch,
        headSha: observation.headSha,
        previousHeadSha: observation.previousHeadSha,
        merged: observation.merged,
        mergeSha: observation.mergeSha,
      });
    },
    onLongTermMonitoringHandoff: async (run) => {
      const { invokeAutoLongTermHandoff } = await import('../pr-monitoring/service.js');
      return invokeAutoLongTermHandoff(run);
    },
    fetchStatus: defaultFetchDetachedCiStatus,
    now: () => new Date().toISOString(),
  };
}

function targetForRun(run: Run): DetachedCiWatchTarget {
  const park = run.park;
  const prUrl =
    park?.detachedCiPrUrl ??
    run.links?.find(
      (link) =>
        typeof link.url === 'string' &&
        (link.label.toLowerCase().startsWith('pr') || /\/pull\/\d+/.test(link.url)),
    )?.url;
  return {
    runId: run.id,
    project: run.project,
    prNumber:
      park?.detachedCiPrNumber ?? (run.prNumber && run.prNumber > 0 ? run.prNumber : undefined),
    repo: park?.detachedCiRepo,
    ...(prUrl ? { prUrl } : {}),
    branch: park?.preservedWorkspace?.branch ?? run.branch ?? null,
    headSha: park?.preservedWorkspace?.headSha ?? null,
  };
}

async function notifyParentPrObserved(
  deps: DetachedCiWatchDependencies,
  run: Run,
  target: DetachedCiWatchTarget,
  verdict: DetachedCiStatus,
): Promise<void> {
  if (!deps.onParentPrObserved) return;
  const prNumber = verdict.prNumber ?? target.prNumber;
  if (!prNumber || prNumber <= 0) return;
  const merged = verdict.state === 'passed' && verdict.prMerged === true;
  const headAdvanced = Boolean(verdict.headSha && verdict.headSha !== target.headSha);
  if (!merged && !headAdvanced) return;
  try {
    await deps.onParentPrObserved({
      run,
      project: run.project,
      prNumber,
      headBranch: verdict.headBranch ?? target.branch ?? undefined,
      headSha: verdict.headSha,
      previousHeadSha: target.headSha ?? undefined,
      merged,
      mergeSha: verdict.mergeSha,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.warn(
      `[detached-ci-watch] stacked-PR restack hook failed for run ${run.id.slice(0, 8)}: ${msg}`,
    );
  }
}

async function settlePassedDetachedRun(
  deps: DetachedCiWatchDependencies,
  latest: Run,
  verdict: Extract<DetachedCiStatus, { state: 'passed' }>,
  now: string,
): Promise<'settled' | 'deferred'> {
  const park = latest.park!;
  const needsDecision = deps.requiresFinalOperatorGate
    ? deps.requiresFinalOperatorGate(latest)
    : latest.decisions.some((decision) => !decision.resolvedAt);
  const ciStep = latest.steps.find((step) => step.name === PipelineSteps.CI_WATCH);
  if (ciStep && ciStep.status !== 'done') {
    deps.updateRunStep(latest.id, PipelineSteps.CI_WATCH, {
      status: 'done',
      completedAt: now,
      detail: verdict.summary ?? 'CI passed while parked (detached watch)',
      outputs: {
        ...(ciStep.outputs ?? {}),
        result: 'passed',
        detachedCiWatch: true,
        ...(verdict.prMerged ? { prMerged: true } : {}),
        ...(verdict.summary ? { summary: verdict.summary } : {}),
      },
    });
  }
  const afterStep = deps.getRun(latest.id) ?? latest;
  const handoff = await attemptDetachedAutoLongTermHandoff(
    afterStep,
    needsDecision,
    deps.getRun,
    deps.onLongTermMonitoringHandoff,
  );
  if (handoff !== 'continue') return handoff;
  const updated = needsDecision
    ? deps.updateRun(latest.id, {
        status: 'needs-decision',
        detachedCiWatch: false,
        park: { ...park, detachedCiWatch: false, prePauseStatus: 'needs-decision', updatedAt: now },
      })
    : deps.updateRun(latest.id, {
        status: 'done',
        completedAt: now,
        detachedCiWatch: false,
        metrics: { ...afterStep.metrics, outcome: 'success' },
        park: {
          ...park,
          phase: 'restored',
          detachedCiWatch: false,
          slotFreedAt: undefined,
          restorePending: undefined,
          restoreQueueItemId: undefined,
          restoreTrigger: undefined,
          restoredAt: now,
          updatedAt: now,
        },
      });
  await emitSettledDetachedRun(deps, updated, needsDecision);
  return 'settled';
}

async function emitSettledDetachedRun(
  deps: DetachedCiWatchDependencies,
  updated: Run,
  needsDecision: boolean,
): Promise<void> {
  await deps.persistRun(updated, 'detached-ci-watch-settled');
  await deps.emit(Events.RUN_UPDATED, { run: updated });
  if (!needsDecision) await deps.emit(Events.RUN_COMPLETED, { run: updated });
}

/**
 * Poll every currently parked `detachedCiWatch` run once.
 * Immediately returns a zero-cost no-op when no runs are detached-watching.
 */
export async function pollDetachedCiWatchOnce(
  deps: DetachedCiWatchDependencies = defaultDetachedCiWatchDeps(),
): Promise<DetachedCiWatchPollResult> {
  const candidates = deps.allRuns().filter(isDetachedCiWatchRun);
  if (candidates.length === 0) {
    return { polled: 0, settled: 0, restored: 0, pending: 0, errors: 0 };
  }

  let settled = 0;
  let restored = 0;
  let pending = 0;
  let errors = 0;

  for (const candidate of candidates) {
    const fresh = deps.getRun(candidate.id);
    if (!fresh || !isDetachedCiWatchRun(fresh)) continue;
    const target = targetForRun(fresh);
    let verdict: DetachedCiStatus;
    try {
      verdict = await deps.fetchStatus(target, fresh);
    } catch (error) {
      errors += 1;
      console.warn(
        `[detached-ci-watch] poll failed for run ${fresh.id.slice(0, 8)}: ${error instanceof Error ? error.message : String(error)}`,
      );
      continue;
    }
    // Re-check run state after async fetch so a concurrent cancel/restore wins.
    const latest = deps.getRun(fresh.id);
    if (!latest || !isDetachedCiWatchRun(latest)) continue;
    await notifyParentPrObserved(deps, latest, target, verdict);
    if (verdict.state === 'pending') {
      pending += 1;
      continue;
    }

    const now = deps.now();
    const park = latest.park!;

    if (verdict.state === 'passed') {
      const outcome = await settlePassedDetachedRun(deps, latest, verdict, now);
      if (outcome === 'settled') settled += 1;
      else errors += 1;
      continue;
    }

    const delta: DetachedWatchDelta = {
      kind: verdict.state,
      summary: verdict.summary,
      detectedAt: now,
      ...(verdict.details ? { details: verdict.details } : {}),
    };
    const queued = await deps.enqueueRestore({
      runId: latest.id,
      project: latest.project,
      machineId: park.machine,
      slotId: park.slotId,
      trigger: verdict.state,
      label: `Restore ${latest.ticketOrPr} (${verdict.state}: ${verdict.summary.slice(0, 80)})`,
    });
    const updated = deps.updateRun(latest.id, {
      detachedCiWatch: false,
      detachedWatchDelta: delta,
      park: {
        ...park,
        detachedCiWatch: false,
        detachedWatchDelta: delta,
        restorePending: true,
        restoreQueueItemId: queued.id,
        restoreTrigger: verdict.state,
        updatedAt: now,
      },
    });
    await deps.persistRun(updated, `detached-ci-watch-${verdict.state}`);
    await deps.emit(Events.RUN_UPDATED, { run: updated });
    restored += 1;
  }

  return { polled: candidates.length, settled, restored, pending, errors };
}

/** Periodic detached CI/PR watch poller (unref'd timer; no-op when idle). */
export function startDetachedCiWatchPoller(
  options: { intervalMs?: number; deps?: DetachedCiWatchDependencies } = {},
): DetachedCiWatchPoller {
  const envMs = Number(process.env.FARMSLOT_DETACHED_CI_WATCH_MS);
  const intervalMs =
    options.intervalMs ??
    (Number.isFinite(envMs) && envMs >= 1_000 ? envMs : DEFAULT_DETACHED_CI_WATCH_MS);
  const deps = options.deps ?? defaultDetachedCiWatchDeps();
  let stopped = false;
  let inFlight: Promise<DetachedCiWatchPollResult> | null = null;
  const pollNow = (): Promise<DetachedCiWatchPollResult> => {
    if (stopped)
      return Promise.resolve({ polled: 0, settled: 0, restored: 0, pending: 0, errors: 0 });
    if (inFlight) return inFlight;
    inFlight = pollDetachedCiWatchOnce(deps)
      .catch((error) => {
        console.warn(
          `[detached-ci-watch] background poll error: ${error instanceof Error ? error.message : String(error)}`,
        );
        return { polled: 0, settled: 0, restored: 0, pending: 0, errors: 1 };
      })
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  };
  const timer = setInterval(() => {
    void pollNow();
  }, intervalMs);
  timer.unref();
  return {
    stop() {
      stopped = true;
      clearInterval(timer);
    },
    pollNow,
  };
}
