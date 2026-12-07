import {
  type AgentContext,
  type AgentContextStatus,
  agentContextStatusFromRunStatus,
  agentContextTaskFile,
  agentRoleLabel,
  contextIdFor,
  FLOW_STEPS,
  type FlowType,
  parseGitHubPullUrl,
  pipelineStepsForRun,
  primaryRoleForFlow,
  type Run,
  type RunCreateParams,
  type RunLane,
  type RunStep,
  type RunStepStatus,
  signalFileForTask,
} from '@farmslot/protocol';

// ADR-023 shipped 2026-04-20. Runs persisted before this date have no
// safetyTier field and were executed under the pre-refactor hardcoded
// --dangerously-* posture. Load-time backfill preserves that posture so
// relaunch paths (review, ci-monitor) don't silently demote legacy
// runs to `sandboxed` and stall on approval prompts after an upgrade.
export const SAFETY_TIER_EPOCH_ISO = '2026-04-20T00:00:00Z';
const SAFETY_TIER_EPOCH = Date.parse(SAFETY_TIER_EPOCH_ISO);

/**
 * Returns the backfilled safety tier for a legacy run, or null if no
 * backfill applies. Pure helper — a run is "legacy" when it was created
 * before ADR-023 shipped AND has no safetyTier persisted. Post-epoch runs
 * may legitimately have `safetyTier: undefined` while in flight (FIND_SLOT
 * pins it later), so they are left alone.
 */
export function backfillLegacySafetyTier(
  run: Pick<Run, 'safetyTier' | 'createdAt'>,
): 'dangerous' | null {
  if (run.safetyTier !== undefined) return null;
  const createdAtMs = Date.parse(run.createdAt ?? '');
  if (!Number.isFinite(createdAtMs)) return null;
  if (createdAtMs >= SAFETY_TIER_EPOCH) return null;
  return 'dangerous';
}

export function resolveRunLane(
  mode?: RunCreateParams['mode'],
  lane?: RunCreateParams['lane'],
): RunLane {
  if (lane) return lane;
  if (mode === 'validation') return 'validation';
  return 'production';
}

export function normalizeRunClassification(
  params: Pick<RunCreateParams, 'mode' | 'lane' | 'variant'>,
): { lane: RunLane; variant: string | null } {
  const lane = resolveRunLane(params.mode, params.lane);
  const variant = params.variant?.trim() ? params.variant.trim() : null;
  if (lane === 'comparison' && !variant) {
    throw new Error('Comparison lane requires a variant label.');
  }
  if (lane !== 'comparison' && variant) {
    throw new Error(`Variant is only allowed for comparison lane runs (got lane=${lane}).`);
  }
  if (params.mode === 'validation' && lane !== 'validation') {
    throw new Error('Validation mode requires lane=validation.');
  }
  return { lane, variant };
}

export function stepsForFlow(
  flowType: FlowType,
  acceptanceContractVersion?: 1,
  engineState?: Run['engineState'],
): RunStep[] {
  const steps =
    pipelineStepsForRun({ flowType, acceptanceContractVersion, engineState }) ??
    FLOW_STEPS['fix-bug'];
  return steps.map((name) => ({ name, status: 'pending' as RunStepStatus }));
}

export function inferredRunStartedAt(run: Pick<Run, 'steps' | 'createdAt'>): string {
  return (
    run.steps
      .map((step) => step.startedAt)
      .filter(
        (startedAt): startedAt is string => typeof startedAt === 'string' && startedAt.length > 0,
      )
      .sort()[0] ?? run.createdAt
  );
}

export function initialAgentContextsForRun(
  run: Pick<
    Run,
    | 'id'
    | 'slotId'
    | 'flowType'
    | 'taskFile'
    | 'activeTaskFile'
    | 'metrics'
    | 'updatedAt'
    | 'status'
  >,
): AgentContext[] | undefined {
  if (!run.slotId) return undefined;
  const role = primaryRoleForFlow(run.flowType);
  const taskFile = agentContextTaskFile(run.taskFile, run.activeTaskFile);
  return [
    {
      id: contextIdFor(role),
      role,
      label: agentRoleLabel(role),
      status: agentContextStatusFromRunStatus(run.status),
      slotId: run.slotId,
      runId: run.id,
      taskFile,
      signalFile: signalFileForTask(taskFile),
      runner: run.metrics.runner,
      model: run.metrics.model,
      target: null,
      runnerSessionId: run.metrics.runnerSessionId,
      runnerSessionPath: run.metrics.runnerSessionPath,
      runnerSessionArchive: run.metrics.runnerSessionArchive,
      runnerSessionArchives: run.metrics.runnerSessionArchives,
      nudgeCount: run.metrics.nudgeCount,
      updatedAt: run.updatedAt,
    },
  ];
}

export function syncPrimaryAgentContextStatus(
  run: Run,
  previousStatus: Run['status'],
  now: string,
  force = false,
): void {
  if ((!force && run.status === previousStatus) || !run.agentContexts?.length) return;
  const role = primaryRoleForFlow(run.flowType);
  const index = run.agentContexts.findIndex((ctx) => ctx.role === role);
  if (index === -1) return;

  const status = agentContextStatusFromRunStatus(run.status);
  const terminalStatuses: ReadonlySet<AgentContextStatus> = new Set([
    'complete',
    'failed',
    'blocked',
    'idle',
  ]);
  const completedAt = terminalStatuses.has(status) ? (run.completedAt ?? now) : undefined;
  run.agentContexts[index] = {
    ...run.agentContexts[index],
    status,
    updatedAt: now,
    ...(completedAt ? { completedAt } : { completedAt: undefined }),
  };
}

/**
 * The PR a run links to: its `prNumber`, which is authoritative, and the repository of its PR
 * link. A link's own number can be a guess (the highest number the ticket names), so it is not
 * compared.
 */
function linkedPRIdentity(run: Pick<Run, 'prNumber' | 'links'>): {
  number?: number;
  repo?: string;
} {
  const url = run.links?.find((link) => link.label.toLowerCase() === 'pr')?.url;
  if (url === undefined) return { number: run.prNumber };
  const pull = parseGitHubPullUrl(url);
  return { number: run.prNumber, repo: (pull ? pull.repo : url).toLowerCase() };
}

/** Whether `next` links another PR than `run`: a different number, or a PR link moved or removed. */
export function prRelinked(
  run: Pick<Run, 'prNumber' | 'links'>,
  next: Pick<Run, 'prNumber' | 'links'>,
): boolean {
  const before = linkedPRIdentity(run);
  const after = linkedPRIdentity(next);
  return (
    before.number !== after.number || (before.repo !== undefined && before.repo !== after.repo)
  );
}

/**
 * A recorded merge or close (`prState`, `mergedAt`) describes the PR the run was linked to when
 * it was observed. A different PR number, a PR link in another repository, or a removed PR link
 * clears them, so nothing reads the old PR's outcome as the new one's. Adding a first PR link
 * is not a relink.
 */
export function prSettlementCleared(
  run: Pick<Run, 'prNumber' | 'links' | 'prState' | 'mergedAt'>,
  next: Pick<Run, 'prNumber' | 'links'>,
): Pick<Run, 'prState' | 'mergedAt'> | undefined {
  if (run.prState === undefined && run.mergedAt === undefined) return undefined;
  return prRelinked(run, next) ? { prState: undefined, mergedAt: undefined } : undefined;
}
