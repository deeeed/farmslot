/**
 * Stacked PR restack & base-retarget executor and observation bridge (ADR-077 Phase 3).
 *
 * Applies `PlannedStackedChildRestack` plans produced by `planStackedChildRestacks(...)`,
 * updating child PR bases on parent merge, recording wakeup deltas, enqueuing
 * deduplicated restore requests, and updating work-graph ledger + edge evidence.
 */

import {
  DEFAULT_BRANCH,
  type DetachedWatchDelta,
  isSchedulerAuthoritativeGraph,
  isStackedPrEdge,
  monitoredPRKey,
  parseGitHubPullUrl,
  type QueueRestoreTrigger,
  type Run,
  type StackedRestackContext,
  type WorkGraphActionLedgerEntry,
  type WorkGraphSnapshot,
} from '@farmslot/protocol';

import {
  type ObservedParentPrState,
  type PlannedStackedChildRestack,
  planStackedChildRestacks,
} from './stack-restack.js';
import type { StackRetargetResult } from './stack-retarget.js';

export interface AppliedStackedRestackResult {
  plan: PlannedStackedChildRestack;
  queueItemId?: string;
  retargetedBase?: string;
  status: 'completed' | 'failed';
  error?: string;
}

export interface StackRestackEdgePatch {
  edgeId: string;
  headSha?: string;
  mergeSha?: string;
  headBranch?: string;
  prNumber?: number;
}

export interface ApplyStackedRestacksDependencies {
  getRun(runId: string): Run | undefined;
  updateRun(runId: string, patch: Partial<Run>): Run;
  persistRun(run: Run, reason: string): Promise<void>;
  retargetPr(run: Run): Promise<StackRetargetResult>;
  enqueueRestore(params: {
    runId: string;
    project: string;
    machineId?: string;
    slotId?: string;
    trigger: QueueRestoreTrigger;
    label?: string;
    restackContext?: StackedRestackContext;
  }): Promise<{ id: string }> | { id: string };
  recordLedger(
    graphId: string,
    entry: WorkGraphActionLedgerEntry,
    edgePatch?: StackRestackEdgePatch,
  ): Promise<void>;
  emitRunUpdated?(run: Run): Promise<void> | void;
  now?: () => string;
}

export interface ParentPrObservation {
  graphId?: string;
  parentNodeId?: string;
  parentRunId?: string;
  project: string;
  prNumber: number;
  /** Canonical repo-qualified identity (e.g. `github.com/owner/repo#42`) preventing cross-repo collisions. */
  prKey?: string;
  repo?: string;
  headBranch?: string;
  headSha?: string;
  previousHeadSha?: string;
  merged: boolean;
  mergeSha?: string;
  defaultBranch?: string;
}

export interface ReconcileParentPrObservationRuntime extends ApplyStackedRestacksDependencies {
  listSnapshots(): readonly WorkGraphSnapshot[];
  allRuns(): readonly Run[];
  recordObservedParentHead?(
    graphId: string,
    parentNodeId: string,
    prNumber: number,
    headBranch: string,
    headSha?: string,
  ): Promise<void>;
}

function buildRestackContext(plan: PlannedStackedChildRestack): StackedRestackContext {
  const { childRun: _run, childIsParked: _parked, summary: _summary, ...context } = plan;
  return context;
}

function buildRestackDeltaDetails(plan: PlannedStackedChildRestack): string {
  if (plan.action === 'retarget-to-default-branch') {
    const base = plan.targetBaseBranch ?? DEFAULT_BRANCH;
    return [
      `Action: ${plan.action}`,
      `Parent PR: #${plan.parentPrNumber} (${plan.parentBranch}) merged (${plan.parentMergedSha ?? 'merged'})`,
      `Target base branch: ${base}`,
      `Rebase/restack this branch cleanly onto origin/${base} and push.`,
    ].join('\n');
  }
  return [
    `Action: ${plan.action}`,
    `Parent PR: #${plan.parentPrNumber} (${plan.parentBranch}) pushed new HEAD ${plan.parentHeadSha ?? 'unknown'}`,
    `Rebase/restack this branch onto origin/${plan.parentBranch} and push.`,
  ].join('\n');
}

function makeLedgerEntry(
  plan: PlannedStackedChildRestack,
  status: WorkGraphActionLedgerEntry['status'],
  startedAt: string,
  completedAt?: string,
  result?: string,
): WorkGraphActionLedgerEntry {
  return {
    key: plan.dedupeKey,
    graphId: plan.graphId,
    nodeId: plan.childNodeId,
    actionKind: plan.triggerKind,
    readinessVersion: plan.dedupeKey,
    status,
    startedAt,
    ...(completedAt ? { completedAt } : {}),
    ...(result ? { result } : {}),
  };
}

