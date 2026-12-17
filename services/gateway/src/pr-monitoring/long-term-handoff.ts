import { createHash } from 'node:crypto';

import {
  Events,
  isPRWorkspaceExecutionChoice,
  isPRWorkspaceExecutionProfile,
  isTerminalRunStatus,
  monitoredPRKey,
  parseGitHubPullUrl,
  type PRExecutionChoice,
  type PRMonitor,
  type PRMonitorConfig,
  type PRMonitorObservation,
  type PRMonitorPolicy,
  type PRMonitorRepair,
  type PRProjectMonitorPolicy,
  type PRRepairTier,
  type PRSlotExecutionChoice,
  type PRSourceAccount,
  type PRWorkspaceExecutionChoice,
  type QueueItem,
  resolveRepairTier,
  type Run,
} from '@farmslot/protocol';
import { workerModelFromSelection } from '@farmslot/review-dispatch';

import { tryDispatchNext } from '../backlog/dispatch-queue.js';
import { loadProjectConfig } from '../fleet/state.js';
import { getAllRuns, getRun, persistRunNow, updateRun } from '../runs/store.js';
import { reconcileStackedChildrenForParentPr, schedulerTick } from '../work-graph/store.js';

import { buildTierRepairInstructions, evaluateLightRepairAdmission } from './repair-plan.js';
import type { PRMonitoringService } from './service.js';

export interface LongTermHandoffParams {
  runId: string;
  ownerId: string;
  policy?: PRMonitorPolicy;
  account?: PRSourceAccount;
  pollIntervalMs?: number;
  watchedChecks?: string[];
  automaticAttemptLimit?: number;
  cooldownMs?: number;
  autoTransition?: boolean;
}

export interface LongTermHandoffDeps {
  getRun(runId: string): Run | undefined;
  updateRun(runId: string, patch: Partial<Run>): Run;
  persistRun(run: Run, reason: string): Promise<void>;
  freeSlot?(slotId: string, runId: string): Promise<boolean>;
  resolveProjectRepo?(project: string): Promise<string | undefined>;
  defaultAccountForProject?(ownerId: string, project: string): PRSourceAccount | undefined;
  subscribeMonitor(
    ownerId: string,
    config: PRMonitorConfig,
    originatingRunId: string,
  ): Promise<PRMonitor>;
  markMonitorLongTerm(
    monitorId: string,
    ownerId: string,
    handoff: {
      handedOffAt: string;
      sourceRunId: string;
      releasedSlotId?: string;
      autoTransition?: boolean;
    },
  ): Promise<PRMonitor>;
  onSlotFreed?(slotId?: string): Promise<void> | void;
  advanceWorkGraphs?(): Promise<string[]> | string[];
  emit?(event: string, payload: unknown): Promise<void> | void;
  now?: () => string;
}

export interface LongTermHandoffResult {
  monitor: PRMonitor;
  run: Run;
  releasedSlotId?: string;
  advancedGraphIds: string[];
}

export interface MonitoredPRWorkGraphReconcileDeps {
  allRuns(): Run[];
  updateRun(runId: string, patch: Partial<Run>): Run;
  persistRun(run: Run, reason: string): Promise<void>;
  reconcileStackedChildren(params: {
    parentRunId?: string;
    project: string;
    prNumber: number;
    headBranch?: string;
    headSha?: string;
    previousHeadSha?: string;
    merged: boolean;
    mergeSha?: string;
  }): Promise<void> | void;
  advanceWorkGraphs(): Promise<unknown> | unknown;
  pruneWorkspace?(monitor: PRMonitor): Promise<void> | void;
}

function resolvePrIdentityFromRun(
  run: Run,
  fallbackRepo?: string,
): { host: string; repo: string; number: number } {
  const pub = run.prPublications?.at(-1);
  if (pub) return { ...pub.pr };
  for (const link of run.links ?? []) {
    const parsed = parseGitHubPullUrl(link.url);
    if (parsed) {
      return { host: 'github.com', repo: parsed.repo, number: parsed.number };
    }
  }
  const repo = run.park?.detachedCiRepo ?? fallbackRepo;
  const prNumber = run.park?.detachedCiPrNumber ?? run.prNumber;
  if (repo && prNumber && prNumber > 0) {
    return { host: 'github.com', repo, number: prNumber };
  }
  throw new Error('Run has no published PR identity to move into long-term monitoring');
}

