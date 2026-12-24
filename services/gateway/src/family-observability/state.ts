import {
  hasUnsettledRunExecution,
  isActiveListRun,
  isSuccessfulRun,
  type PrincipalRef,
  type PRStatus,
  type Run,
} from '@farmslot/protocol';

import { runPrincipalOwner } from '../security/work-originator.js';

export interface FamilyStateSummary {
  familyId: string;
  familyRootTicketOrPr: string;
  familyRunCount: number;
  activeRunCount: number;
  latestRunId: string;
  latestPrNumber: number | null;
  workflowState: 'active' | 'complete' | 'failed' | 'unjudged';
  ownedPrFamily: boolean;
}

function familyKey(run: Pick<Run, 'id' | 'familyId'>): string {
  return run.familyId || run.id;
}

export function sortRunsByFreshness(runs: Run[]): Run[] {
  return [...runs].sort((a, b) => {
    if (b.updatedAt !== a.updatedAt) return b.updatedAt.localeCompare(a.updatedAt);
    return b.createdAt.localeCompare(a.createdAt);
  });
}

export function buildLatestRunByPrNumber(runs: Run[]): Map<number, Run> {
  const latestByPr = new Map<number, Run>();
  for (const run of sortRunsByFreshness(runs)) {
    if (run.prNumber == null || latestByPr.has(run.prNumber)) continue;
    latestByPr.set(run.prNumber, run);
  }
  return latestByPr;
}

export function buildFamilyStateSummary(familyRuns: Run[]): FamilyStateSummary | null {
  if (familyRuns.length === 0) return null;
  const orderedRuns = sortRunsByFreshness(familyRuns);
  const latestRun = orderedRuns[0];
  // "Owned" PR families are those rooted in Farmslot-created work or explicit follow-ups.
  // Standalone review-pr runs against an external PR should remain outside the owned-family
  // merge projection until they have real lineage or a root bug/dev family behind them.
  const ownedPrFamily =
    orderedRuns.some((run) => run.parentRunId) ||
    orderedRuns.some((run) => run.flowType === 'fix-bug' || run.flowType === 'dev') ||
    (latestRun.prNumber != null &&
      (latestRun.familyRootTicketOrPr ?? latestRun.ticketOrPr) !== latestRun.ticketOrPr);
  return {
    familyId: familyKey(latestRun),
    familyRootTicketOrPr: latestRun.familyRootTicketOrPr ?? latestRun.ticketOrPr,
    familyRunCount: orderedRuns.length,
    activeRunCount: orderedRuns.filter(isActiveListRun).length,
    latestRunId: latestRun.id,
    latestPrNumber: latestRun.prNumber ?? null,
    // Any success wins. Closing partial execution is not success.
    // A later failed retry does not invalidate earlier
    // success — the merged PR / delivered fix is the outcome that matters.
    workflowState: orderedRuns.some(hasUnsettledRunExecution)
      ? 'active'
      : orderedRuns.some(isSuccessfulRun)
        ? 'complete'
        : orderedRuns.every((run) => run.metrics.outcome === 'unjudged')
          ? 'unjudged'
          : 'failed',
    ownedPrFamily,
  };
}

export function findFamilyStateSummaryForPR(
  runs: Run[],
  params: { prNumber: number; project?: string | null },
): FamilyStateSummary | null {
  const candidateRuns = runs.filter(
    (run) =>
      run.prNumber === params.prNumber && (!params.project || run.project === params.project),
  );
  if (candidateRuns.length === 0) return null;
  const latestRun = sortRunsByFreshness(candidateRuns)[0];
  const familyRuns = runs.filter((run) => familyKey(run) === familyKey(latestRun));
  return buildFamilyStateSummary(familyRuns);
}

interface RunPeopleIndex {
  /** The first run of each project's family. */
  roots: Map<string, Run>;
  /** Whose request was accepted, per project and PR. */
  requesters: Map<string, Map<string, PrincipalRef>>;
}

/** One pass per run list: a board refresh asks about every PR with the same list. */
const peopleIndexes = new WeakMap<Run[], RunPeopleIndex>();

const indexKey = (project: string, id: string | number) => JSON.stringify([project, id]);

