import {
  isTerminalRunStatus,
  isWorkGraphGoalExpansion,
  parseWorkGraphGoalCaps,
  type QueueItem,
  recordedSessionCost,
  type Run,
  WORK_GRAPH_GOAL_ACTIVATION_PHRASE,
  type WorkGraphExecutionPolicy,
  type WorkGraphGoalActivateParams,
  type WorkGraphGoalActivateResult,
  type WorkGraphGoalCaps,
  type WorkGraphGoalConfigureParams,
  type WorkGraphGoalConfigureResult,
  workGraphGoalDispatchHold,
  workGraphGoalExhaustedReason,
  workGraphGoalPolicyDigest,
  type WorkGraphGoalUsage,
} from '@farmslot/protocol';

import { getAllRuns } from '../runs/store.js';
import type { WorkOriginator } from '../security/work-originator.js';

import {
  assertMutableWorkGraph,
  invalidWorkGraphParams,
  type WorkGraphRecord,
} from './interactive-edges.js';
import { loadedWorkGraphRuntime, workGraphRuntime } from './runtime-registry.js';

function capsOf(policy: WorkGraphExecutionPolicy): WorkGraphGoalCaps {
  return {
    maxConcurrentSlots: policy.maxConcurrentSlots,
    waitPolicy: policy.waitPolicy,
    onFailure: policy.onFailure,
    ...(policy.graduateToLongTermPrMonitor ? { graduateToLongTermPrMonitor: true } : {}),
    ...(policy.maxSpendUsd !== undefined ? { maxSpendUsd: policy.maxSpendUsd } : {}),
    ...(policy.maxDurationMin !== undefined ? { maxDurationMin: policy.maxDurationMin } : {}),
  };
}

async function commit(snapshot: WorkGraphRecord, originator: WorkOriginator | undefined) {
  const runtime = workGraphRuntime();
  snapshot.graph.updatedAt = new Date().toISOString();
  runtime.restampWorkGraph(snapshot, originator);
  await runtime.persistNow(snapshot);
  runtime.emit(snapshot);
  return runtime.project(snapshot);
}

/**
 * Saves AFK goal caps. A new goal starts as `draft`. Tightening an approved goal keeps it in
 * force; any expansion (more slots, higher or cleared caps, softer failure policy, graduation)
 * returns it to `draft` and clears the approval, so no caller can grow an approved envelope.
 */
export async function configureWorkGraphGoal(
  params: WorkGraphGoalConfigureParams,
  originator?: WorkOriginator,
): Promise<WorkGraphGoalConfigureResult> {
  const parsed = parseWorkGraphGoalCaps(params);
  if (!parsed.ok) invalidWorkGraphParams(parsed.error);
  const runtime = workGraphRuntime();
  return runtime.withMutation(async () => {
    const snapshot = runtime.requireGraph(params.graphId);
    assertMutableWorkGraph(snapshot, 'workGraph.goal.configure');
    const previous = snapshot.graph.executionPolicy;
    const expands = previous ? isWorkGraphGoalExpansion(capsOf(previous), parsed.value) : true;
    const keepsApproval = previous?.approval !== undefined && !expands;
    const now = new Date().toISOString();
    const next: WorkGraphExecutionPolicy = {
      ...parsed.value,
      state: keepsApproval ? previous!.state : 'draft',
      ...(keepsApproval ? { approval: previous!.approval } : {}),
      ...(keepsApproval && previous?.activatedAt ? { activatedAt: previous.activatedAt } : {}),
      ...(previous?.usage ? { usage: previous.usage } : {}),
      updatedAt: now,
    };
    snapshot.graph.executionPolicy = next;
    const graph = await commit(snapshot, originator);
    return {
      graph,
      policyDigest: workGraphGoalPolicyDigest(parsed.value),
      requiresApproval: next.state === 'draft',
    };
  });
}

/**
 * Explicit operator activation (ADR-051): binds the approval to the exact caps digest the
 * operator saw, requires the typed phrase, stamps the approving principal, and never runs for
 * system work or an in-session (Co-Pilot / worker) caller that claims a native session.
 */
export async function activateWorkGraphGoal(
  params: WorkGraphGoalActivateParams & { nativeSession?: unknown },
  originator?: WorkOriginator,
): Promise<WorkGraphGoalActivateResult> {
  if (params.nativeSession !== undefined)
    throw new Error('AFK goal activation must come from the operator, not an agent session');
  if (params.typedPhrase !== WORK_GRAPH_GOAL_ACTIVATION_PHRASE)
    invalidWorkGraphParams(`typedPhrase must exactly match: ${WORK_GRAPH_GOAL_ACTIVATION_PHRASE}`);
  if (originator?.kind !== 'principal')
    throw new Error('AFK goal activation requires an authenticated operator');
  const runtime = workGraphRuntime();
  return runtime.withMutation(async () => {
    const snapshot = runtime.requireGraph(params.graphId);
    assertMutableWorkGraph(snapshot, 'workGraph.goal.activate');
    const policy = snapshot.graph.executionPolicy;
    if (!policy) throw new Error('Configure an AFK goal before activating it');
    if (policy.state === 'active') return { graph: runtime.project(snapshot) };
    if (policy.state === 'exhausted')
      throw new Error('This AFK goal reached its cap; configure a new goal to continue');
    const digest = workGraphGoalPolicyDigest(capsOf(policy));
    if (params.policyDigest !== digest)
      throw new Error('AFK goal changed since it was shown; review the current caps and retry');
    const now = new Date().toISOString();
    snapshot.graph.executionPolicy = {
      ...policy,
      state: 'active',
      approval: {
        approvedByPrincipalId: originator.principalId,
        ...(originator.principalGeneration
          ? { approvedByPrincipalGeneration: originator.principalGeneration }
          : {}),
        approvedAt: now,
        policyDigest: digest,
      },
      activatedAt: policy.activatedAt ?? now,
      updatedAt: now,
    };
    delete snapshot.graph.executionPolicy.exhaustedReason;
    return { graph: await commit(snapshot, originator) };
  });
}

