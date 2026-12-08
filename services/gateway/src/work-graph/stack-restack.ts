/**
 * Pure stacked PR restack & base-retarget planner (ADR-077 Phase 3).
 *
 * When a parent PR in a `stacked-pr` / `inheritBranchBase: true` edge:
 *   1. Pushes a new head SHA while a child already has an open/parked PR or running
 *      branch based on an older parent SHA -> plans a deduplicated `restack`
 *      (`action: 'rebase-onto-parent'`) restore request per `(childNodeId, parentHeadSha)`.
 *   2. Merges into its base branch (`main`) while a child PR still targets the parent's
 *      branch -> plans a deduplicated `retarget-base`
 *      (`action: 'retarget-to-default-branch'`) action per `(childNodeId, parentMergedSha)`
 *      that retargets the child PR's base branch to `main` and queues a clean restack.
 */

import {
  DEFAULT_BRANCH,
  isStackedPrEdge,
  isTerminalRunStatus,
  type Run,
  type StackedRestackContext,
  type WorkEdge,
  type WorkGraphActionLedgerEntry,
  type WorkGraphSnapshot,
  type WorkNode,
} from '@farmslot/protocol';

export interface ObservedParentPrState {
  parentNodeId: string;
  parentPrNumber: number;
  parentBranch: string;
  /** Latest observed head SHA of the parent PR (used for head-advance detection). */
  parentHeadSha?: string;
  /** Prior head SHA observed for the parent PR before this update, when known. */
  previousParentHeadSha?: string;
  /** True when the parent PR has merged into its default/base branch. */
  merged: boolean;
  /** Merge commit SHA (or fallback SHA) once merged, used for deduplication. */
  parentMergedSha?: string;
  /** Default/base branch the parent merged into (defaults to `'main'`). */
  defaultBranch?: string;
}

export interface PlanStackedChildRestacksInput {
  snapshot: Pick<WorkGraphSnapshot, 'graph' | 'nodes' | 'edges' | 'ledger'>;
  runs: readonly Run[];
  observedParents: readonly ObservedParentPrState[];
  /** Optional additional deduplication keys already handled outside `snapshot.ledger`. */
  recordedDedupeKeys?: ReadonlySet<string>;
  /** Fallback default branch name when `observedParent.defaultBranch` is omitted. */
  defaultBranch?: string;
}

export interface PlannedStackedChildRestack extends StackedRestackContext {
  childRun: Run;
  /** True when the child run is parked with a freed slot awaiting restore. */
  childIsParked: boolean;
  /** Human-readable summary for the restore queue entry and wakeup delta. */
  summary: string;
}

export interface StackedParentObserveTarget {
  graphId: string;
  parentNodeId: string;
  parentRunId: string;
  project: string;
  prNumber: number;
  parentBranch: string;
  key: string;
}

export function stackRestackDedupeKey(childNodeId: string, parentHeadSha: string): string {
  return `restack:${childNodeId}:${parentHeadSha.trim()}`;
}

export function stackRetargetDedupeKey(childNodeId: string, parentMergedSha: string): string {
  return `retarget-base:${childNodeId}:${parentMergedSha.trim()}`;
}

function isDedupeKeyRecorded(
  graphId: string,
  ledger: readonly WorkGraphActionLedgerEntry[],
  dedupeKey: string,
  extra?: ReadonlySet<string>,
): boolean {
  if (extra?.has(dedupeKey)) return true;
  const scoped = `${graphId}:${dedupeKey}`;
  return ledger.some(
    (entry) =>
      (entry.key === dedupeKey || entry.key === scoped) &&
      (entry.status === 'started' || entry.status === 'completed'),
  );
}