function indexRunPeople(runs: Run[]): RunPeopleIndex {
  const known = peopleIndexes.get(runs);
  if (known) return known;
  const index: RunPeopleIndex = { roots: new Map(), requesters: new Map() };
  for (const run of runs) {
    const family = indexKey(run.project, familyKey(run));
    const root = index.roots.get(family);
    if (!root || run.createdAt < root.createdAt) index.roots.set(family, run);
    const requesters = (run.prWork?.requestedBy ?? []).map(({ principalId, generation }) => ({
      principalId,
      generation,
    }));
    if (run.requestedByPrincipalId)
      requesters.push({
        principalId: run.requestedByPrincipalId,
        generation: run.requestedByPrincipalGeneration ?? 0,
      });
    if (run.prNumber == null || !requesters.length) continue;
    const pr = indexKey(run.project, run.prNumber);
    const people = index.requesters.get(pr) ?? new Map<string, PrincipalRef>();
    for (const requester of requesters)
      people.set(`${requester.principalId}:${requester.generation}`, requester);
    index.requesters.set(pr, people);
  }
  peopleIndexes.set(runs, index);
  return index;
}

/** The people behind a PR's runs: who created its family's root, and whose request was accepted. */
function familyPeople(
  runs: Run[],
  params: { prNumber: number; project: string; familyId?: string },
): { familyCreatedBy?: PrincipalRef; familyRequestedBy?: PrincipalRef[] } {
  const index = indexRunPeople(runs);
  const root =
    params.familyId === undefined
      ? undefined
      : index.roots.get(indexKey(params.project, params.familyId));
  const requesters = index.requesters.get(indexKey(params.project, params.prNumber));
  const owner = root && runPrincipalOwner(root);
  return {
    ...(owner
      ? { familyCreatedBy: { principalId: owner.ownerId, generation: owner.ownerGeneration ?? 0 } }
      : {}),
    ...(requesters ? { familyRequestedBy: [...requesters.values()] } : {}),
  };
}

/** The run-family fields of one PR's status. Only a family farmslot owns has a merge projection. */
export function prFamilyStatus(
  runs: Run[],
  owned: FamilyStateSummary | null,
  params: { prNumber: number; project: string },
) {
  return {
    ownedFamily: Boolean(owned),
    familyId: owned?.familyId ?? null,
    familyRootTicketOrPr: owned?.familyRootTicketOrPr ?? null,
    ...familyPeople(runs, { ...params, familyId: owned?.familyId }),
    familyRunCount: owned?.familyRunCount,
    activeFamilyRunCount: owned?.activeRunCount,
    workflowState: owned?.workflowState,
    latestRunId: owned?.latestRunId ?? null,
  } satisfies Partial<PRStatus>;
}

const ROOT_FLOW_TYPES = new Set<Run['flowType']>(['fix-bug', 'dev']);

/**
 * Find the best parent run for a follow-up flow (review-pr / pr-complete /
 * update-branch) when the caller didn't specify `parentRunId` explicitly.
 *
 * Used by runCreate to auto-link a freshly dispatched pr-complete back to the
 * original fix-bug/dev run on the same PR/ticket so materializeInheritedContext
 * can copy artifacts (recipe.json in particular). Without this, every
 * UI-dispatched pr-complete starts a new family with no recipe inheritance.
 *
 * Strategy: prefer the most recent root-flow run (fix-bug/dev) that produced a
 * taskFile and shares ticketOrPr, prNumber, or the resolved PR head branch with
 * the new follow-up. Branch-only matches are limited to root flows to avoid
 * linking standalone PR re-entry to an unrelated follow-up that happened to reuse
 * a branch name. Falls back to ANY run with matching ticket/PR + taskFile if no root match.
 * Returns null if no candidate exists — caller proceeds with no parent (the
 * pre-F6 behavior) so we never break standalone follow-up dispatches.
 */
export function findFollowUpParentRun(
  runs: Run[],
  params: {
    ticketOrPr: string;
    prNumber?: number | null;
    branch?: string | null;
    project?: string | null;
  },
): Run | null {
  const matchesTarget = (run: Run): boolean => {
    if (params.project && run.project !== params.project) return false;
    if (run.ticketOrPr === params.ticketOrPr) return true;
    if (params.prNumber != null && run.prNumber === params.prNumber) return true;
    if (params.branch && run.branch === params.branch && ROOT_FLOW_TYPES.has(run.flowType))
      return true;
    return false;
  };
  const candidates = runs.filter((run) => matchesTarget(run) && Boolean(run.taskFile));
  if (candidates.length === 0) return null;
  const sorted = sortRunsByFreshness(candidates);
  const rootMatch = sorted.find((run) => ROOT_FLOW_TYPES.has(run.flowType));
  return rootMatch ?? sorted[0];
}