/** `workGraph.pause` also pauses an active goal; resuming needs a fresh `goal.activate`. */
export function pauseWorkGraphGoal(snapshot: WorkGraphRecord, now: string): void {
  const policy = snapshot.graph.executionPolicy;
  if (policy?.state !== 'active') return;
  snapshot.graph.executionPolicy = { ...policy, state: 'paused', updatedAt: now };
}

/** A run that currently occupies a slot: parked (slot freed) and detached CI watch do not. */
function holdsSlot(run: Run): boolean {
  if (isTerminalRunStatus(run.status) || run.detachedCiWatch) return false;
  return !(run.park?.slotFreedAt && !run.park.slotReboundAt);
}

function runSpendUsd(run: Run): number {
  // Recorded receipts plus live provisional readings. Counting both can over-count briefly,
  // which only ever stops a goal early: the cap stays fail-closed.
  const recorded = (run.sessionUsage ?? []).reduce(
    (sum, usage) => sum + (recordedSessionCost(usage) ?? 0),
    0,
  );
  const live = Object.values(run.liveSessionUsage ?? {}).reduce(
    (sum, usage) => sum + (usage.costUsd ?? 0),
    0,
  );
  return recorded + live;
}

export function computeGoalUsage(
  policy: WorkGraphExecutionPolicy,
  graphId: string,
  runs: readonly Run[],
  claimedQueueRows: number,
  nowMs: number,
): WorkGraphGoalUsage {
  const since = Date.parse(policy.activatedAt ?? '');
  const goalRuns = runs.filter(
    (run) =>
      run.workGraphId === graphId &&
      (!Number.isFinite(since) || Date.parse(run.createdAt) >= since),
  );
  return {
    inFlightSlots:
      runs.filter((run) => run.workGraphId === graphId && holdsSlot(run)).length + claimedQueueRows,
    spentUsd: Math.round(goalRuns.reduce((sum, run) => sum + runSpendUsd(run), 0) * 100) / 100,
    elapsedMin: Number.isFinite(since) ? Math.max(0, (nowMs - since) / 60_000) : 0,
    observedAt: new Date(nowMs).toISOString(),
  };
}

/** Scheduler-tick refresh: records usage and stops an active goal once a cap is reached. */
export function refreshGoalUsage(
  snapshot: WorkGraphRecord,
  runs: readonly Run[],
  queue: readonly Pick<QueueItem, 'workGraphId' | 'status'>[],
  nowMs: number,
): void {
  const policy = snapshot.graph.executionPolicy;
  if (!policy || policy.state === 'draft') return;
  const claimed = queue.filter(
    (item) => item.workGraphId === snapshot.graph.id && item.status === 'dispatching',
  ).length;
  const usage = computeGoalUsage(policy, snapshot.graph.id, runs, claimed, nowMs);
  policy.usage = usage;
  if (policy.state !== 'active') return;
  const reason = workGraphGoalExhaustedReason(policy, usage);
  if (!reason) return;
  policy.state = 'exhausted';
  policy.exhaustedReason = reason;
  policy.updatedAt = usage.observedAt;
}

/**
 * Dispatch-queue admission for graph work: the reason an active, paused or exhausted goal holds
 * this row, or `undefined`. Counts slot-holding goal runs and rows already being dispatched,
 * so a 1-2 slot pool is never exceeded while parked runs free their slots (ADR-075).
 */
export function workGraphGoalQueueHold(
  item: Pick<QueueItem, 'id' | 'workGraphId'>,
  queue: readonly Pick<QueueItem, 'id' | 'workGraphId' | 'status'>[],
): string | undefined {
  if (!item.workGraphId) return undefined;
  const snapshot = loadedWorkGraphRuntime()
    ?.allGraphs()
    .find((candidate) => candidate.graph.id === item.workGraphId);
  const policy = snapshot?.graph.executionPolicy;
  if (!policy || policy.state === 'draft') return undefined;
  const claimed = queue.filter(
    (row) =>
      row.id !== item.id && row.workGraphId === item.workGraphId && row.status === 'dispatching',
  ).length;
  const usage = computeGoalUsage(policy, item.workGraphId, getAllRuns(), claimed, Date.now());
  return (
    workGraphGoalDispatchHold(policy, usage.inFlightSlots) ??
    (policy.state === 'active' ? workGraphGoalExhaustedReason(policy, usage) : undefined)
  );
}

/** Whether a goal-run's published PR graduates into 0-slot long-term monitoring (ADR-055). */
export function workGraphGoalGraduatesRun(run: Pick<Run, 'workGraphId'>): boolean {
  if (!run.workGraphId) return false;
  const policy = loadedWorkGraphRuntime()
    ?.allGraphs()
    .find((snapshot) => snapshot.graph.id === run.workGraphId)?.graph.executionPolicy;
  return policy?.state === 'active' && policy.graduateToLongTermPrMonitor === true;
}
