import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import {
  type AgentContext,
  closeStepWait,
  isTerminalRunStatus,
  redactStepOutputCommands,
  type Run,
  type RunStep,
} from '@farmslot/protocol';
import { appendDecisionHistoryFile, decisionHistoryFile } from '@farmslot/run-bundle';

import { assertPRRunActivation } from '../../backlog/pr-admission.js';
import { wakeRunWaiters, whileSlotReleases } from '../../core/gateway-drain.js';
import { invalidateLiveRecipeContextMemo } from '../../live-recipe/context.js';
import { invalidateRecipeRunGroupCache } from '../../methods/filesystem.js';
import { captureRunResources, publishRunResources } from '../../resources/run-changes.js';
import { noteReviewWorkspaceRetirement } from '../../review-workspaces/storage-use.js';
import { registerContextSessionUsage } from '../../runtime/agent-session-rows.js';
import { emitAnalyticsForTerminalRun } from '../analytics.js';
import { noteCostAccountingWrite } from '../cost-accounting-revision.js';

import {
  initialAgentContextsForRun,
  prSettlementCleared,
  syncPrimaryAgentContextStatus,
} from './classification.js';
import { retainDecisionHistory } from './decision-history.js';
import { runsDirectory } from './paths.js';
import { persistRunBackground, persistRunCommit } from './persistence.js';
import { notifyRunChanged } from './run-observers.js';
import { getAllRuns, getRun, runs, syncRunIndexes } from './state.js';
import {
  unsentNativeReservationReleaseAuthorization,
  workerAdoptionAuthorization,
} from './types.js';
import {
  assertRunUpdateAllowed,
  needsPRRunActivationCheck,
  shouldInvalidateLiveRecipeMemoForUpdate,
  shouldInvalidateRecipeRunGroupsForUpdate,
} from './update-validation.js';

/** Only the verified adoption operation may change an existing run's transport. */
export function recordAdoptedTmuxWorker(id: string, partial: Partial<Run>): Run {
  const current = getRun(id);
  if (
    !current ||
    !['paused', 'blocked'].includes(current.status) ||
    partial.transport !== 'tmux' ||
    !partial.agentContexts?.some(
      (context) => context.adoptedAt && context.target?.paneId && context.runnerSessionId,
    )
  )
    throw new Error(
      'Verified worker adoption requires its paused/blocked run and exact tmux binding',
    );
  for (const context of current.agentContexts ?? []) {
    if (!context.nativeSession || context.nativeSession.releasedAt) continue;
    const replacement = partial.agentContexts.find((candidate) => candidate.id === context.id);
    if (
      replacement?.nativeSession ||
      !replacement?.nativeSessionHistory?.some(
        (binding) =>
          binding.sessionId === context.nativeSession!.sessionId &&
          binding.leaseId === context.nativeSession!.leaseId &&
          binding.closedAt &&
          binding.releasedAt,
      )
    )
      throw new Error('Worker adoption must archive every retired native task lease');
  }
  return updateRun(id, partial, workerAdoptionAuthorization);
}

function resolvePRSettlementPatch(
  run: Run,
  partial: Partial<Run>,
): Pick<Run, 'prState' | 'mergedAt'> | undefined {
  if (!('prNumber' in partial || 'links' in partial)) return undefined;
  return prSettlementCleared(run, {
    prNumber: 'prNumber' in partial ? partial.prNumber : run.prNumber,
    links: 'links' in partial ? partial.links : run.links,
  });
}