async function applySinglePlannedRestack(
  plan: PlannedStackedChildRestack,
  deps: ApplyStackedRestacksDependencies,
): Promise<AppliedStackedRestackResult> {
  const now = (deps.now ?? (() => new Date().toISOString()))();
  const context = buildRestackContext(plan);
  await deps.recordLedger(plan.graphId, makeLedgerEntry(plan, 'started', now));

  try {
    let retargetedBase: string | undefined;
    const latestRun = deps.getRun(plan.childRun.id) ?? plan.childRun;
    if (plan.action === 'retarget-to-default-branch') {
      const retarget = await deps.retargetPr(latestRun);
      retargetedBase = retarget.base;
      if (latestRun.stack) {
        const updatedStackRun = deps.updateRun(latestRun.id, {
          stack: {
            ...latestRun.stack,
            retargetedTo: retarget.base,
            ...(plan.parentMergedSha ? { upstreamMergeSha: plan.parentMergedSha } : {}),
            upstreamMergedAt: latestRun.stack.upstreamMergedAt ?? now,
          },
        });
        await deps.persistRun(updatedStackRun, 'stack-retarget-base');
      }
    }

    const runBeforeQueue = deps.getRun(plan.childRun.id) ?? latestRun;
    const delta: DetachedWatchDelta = {
      kind: plan.triggerKind,
      summary: plan.summary,
      detectedAt: now,
      details: buildRestackDeltaDetails(plan),
      restackContext: context,
    };
    const queued = await deps.enqueueRestore({
      runId: runBeforeQueue.id,
      project: runBeforeQueue.project,
      machineId: runBeforeQueue.park?.machine,
      slotId: runBeforeQueue.park?.slotId ?? runBeforeQueue.slotId ?? undefined,
      trigger: plan.triggerKind,
      label: plan.summary,
      restackContext: context,
    });

    const parkPatch =
      runBeforeQueue.park?.phase === 'parked'
        ? {
            detachedCiWatch: false,
            park: {
              ...runBeforeQueue.park,
              detachedCiWatch: false,
              detachedWatchDelta: delta,
              restorePending: true,
              restoreQueueItemId: queued.id,
              restoreTrigger: plan.triggerKind,
              updatedAt: now,
            },
          }
        : {};
    const updatedRun = deps.updateRun(runBeforeQueue.id, {
      detachedWatchDelta: delta,
      ...parkPatch,
    });
    await deps.persistRun(updatedRun, `stack-${plan.triggerKind}`);
    await deps.emitRunUpdated?.(updatedRun);

    const completedAt = (deps.now ?? (() => new Date().toISOString()))();
    const resultText = retargetedBase
      ? `retargeted:${retargetedBase};queued:${queued.id}`
      : `restack-queued:${queued.id}`;
    await deps.recordLedger(
      plan.graphId,
      makeLedgerEntry(plan, 'completed', now, completedAt, resultText),
      {
        edgeId: plan.edgeId,
        headBranch: plan.parentBranch,
        prNumber: plan.parentPrNumber,
        ...(plan.parentHeadSha ? { headSha: plan.parentHeadSha } : {}),
        ...(plan.parentMergedSha ? { mergeSha: plan.parentMergedSha } : {}),
      },
    );
    return { plan, queueItemId: queued.id, retargetedBase, status: 'completed' };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const failedAt = (deps.now ?? (() => new Date().toISOString()))();
    await deps.recordLedger(plan.graphId, makeLedgerEntry(plan, 'failed', now, failedAt, message));
    return { plan, status: 'failed', error: message };
  }
}

/**
 * Execute planned stacked-child restack / retarget actions with full ledger
 * recording, PR retargeting, wakeup delta persistence, and restore queueing.
 */
export async function applyStackedChildRestacks(
  plans: readonly PlannedStackedChildRestack[],
  deps: ApplyStackedRestacksDependencies,
): Promise<AppliedStackedRestackResult[]> {
  const results: AppliedStackedRestackResult[] = [];
  for (const plan of plans) {
    results.push(await applySinglePlannedRestack(plan, deps));
  }
  return results;
}