export function shouldAutoHandoffToLongTermMonitoring(
  run: Run,
  projectPolicies: readonly PRProjectMonitorPolicy[],
  projectAutoHandoff?: boolean,
): boolean {
  if (projectAutoHandoff === true) return true;
  const policy = projectPolicies.find((entry) => entry.enabled && entry.project === run.project);
  return policy?.config.autoHandoffToLongTermMonitoring === true;
}

/**
 * ADR-078 transition: Bounded Slot Validation -> Immediate Slot Release -> 0-Slot Long-Term PR Monitoring.
 * Releases any occupied heavy slot immediately, settles the run cleanly without leaving a placeholder
 * slot lock, enrolls the PR into ADR-055 persistent monitoring (0 slots, 0 MB idle), and triggers
 * WorkGraph / dispatch queue advancement so a 1-slot AFK goal starts PR #2 right away.
 */
function resolveHeldSlotForHandoff(run: Run): string | undefined {
  if (!isTerminalRunStatus(run.status) && run.slotId && !run.park?.slotFreedAt) return run.slotId;
  return run.park?.slotId && !run.park.slotFreedAt ? run.park.slotId : undefined;
}

function buildHandoffRunPatch(
  run: Run,
  pr: { host: string; repo: string; number: number },
  now: string,
): Partial<Run> {
  const existing = run.prPublications ?? [];
  const prPublications = existing.some((entry) => monitoredPRKey(entry.pr) === monitoredPRKey(pr))
    ? existing
    : [...existing, { pr, publishedAt: now }];
  return {
    status: 'done',
    completedAt: run.completedAt ?? now,
    detachedCiWatch: false,
    prNumber: run.prNumber ?? pr.number,
    prPublications,
    metrics: { ...run.metrics, outcome: 'success' },
    ...(run.park
      ? {
          park: {
            ...run.park,
            phase: 'restored',
            detachedCiWatch: false,
            slotDisposition: 'freed',
            slotFreedAt: run.park.slotFreedAt ?? now,
            restorePending: undefined,
            restoreQueueItemId: undefined,
            restoreTrigger: undefined,
            restoredAt: now,
            updatedAt: now,
          },
        }
      : {}),
  };
}

export async function handoffRunToLongTermMonitoring(
  params: LongTermHandoffParams,
  deps: LongTermHandoffDeps,
): Promise<LongTermHandoffResult> {
  const run = deps.getRun(params.runId);
  if (!run) throw new Error(`Run not found: ${params.runId}`);
  const fallbackRepo = deps.resolveProjectRepo
    ? await deps.resolveProjectRepo(run.project)
    : undefined;
  const pr = resolvePrIdentityFromRun(run, fallbackRepo);
  const account = params.account ??
    deps.defaultAccountForProject?.(params.ownerId, run.project) ?? {
      host: pr.host,
      login: 'operator',
    };
  const now = deps.now ? deps.now() : new Date().toISOString();
  const heldSlotId = resolveHeldSlotForHandoff(run);
  if (heldSlotId && deps.freeSlot) await deps.freeSlot(heldSlotId, run.id);
  const updatedRun = deps.updateRun(run.id, buildHandoffRunPatch(run, pr, now));
  await deps.persistRun(updatedRun, 'handoff-long-term-pr-monitoring');
  await deps.emit?.(Events.RUN_UPDATED, { run: updatedRun });
  if (!isTerminalRunStatus(run.status))
    await deps.emit?.(Events.RUN_COMPLETED, { run: updatedRun });
  const enrolled = await deps.subscribeMonitor(
    params.ownerId,
    {
      pr,
      account,
      project: run.project,
      policy: params.policy ?? { mode: 'notify-only' },
      pollIntervalMs: params.pollIntervalMs ?? 300_000,
      watchedChecks: params.watchedChecks ?? [],
      automaticAttemptLimit: params.automaticAttemptLimit ?? 2,
      cooldownMs: params.cooldownMs ?? 300_000,
    },
    run.id,
  );
  const monitor = await deps.markMonitorLongTerm(enrolled.id, params.ownerId, {
    handedOffAt: now,
    sourceRunId: run.id,
    ...(heldSlotId ? { releasedSlotId: heldSlotId } : {}),
    ...(params.autoTransition ? { autoTransition: true } : {}),
  });
  await deps.onSlotFreed?.(heldSlotId);
  const advancedGraphIds = (await deps.advanceWorkGraphs?.()) ?? [];
  return {
    monitor,
    run: updatedRun,
    ...(heldSlotId ? { releasedSlotId: heldSlotId } : {}),
    advancedGraphIds,
  };
}