function finalizeRunUpdateSideEffects(
  id: string,
  run: Run,
  partial: Partial<Run>,
  previousResources: ReturnType<typeof captureRunResources>,
  shouldInvalidateRecipeRunGroups: boolean,
): void {
  if (shouldInvalidateRecipeRunGroups) {
    invalidateRecipeRunGroupCache(id);
  }
  // A cancel, pause or generation bump ends this run's drain-held step or placement wait now.
  if ('status' in partial || 'engineState' in partial) wakeRunWaiters(id);
  if (shouldInvalidateLiveRecipeMemoForUpdate(partial)) {
    invalidateLiveRecipeContextMemo(id);
  }
  // Emit the terminal analytics record once the run has both a terminal status and a
  // completedAt (so wall-clock is accurate). emitAnalyticsForTerminalRun sets
  // run.analyticsEmittedAt only after the append durably succeeds (not synchronously), so the
  // flag means "written". A second updateRun within the append window may append a duplicate
  // line; that is deduped by runId at query time and is harmless.
  if (isTerminalRunStatus(run.status) && run.completedAt) {
    // Fire-and-forget: the run stays in the store, so a dropped append is recoverable via
    // analyticsBackfill. Swallow-with-log here is deliberate — a telemetry write must not break
    // run completion. Eviction paths (archive/delete) await + skip eviction on failure instead.
    emitAnalyticsForTerminalRun(run)?.catch((err) => {
      console.warn(
        `[run-store] analytics append failed for ${id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }
  syncRunIndexes(run);
  noteCostAccountingWrite(run);
  persistRunBackground(run, 'update');
  publishRunResources(captureRunResources(run), previousResources);
  notifyRunChanged(run);
}

export function updateRun(id: string, partial: Partial<Run>, authorization?: symbol): Run {
  const { run, finalize } = applyRunUpdate(id, partial, authorization);
  finalize();
  return run;
}

/**
 * Apply `partial` and record it with one durable write before anything else records it:
 * meanwhile every other write of this run records the run as it was. Its side effects
 * (indexes, analytics, resource events) follow that write. When the write fails, the keys the
 * update changed are put back and disk keeps the run as it was. Putting whole keys back is
 * safe only because callers hold the run's transition lock, which serializes its writers.
 */
export async function updateRunDurably(
  id: string,
  partial: Partial<Run>,
  reason: string,
): Promise<Run> {
  const before = runs.get(id);
  if (!before) throw new Error(`Run not found: ${id}`);
  const prior = structuredClone(before);
  const { run, finalize } = applyRunUpdate(id, partial);
  const changed = [...new Set([...Object.keys(prior), ...Object.keys(run)])].filter(
    (key) => !isDeepStrictEqual(prior[key as keyof Run], run[key as keyof Run]),
  ) as (keyof Run)[];
  await persistRunCommit(run, prior, reason, () => {
    for (const key of changed)
      if (key in prior) Object.assign(run, { [key]: prior[key] });
      else delete run[key];
  });
  finalize();
  return run;
}

function applyRunUpdate(
  id: string,
  partial: Partial<Run>,
  authorization?: symbol,
): { run: Run; finalize: () => void } {
  const run = runs.get(id);
  if (!run) throw new Error(`Run not found: ${id}`);
  assertRunUpdateAllowed(run, partial, authorization);

  const previousResources = captureRunResources(run);
  const previousStatus = run.status;
  const statusProvided = Object.prototype.hasOwnProperty.call(partial, 'status');
  if (
    run.engineState?.operatorForceCompleted === true &&
    statusProvided &&
    partial.status !== 'done'
  ) {
    console.warn(
      `[run-store] ignored stale status '${partial.status}' for operator-force-completed run ${id}`,
    );
    return { run, finalize: () => {} };
  }
  const updatedAt = new Date().toISOString();

  if (needsPRRunActivationCheck(run, partial)) {
    assertPRRunActivation({ ...run, ...partial }, getAllRuns());
  }

  const shouldInvalidateRecipeRunGroups = shouldInvalidateRecipeRunGroupsForUpdate(run, partial);
  // A real transition only: re-applying the same status (a restart resuming its
  // step) is not progress for the Runs list.
  const statusChanged = statusProvided && partial.status !== previousStatus;
  const retired = partial.decisions ? retainDecisionHistory(run, partial.decisions) : [];
  appendDecisionHistoryFile(decisionHistoryFile(path.join(runsDirectory(), `${id}.json`)), retired);
  const decisionHistoryCount = (run.decisionHistoryCount ?? 0) + retired.length;
  if ('agentContexts' in partial) {
    const retained = registerContextSessionUsage(run, updatedAt);
    if (retained) run.sessionUsage = retained;
  }
  // A new PR identity starts unsettled; values the same update sets explicitly still win.
  const settlement = resolvePRSettlementPatch(run, partial);
  Object.assign(
    run,
    settlement ?? {},
    partial,
    { updatedAt },
    decisionHistoryCount ? { decisionHistoryCount } : {},
    statusChanged ? { statusChangedAt: updatedAt } : {},
  );
  noteReviewWorkspaceRetirement(run);
  syncPrimaryAgentContextStatus(run, previousStatus, updatedAt, statusProvided);
  if ('agentContexts' in partial || statusChanged || 'sessionUsage' in partial) {
    const rows = registerContextSessionUsage(run, updatedAt);
    if (rows) run.sessionUsage = rows;
  }
  const finalize = () =>
    finalizeRunUpdateSideEffects(
      id,
      run,
      partial,
      previousResources,
      shouldInvalidateRecipeRunGroups,
    );
  return { run, finalize };
}

/**
 * Clear a workflow-owned task path only while that same task still owns it.
 * A reviewer/fix cleanup can finish after its successor has already published
 * a new active task; an unconditional clear would erase the successor.
 */
export function clearRunActiveTaskFile(id: string, expectedTaskFile: string): Run {
  const run = runs.get(id);
  if (!run) throw new Error(`Run not found: ${id}`);
  if (run.activeTaskFile !== expectedTaskFile) return run;
  return updateRun(id, { activeTaskFile: undefined });
}

export function updateRunAgentContexts(
  id: string,
  mutator: (run: Run, contexts: AgentContext[]) => AgentContext[],
): Run {
  const run = runs.get(id);
  if (!run) throw new Error(`Run not found: ${id}`);
  const currentContexts =
    run.agentContexts && run.agentContexts.length > 0
      ? run.agentContexts
      : (initialAgentContextsForRun(run) ?? []);
  return updateRun(id, { agentContexts: mutator(run, currentContexts) });
}

/**
 * Release a deterministic pre-admission native reservation (`NATIVE_HOST_VERSION_SKEW`)
 * that never reached the host. Only authorizes clearing `nativeSession` on the exact
 * unadmitted `(contextId, sessionId, leaseId)` binding; admitted or other held bindings
 * remain strictly protected by `assertRunUpdateAllowed`.
 */
export function releaseUnsentNativeReservationContext(
  id: string,
  expected: { contextId: string; sessionId: string; leaseId: string },
  mutator: (run: Run, contexts: AgentContext[]) => AgentContext[],
): Run {
  const run = runs.get(id);
  if (!run) throw new Error(`Run not found: ${id}`);
  const currentContexts =
    run.agentContexts && run.agentContexts.length > 0
      ? run.agentContexts
      : (initialAgentContextsForRun(run) ?? []);
  const nextContexts = mutator(run, currentContexts);
  if (nextContexts === currentContexts) return run;
  const previous = currentContexts.find((ctx) => ctx.id === expected.contextId)?.nativeSession;
  const next = nextContexts.find((ctx) => ctx.id === expected.contextId)?.nativeSession;
  const otherBindingsUnchanged = currentContexts.every((ctx) => {
    if (ctx.id === expected.contextId || !ctx.nativeSession) return true;
    const updated = nextContexts.find((candidate) => candidate.id === ctx.id)?.nativeSession;
    return (
      updated?.sessionId === ctx.nativeSession.sessionId &&
      updated.leaseId === ctx.nativeSession.leaseId
    );
  });
  if (
    previous &&
    previous.sessionId === expected.sessionId &&
    previous.leaseId === expected.leaseId &&
    next === undefined &&
    otherBindingsUnchanged
  ) {
    return updateRun(
      id,
      { agentContexts: nextContexts },
      unsentNativeReservationReleaseAuthorization,
    );
  }
  return updateRun(id, { agentContexts: nextContexts });
}

export function updateRunStep(id: string, stepName: string, update: Partial<RunStep>): Run {
  const run = runs.get(id);
  if (!run) throw new Error(`Run not found: ${id}`);
  if (run.engineState?.operatorForceCompleted === true) {
    console.warn(
      `[run-store] ignored stale step update '${stepName}' for force-completed run ${id}`,
    );
    return run;
  }

  const step = run.steps.find((s) => s.name === stepName);
  if (!step) throw new Error(`Step not found: ${stepName}`);
  // Command outputs are persisted, broadcast and served: keep credential names only.
  const outputs = update.outputs && { ...update.outputs };
  const partial = redactStepOutputCommands(outputs) ? { ...update, outputs } : update;

  // A step that stops running ends a wait still open on it (a claim not yet
  // granted, a decision a worker signal outran): that time stays queue time.
  // A step that ends keeps its duration so far on every path, a throw included;
  // one reset to pending does not.
  const stops =
    step.status === 'running' && partial.status !== undefined && partial.status !== 'running';
  if (stops) {
    const startedMs = step.startedAt ? Date.parse(step.startedAt) : NaN;
    Object.assign(step, {
      ...(!('queuedSince' in partial) ? closeStepWait(step) : {}),
      ...(partial.status !== 'pending' && !('durationMs' in partial) && Number.isFinite(startedMs)
        ? { durationMs: Math.max(0, Date.now() - startedMs) }
        : {}),
      ...partial,
    });
  } else {
    Object.assign(step, partial);
  }
  run.updatedAt = new Date().toISOString();
  if (stepName === 'dispatch' || stepName.includes('review')) noteCostAccountingWrite(run);
  persistRunBackground(run, 'step update');
  publishRunResources(captureRunResources(run));
  return run;
}

/**
 * Runs a release of `slotId` for run `runId` and, when it frees the slot, records how long it
 * took on the run. A run already archived keeps its record as it was: the timing is an
 * observation, not part of the archived execution.
 */
export async function timeRunSlotRelease<T extends { released: boolean }>(
  runId: string,
  slotId: string,
  release: () => Promise<T>,
  /** Read after `release` settles: where the release spent its time, when it measured that. */
  breakdown?: () =>
    | Pick<NonNullable<Run['slotRelease']>, 'phasesMs' | 'bundleLock' | 'exec'>
    | undefined,
): Promise<T> {
  const startedAt = Date.now();
  const result = await whileSlotReleases(runId, slotId, release);
  if (result.released && getRun(runId))
    updateRun(runId, {
      slotRelease: {
        slotId,
        startedAt: new Date(startedAt).toISOString(),
        durationMs: Date.now() - startedAt,
        ...breakdown?.(),
      },
    });
  return result;
}