function resolveChildRun(node: WorkNode, runs: readonly Run[]): Run | undefined {
  if (node.latestRunId) {
    const direct = runs.find((run) => run.id === node.latestRunId);
    if (direct) return direct;
  }
  const familyId = node.currentFamilyId;
  if (!familyId) return undefined;
  return runs
    .filter((run) => run.familyId === familyId || run.id === familyId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
}

function isChildRunParked(run: Run): boolean {
  return run.park?.phase === 'parked' && run.park.slotDisposition === 'freed';
}

function isChildEligibleForStackMaintenance(
  childNode: WorkNode,
  childRun: Run | undefined,
  parentNodeId: string,
  parentPrNumber: number,
): childRun is Run {
  if (childNode.kind !== 'backlog' || childNode.status === 'skipped') return false;
  if (!childRun || childRun.archivedAt) return false;
  if (childRun.status === 'cancelled') return false;
  if (childRun.prState === 'MERGED' || Boolean(childRun.mergedAt)) return false;
  if (childRun.prState === 'CLOSED') return false;
  if (childRun.stack) {
    if (childRun.stack.upstreamNodeId !== parentNodeId) return false;
    if (childRun.stack.upstreamPrNumber !== parentPrNumber) return false;
  }
  return true;
}

function hasActiveOrOpenChildWork(run: Run): boolean {
  const hasOpenPr = Boolean(
    run.prNumber && run.prNumber > 0 && run.prState !== 'MERGED' && run.prState !== 'CLOSED',
  );
  const hasParkedBranch = Boolean(
    run.park?.phase === 'parked' && (run.park.preservedWorkspace?.branch || run.branch),
  );
  const hasRunningBranch = Boolean(!isTerminalRunStatus(run.status) && run.branch);
  return hasOpenPr || hasParkedBranch || hasRunningBranch;
}

function planMergeRetargetForEdge(
  graphId: string,
  edge: WorkEdge,
  childNode: WorkNode,
  childRun: Run,
  observed: ObservedParentPrState,
  defaultBranch: string,
  ledger: readonly WorkGraphActionLedgerEntry[],
  seen: Set<string>,
  recordedDedupeKeys?: ReadonlySet<string>,
): PlannedStackedChildRestack | null {
  if (!hasActiveOrOpenChildWork(childRun)) return null;
  const targetBaseBranch = observed.defaultBranch?.trim() || defaultBranch;
  const currentBase = childRun.stack?.retargetedTo ?? childRun.stack?.baseBranch;
  if (currentBase === targetBaseBranch) return null;
  if (
    childRun.stack?.baseBranch &&
    childRun.stack.baseBranch !== observed.parentBranch &&
    !childRun.stack.retargetedTo
  ) {
    return null;
  }
  const parentMergedSha =
    observed.parentMergedSha?.trim() ||
    observed.parentHeadSha?.trim() ||
    `merged-pr-${observed.parentPrNumber}`;
  const dedupeKey = stackRetargetDedupeKey(childNode.id, parentMergedSha);
  if (seen.has(dedupeKey) || isDedupeKeyRecorded(graphId, ledger, dedupeKey, recordedDedupeKeys)) {
    return null;
  }
  seen.add(dedupeKey);
  const shortSha = parentMergedSha.slice(0, 12);
  const prSuffix = childRun.prNumber ? ` (PR #${childRun.prNumber})` : '';
  return {
    graphId,
    edgeId: edge.id,
    parentNodeId: observed.parentNodeId,
    childNodeId: childNode.id,
    childRunId: childRun.id,
    parentPrNumber: observed.parentPrNumber,
    parentBranch: observed.parentBranch,
    parentMergedSha,
    targetBaseBranch,
    action: 'retarget-to-default-branch',
    triggerKind: 'retarget-base',
    dedupeKey,
    childRun,
    childIsParked: isChildRunParked(childRun),
    summary: `Retarget ${childRun.ticketOrPr}${prSuffix} onto ${targetBaseBranch} after parent PR #${observed.parentPrNumber} merged (${shortSha})`,
  };
}

function planHeadAdvanceRestackForEdge(
  graphId: string,
  edge: WorkEdge,
  childNode: WorkNode,
  childRun: Run,
  observed: ObservedParentPrState,
  ledger: readonly WorkGraphActionLedgerEntry[],
  seen: Set<string>,
  recordedDedupeKeys?: ReadonlySet<string>,
): PlannedStackedChildRestack | null {
  const parentHeadSha = observed.parentHeadSha?.trim();
  if (!parentHeadSha || !hasActiveOrOpenChildWork(childRun)) return null;
  if (childRun.stack?.retargetedTo) return null;
  const knownBaseSha =
    childRun.stack?.resolvedSha?.trim() ||
    edge.evidence?.headSha?.trim() ||
    observed.previousParentHeadSha?.trim();
  if (!knownBaseSha || knownBaseSha === parentHeadSha) return null;
  const dedupeKey = stackRestackDedupeKey(childNode.id, parentHeadSha);
  if (seen.has(dedupeKey) || isDedupeKeyRecorded(graphId, ledger, dedupeKey, recordedDedupeKeys)) {
    return null;
  }
  seen.add(dedupeKey);
  const shortSha = parentHeadSha.slice(0, 12);
  const prSuffix = childRun.prNumber ? ` (PR #${childRun.prNumber})` : '';
  return {
    graphId,
    edgeId: edge.id,
    parentNodeId: observed.parentNodeId,
    childNodeId: childNode.id,
    childRunId: childRun.id,
    parentPrNumber: observed.parentPrNumber,
    parentBranch: observed.parentBranch,
    parentHeadSha,
    action: 'rebase-onto-parent',
    triggerKind: 'restack',
    dedupeKey,
    childRun,
    childIsParked: isChildRunParked(childRun),
    summary: `Restack ${childRun.ticketOrPr}${prSuffix} onto updated parent PR #${observed.parentPrNumber} (${observed.parentBranch} @ ${shortSha})`,
  };
}

/**
 * Pure planner: given a work graph snapshot, current runs, and observed parent PR
 * states (head SHA updates or merges), returns the deduplicated list of stacked
 * child restack / base-retarget actions to execute.
 */
export function planStackedChildRestacks(
  input: PlanStackedChildRestacksInput,
): PlannedStackedChildRestack[] {
  const { snapshot, runs, observedParents, recordedDedupeKeys } = input;
  const defaultBranch = input.defaultBranch?.trim() || DEFAULT_BRANCH;
  const parentByNodeId = new Map<string, ObservedParentPrState>();
  for (const observed of observedParents) {
    parentByNodeId.set(observed.parentNodeId, observed);
  }
  const nodeById = new Map<string, WorkNode>();
  for (const node of snapshot.nodes) nodeById.set(node.id, node);

  const planned: PlannedStackedChildRestack[] = [];
  const seen = new Set<string>();

  for (const edge of snapshot.edges) {
    if (!isStackedPrEdge(edge)) continue;
    const observed = parentByNodeId.get(edge.fromNodeId);
    if (!observed) continue;
    const childNode = nodeById.get(edge.toNodeId);
    if (!childNode) continue;
    const childRun = resolveChildRun(childNode, runs);
    if (
      !isChildEligibleForStackMaintenance(
        childNode,
        childRun,
        observed.parentNodeId,
        observed.parentPrNumber,
      )
    ) {
      continue;
    }

    const action = observed.merged
      ? planMergeRetargetForEdge(
          snapshot.graph.id,
          edge,
          childNode,
          childRun,
          observed,
          defaultBranch,
          snapshot.ledger,
          seen,
          recordedDedupeKeys,
        )
      : planHeadAdvanceRestackForEdge(
          snapshot.graph.id,
          edge,
          childNode,
          childRun,
          observed,
          snapshot.ledger,
          seen,
          recordedDedupeKeys,
        );
    if (action) planned.push(action);
  }

  return planned;
}

/**
 * Find stacked parent nodes that have an active/open child and need GitHub
 * observation (head SHA advance or merge) during a reconciliation tick.
 */
export function collectStackedParentObserveTargets(
  snapshot: Pick<WorkGraphSnapshot, 'graph' | 'nodes' | 'edges'>,
  runs: readonly Run[],
  publishedPrForNode: (
    node: WorkNode,
    allRuns: readonly Run[],
  ) => { run: Run & { prNumber: number; branch: string }; merged: boolean } | undefined,
  inFlightKeys: ReadonlySet<string>,
): StackedParentObserveTarget[] {
  const targets: StackedParentObserveTarget[] = [];
  const seenKeys = new Set<string>();

  for (const edge of snapshot.edges) {
    if (!isStackedPrEdge(edge)) continue;
    const parentNode = snapshot.nodes.find((node) => node.id === edge.fromNodeId);
    const childNode = snapshot.nodes.find((node) => node.id === edge.toNodeId);
    if (!parentNode || !childNode) continue;
    const published = publishedPrForNode(parentNode, runs);
    if (!published) continue;
    const childRun = resolveChildRun(childNode, runs);
    if (
      !isChildEligibleForStackMaintenance(
        childNode,
        childRun,
        parentNode.id,
        published.run.prNumber,
      ) ||
      !hasActiveOrOpenChildWork(childRun)
    ) {
      continue;
    }
    const key = `${snapshot.graph.id}:${parentNode.id}:observe-stack-parent:${published.run.prNumber}`;
    if (inFlightKeys.has(key) || seenKeys.has(key)) continue;
    seenKeys.add(key);
    targets.push({
      graphId: snapshot.graph.id,
      parentNodeId: parentNode.id,
      parentRunId: published.run.id,
      project: published.run.project,
      prNumber: published.run.prNumber,
      parentBranch: published.run.branch,
      key,
    });
  }

  return targets;
}

export interface StackObserveJobInput {
  kind: 'observe-stack-parent';
  graphId: string;
  nodeId: string;
  runId: string;
  project: string;
  prNumber: number;
  parentBranch: string;
  key: string;
}

export function appendStackedParentObserveJobs(
  snapshot: Pick<WorkGraphSnapshot, 'graph' | 'nodes' | 'edges'>,
  runs: readonly Run[],
  publishedPrForNode: (
    node: WorkNode,
    allRuns: readonly Run[],
  ) => { run: Run & { prNumber: number; branch: string }; merged: boolean } | undefined,
  inFlightKeys: ReadonlySet<string>,
  retargets: Array<{ graphId: string; prNumber?: number; key: string }>,
  pushJob: (job: StackObserveJobInput) => void,
  observeExternal: boolean,
): void {
  if (!observeExternal) return;
  for (const target of collectStackedParentObserveTargets(
    snapshot,
    runs,
    publishedPrForNode,
    inFlightKeys,
  )) {
    const alreadyObserved = retargets.some(
      (candidate) =>
        candidate.key === target.key ||
        (candidate.graphId === target.graphId && candidate.prNumber === target.prNumber),
    );
    if (!alreadyObserved) {
      pushJob({
        kind: 'observe-stack-parent',
        graphId: target.graphId,
        nodeId: target.parentNodeId,
        runId: target.parentRunId,
        project: target.project,
        prNumber: target.prNumber,
        parentBranch: target.parentBranch,
        key: target.key,
      });
    }
  }
}