/**
 * Propagate live ADR-055 monitor observations back into linked runs, WorkGraph stacked/after-merge
 * edges, and lazy repair worktree lifecycle cleanup.
 */
export async function reconcileMonitoredPRWithWorkGraph(
  monitor: PRMonitor,
  previousObservation: PRMonitorObservation | undefined,
  deps: MonitoredPRWorkGraphReconcileDeps = defaultReconcileDeps(),
): Promise<void> {
  const observation = monitor.observation;
  if (!observation) return;

  if (observation.state === 'merged' || observation.state === 'closed') {
    await deps.pruneWorkspace?.(monitor);
  }

  const project = monitor.config.project;
  const prNumber = monitor.config.pr.number;
  const headBranch = observation.repairAccess?.headBranch;
  const merged = observation.state === 'merged';
  const headAdvanced = Boolean(
    previousObservation?.headSha && previousObservation.headSha !== observation.headSha,
  );
  if (!merged && !headAdvanced) return;

  const originatingIds = new Set(monitor.originatingRunIds);
  if (monitor.longTermMonitoring?.sourceRunId) {
    originatingIds.add(monitor.longTermMonitoring.sourceRunId);
  }
  const linkedRuns = deps
    .allRuns()
    .filter(
      (run) =>
        originatingIds.has(run.id) ||
        (project && run.project === project && run.prNumber === prNumber),
    );

  if (merged) {
    for (const run of linkedRuns) {
      if (run.prState === 'MERGED' && run.mergedAt) continue;
      const updated = deps.updateRun(run.id, {
        prState: 'MERGED',
        mergedAt: observation.checkedAt,
      });
      await deps.persistRun(updated, 'pr-monitor-observed-merge');
    }
  }

  if (project) {
    await deps.reconcileStackedChildren({
      parentRunId: linkedRuns[0]?.id,
      project,
      prNumber,
      headBranch,
      headSha: observation.headSha,
      previousHeadSha: previousObservation?.headSha,
      merged,
    });
  }
  await deps.advanceWorkGraphs();
}

function defaultReconcileDeps(): MonitoredPRWorkGraphReconcileDeps {
  return {
    allRuns: getAllRuns,
    updateRun,
    persistRun: persistRunNow,
    reconcileStackedChildren: async (params) => {
      await reconcileStackedChildrenForParentPr(params);
    },
    advanceWorkGraphs: async () => {
      await schedulerTick();
    },
  };
}

export function defaultLongTermHandoffDeps(
  monitoring: PRMonitoringService,
  freeSlot?: (slotId: string, runId: string) => Promise<boolean>,
): LongTermHandoffDeps {
  return {
    getRun,
    updateRun,
    persistRun: persistRunNow,
    freeSlot,
    resolveProjectRepo: async (project) => (await loadProjectConfig(project))?.ci.repo,
    defaultAccountForProject: (ownerId, project) =>
      monitoring.store.projectPolicies(ownerId).find((policy) => policy.project === project)?.config
        .account,
    subscribeMonitor: (ownerId, config, originatingRunId) =>
      monitoring.subscribe(ownerId, config, originatingRunId),
    markMonitorLongTerm: (monitorId, ownerId, handoff) =>
      monitoring.markLongTermMonitoring(monitorId, ownerId, handoff),
    onSlotFreed: async () => {
      await tryDispatchNext();
    },
    advanceWorkGraphs: async () => {
      const result = await schedulerTick();
      return result.graphs.map((entry) => entry.graph.id);
    },
    emit: async (event, payload) => {
      const { broadcastEvent } = await import('../server.js');
      broadcastEvent(event, payload);
    },
  };
}

export function repairRunRevisionsFor(runs: readonly Run[]): Map<string, string> {
  const revisions = new Map<string, string[]>();
  for (const run of runs) {
    if (run.prWork?.kind !== 'repair') continue;
    const key = monitoredPRKey(run.prWork.pr);
    const values = revisions.get(key) ?? [];
    values.push(
      JSON.stringify([
        run.id,
        run.status,
        run.completedAt,
        run.engineState?.operatorForceCompleted,
      ]),
    );
    revisions.set(key, values);
  }
  return new Map([...revisions].map(([key, values]) => [key, JSON.stringify(values.sort())]));
}