function runExplicitPRReposAndKeys(run: Run): { keys: string[]; repos: string[] } {
  const keys = new Set<string>();
  const repos = new Set<string>();
  const add = (host: string, repo: string, number: number) => {
    keys.add(monitoredPRKey({ host, repo, number }));
    repos.add(repo.toLowerCase());
  };
  for (const pub of run.prPublications ?? []) add(pub.pr.host, pub.pr.repo, pub.pr.number);
  if (run.prWork?.pr) add(run.prWork.pr.host, run.prWork.pr.repo, run.prWork.pr.number);
  if (run.park?.detachedCiRepo && run.park.detachedCiPrNumber)
    add('github.com', run.park.detachedCiRepo, run.park.detachedCiPrNumber);
  for (const link of run.links ?? []) {
    const parsed = parseGitHubPullUrl(link.url);
    if (parsed) add('github.com', parsed.repo, parsed.number);
  }
  return { keys: [...keys], repos: [...repos] };
}

function runMatchesObservationRepo(run: Run, observation: ParentPrObservation): boolean {
  if (!observation.prKey && !observation.repo) return true;
  const { keys, repos } = runExplicitPRReposAndKeys(run);
  if (observation.prKey && keys.length > 0) return keys.includes(observation.prKey.toLowerCase());
  if (observation.repo && repos.length > 0) return repos.includes(observation.repo.toLowerCase());
  return true;
}

function nodeConflictsWithObservationRepo(
  node: WorkGraphSnapshot['nodes'][number],
  observation: ParentPrObservation,
  runs: readonly Run[],
): boolean {
  if (!observation.prKey && !observation.repo) return false;
  if (node.reference?.kind === 'github-pr' && node.reference.ref && observation.repo) {
    const [refRepo] = node.reference.ref.split('#');
    if (
      refRepo &&
      refRepo.includes('/') &&
      refRepo.toLowerCase() !== observation.repo.toLowerCase()
    )
      return true;
  }
  const linked = runs.filter(
    (run) =>
      run.id === node.latestRunId ||
      (node.currentFamilyId &&
        (run.id === node.currentFamilyId || run.familyId === node.currentFamilyId)),
  );
  return linked.length > 0 && linked.every((run) => !runMatchesObservationRepo(run, observation));
}

function matchingParentNodeIds(
  snapshot: WorkGraphSnapshot,
  observation: ParentPrObservation,
  runs: readonly Run[],
): string[] {
  if (observation.parentNodeId) {
    return snapshot.nodes.some((node) => node.id === observation.parentNodeId)
      ? [observation.parentNodeId]
      : [];
  }
  const parentRun = observation.parentRunId
    ? runs.find((run) => run.id === observation.parentRunId)
    : undefined;
  const matched = new Set<string>();
  for (const edge of snapshot.edges) {
    if (!isStackedPrEdge(edge)) continue;
    const node = snapshot.nodes.find((candidate) => candidate.id === edge.fromNodeId);
    if (!node) continue;
    if (nodeConflictsWithObservationRepo(node, observation, runs)) continue;
    const byNodeLink =
      parentRun &&
      runMatchesObservationRepo(parentRun, observation) &&
      ((parentRun.workGraphId === snapshot.graph.id && parentRun.workNodeId === node.id) ||
        node.latestRunId === parentRun.id ||
        node.currentFamilyId === parentRun.familyId ||
        node.currentFamilyId === parentRun.id);
    const byEvidence = edge.evidence?.prNumber === observation.prNumber;
    const byFamilyPr =
      Boolean(node.currentFamilyId || node.latestRunId) &&
      runs.some(
        (run) =>
          run.project === observation.project &&
          run.prNumber === observation.prNumber &&
          runMatchesObservationRepo(run, observation) &&
          (run.id === node.latestRunId ||
            run.id === node.currentFamilyId ||
            run.familyId === node.currentFamilyId),
      );
    if (byNodeLink || byEvidence || byFamilyPr) matched.add(node.id);
  }
  return [...matched];
}

/**
 * Reconcile a parent PR observation (from detached CI watch or work-graph tick)
 * against loaded work graphs and execute any planned stacked child restacks.
 */