export function repairFingerprint(monitor: PRMonitor, repair: PRMonitorRepair): string {
  const incidents = monitor.incidents
    .filter((item) => repair.incidentIds.includes(item.id))
    .map((item) => [
      item.id,
      item.resolvedAt,
      item.handledAt,
      item.resumeCondition,
      item.attemptCount,
      item.snoozedUntil,
      item.lastAttemptAt,
    ]);
  return createHash('sha256')
    .update(
      JSON.stringify([
        monitor.lifecycle,
        monitor.config,
        monitor.observationError,
        monitor.observation?.headSha,
        monitor.observation?.repairAccess,
        repair,
        incidents,
      ]),
    )
    .digest('hex');
}

export function buildRepairQueueItemParams(params: {
  monitor: PRMonitor;
  repair: PRMonitorRepair;
  workId: string;
  choices: PRExecutionChoice[];
}): Omit<Parameters<typeof import('../backlog/dispatch-queue.js').addItem>[0], 'priority'> {
  const { monitor, repair, workId, choices } = params;
  const choice = choices[0]!;
  const tier: PRRepairTier = resolveRepairTier(repair);
  const modelParts = workerModelFromSelection(choice);
  const initialContext = buildTierRepairInstructions(monitor, repair.incidentIds, tier);
  const base = {
    prWork: {
      kind: 'repair' as const,
      id: workId,
      sourceId: monitor.id,
      pr: monitor.config.pr,
      headSha: repair.headSha,
      incidentIds: [...repair.incidentIds],
    },
    flowType: 'pr-complete' as const,
    project: repair.project,
    ticketOrPr: `${monitor.config.pr.repo}#${monitor.config.pr.number}`,
    runner: choice.runner,
    model: modelParts.model,
    effort: modelParts.effort ?? undefined,
    autoDispatch: false,
    initialContext,
  };
  if (isPRWorkspaceExecutionChoice(choice)) {
    return { ...base, reviewWorkspaceTarget: { machine: choice.machine } };
  }
  const slotChoices = choices.filter(
    (entry): entry is PRSlotExecutionChoice => !isPRWorkspaceExecutionChoice(entry),
  );
  return { ...base, allowedSlots: [...new Set(slotChoices.map((entry) => entry.slotId))] };
}

export function repairSelectionKey(
  item: Pick<QueueItem, 'slotId' | 'reviewWorkspaceTarget'>,
  runner: string,
  model: string | null,
  effort: string | null,
): string {
  const target = item.reviewWorkspaceTarget?.machine
    ? `workspace:${item.reviewWorkspaceTarget.machine}`
    : `slot:${item.slotId ?? ''}`;
  return JSON.stringify([target, runner, model, effort]);
}

export function choiceSelectionKey(choice: PRExecutionChoice): string {
  const execution = workerModelFromSelection(choice);
  const target = isPRWorkspaceExecutionChoice(choice)
    ? `workspace:${choice.machine}`
    : `slot:${choice.slotId}`;
  return JSON.stringify([target, execution.runner, execution.model, execution.effort]);
}

export function checkLightRepairGuardrailsForChoices(params: {
  monitors: readonly PRMonitor[];
  repair: PRMonitorRepair;
  choices: readonly PRExecutionChoice[];
}): string | undefined {
  if (!isPRWorkspaceExecutionProfile(params.repair.execution)) return undefined;
  const workspaceChoice = params.choices.find((entry): entry is PRWorkspaceExecutionChoice =>
    isPRWorkspaceExecutionChoice(entry),
  );
  if (!workspaceChoice) return undefined;
  const tier = resolveRepairTier(params.repair);
  if (tier === 'tier-c') return undefined;
  const activeLightRepairs = params.monitors.filter((monitor) =>
    (monitor.repairs ?? []).some(
      (entry) =>
        entry.id !== params.repair.id &&
        (entry.state === 'running' || entry.state === 'queued') &&
        isPRWorkspaceExecutionProfile(entry.execution),
    ),
  ).length;
  const retained = params.monitors.filter(
    (monitor) =>
      monitor.repairWorkspace &&
      monitor.repairWorkspace.state !== 'pruned' &&
      monitor.repairWorkspace.machine === workspaceChoice.machine,
  );
  const retainedDiskBytes = retained.reduce(
    (sum, monitor) => sum + (monitor.repairWorkspace?.diskBytes ?? 0),
    0,
  );
  const verdict = evaluateLightRepairAdmission({
    machine: workspaceChoice.machine,
    tier,
    activeLightRepairs,
    retainedWorktreeCount: retained.length,
    retainedDiskBytes,
  });
  return verdict.allowed ? undefined : verdict.reason;
}