export async function reconcileParentPrObservation(
  observation: ParentPrObservation,
  runtime: ReconcileParentPrObservationRuntime,
): Promise<AppliedStackedRestackResult[]> {
  const runs = runtime.allRuns();
  const candidates = runtime.listSnapshots().filter((snapshot) => {
    if (observation.graphId) return snapshot.graph.id === observation.graphId;
    return (
      snapshot.graph.project === observation.project &&
      (isSchedulerAuthoritativeGraph(snapshot.graph.status) ||
        snapshot.graph.status === 'needs-attention')
    );
  });

  const results: AppliedStackedRestackResult[] = [];
  for (const snapshot of candidates) {
    const parentNodeIds = matchingParentNodeIds(snapshot, observation, runs);
    if (parentNodeIds.length === 0) continue;
    const observedParents: ObservedParentPrState[] = [];
    for (const parentNodeId of parentNodeIds) {
      const sampleEdge = snapshot.edges.find(
        (edge) => edge.fromNodeId === parentNodeId && isStackedPrEdge(edge),
      );
      const parentBranch =
        observation.headBranch?.trim() ||
        sampleEdge?.evidence?.headBranch?.trim() ||
        runs.find(
          (run) => run.project === observation.project && run.prNumber === observation.prNumber,
        )?.branch ||
        '';
      if (!parentBranch) continue;
      observedParents.push({
        parentNodeId,
        parentPrNumber: observation.prNumber,
        parentBranch,
        ...(observation.headSha ? { parentHeadSha: observation.headSha } : {}),
        ...(observation.previousHeadSha
          ? { previousParentHeadSha: observation.previousHeadSha }
          : {}),
        merged: observation.merged,
        ...(observation.mergeSha ? { parentMergedSha: observation.mergeSha } : {}),
        ...(observation.defaultBranch ? { defaultBranch: observation.defaultBranch } : {}),
      });
    }
    if (observedParents.length === 0) continue;

    const effectiveSnapshot = observation.merged
      ? {
          ...snapshot,
          edges: snapshot.edges.filter(
            (edge) =>
              !snapshot.edges.some(
                (other) =>
                  other.fromNodeId === edge.fromNodeId &&
                  other.toNodeId === edge.toNodeId &&
                  other.blocks === 'completion' &&
                  other.unlock.kind === 'rebase-onto' &&
                  other.condition.kind === 'merged',
              ),
          ),
        }
      : snapshot;

    const plans = planStackedChildRestacks({
      snapshot: effectiveSnapshot,
      runs,
      observedParents,
      defaultBranch: observation.defaultBranch,
    });
    if (plans.length > 0) {
      const applied = await applyStackedChildRestacks(plans, runtime);
      results.push(...applied);
    } else if (!observation.merged && observation.headSha && runtime.recordObservedParentHead) {
      for (const observed of observedParents) {
        await runtime.recordObservedParentHead(
          snapshot.graph.id,
          observed.parentNodeId,
          observed.parentPrNumber,
          observed.parentBranch,
          observed.parentHeadSha,
        );
      }
    }
  }
  return results;
}

export async function observeAndReconcileStackedParentPr(
  job: {
    graphId: string;
    nodeId: string;
    runId: string;
    project?: string;
    prNumber?: number;
    parentBranch?: string;
  },
  observePr: (
    project: string,
    prNumber: number,
  ) => Promise<{
    merged: boolean;
    headRef: string;
    headSha?: string;
    mergeSha?: string;
    mergedAt?: string;
    baseRef?: string;
  }>,
  runtime: ReconcileParentPrObservationRuntime,
): Promise<AppliedStackedRestackResult[]> {
  if (!job.project || !job.prNumber) return [];
  let pr: Awaited<ReturnType<typeof observePr>>;
  try {
    pr = await observePr(job.project, job.prNumber);
  } catch (err) {
    console.error(
      `[work-graph] reading stacked parent PR #${job.prNumber} failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return [];
  }
  if (pr.merged) {
    const mergedAt = pr.mergedAt ?? new Date().toISOString();
    for (const upstream of runtime.allRuns()) {
      if (upstream.project !== job.project || upstream.prNumber !== job.prNumber) continue;
      if (upstream.prState === 'MERGED' && upstream.mergedAt) continue;
      await runtime.persistRun(
        runtime.updateRun(upstream.id, { prState: 'MERGED', mergedAt }),
        'stack parent merge observed',
      );
    }
  }
  return reconcileParentPrObservation(
    {
      graphId: job.graphId,
      parentNodeId: job.nodeId,
      parentRunId: job.runId,
      project: job.project,
      prNumber: job.prNumber,
      headBranch: pr.headRef || job.parentBranch,
      headSha: pr.headSha,
      merged: pr.merged,
      mergeSha: pr.mergeSha,
      defaultBranch: pr.baseRef,
    },
    runtime,
  );
}
