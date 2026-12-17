import {
  evaluateRunLongTermHandoffEligibility,
  Events,
  isTerminalRunStatus,
  type MonitoredPRIdentity,
  monitoredPRKey,
  parseGitHubPullUrl,
  type PRMonitor,
  type PRMonitorConfig,
  type PRMonitorObservation,
  type PRMonitorPolicy,
  type PRProjectMonitorPolicy,
  type PRSourceAccount,
  type Run,
} from '@farmslot/protocol';

import { tryDispatchNext } from '../backlog/dispatch-queue.js';
import { loadFleetStatus, loadProjectConfig } from '../fleet/state.js';
import { machineParkingService } from '../machine-parking/service.js';
import { getAllRuns, getRun, persistRunNow, updateRun } from '../runs/store.js';
import { runWithPrincipalOwner } from '../security/work-originator.js';
import { reconcileStackedChildrenForParentPr, schedulerTick } from '../work-graph/store.js';

import { resolveDefaultPublicationAccount, verifyPRSourceAccountChange } from './github-account.js';
import { runMatchesMonitoredPR } from './repair-git.js';
import type { PRMonitoringService } from './service.js';

export interface LongTermHandoffParams {
  runId: string;
  ownerId: string;
  ownerGeneration?: number;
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
  /** Guarded park + capability-lease release + residual check + slot release for active ci-watching runs. */
  parkAndReleaseSlot?(run: Run, slotId: string): Promise<boolean>;
  freeSlot?(slotId: string, runId: string): Promise<boolean>;
  resolveProjectRepo?(project: string): Promise<string | undefined>;
  defaultAccountForProject?(ownerId: string, project: string): PRSourceAccount | undefined;
  resolveFallbackAccount?(ownerId: string, repo: string): Promise<PRSourceAccount | undefined>;
  verifyAccount?(account: PRSourceAccount, ownerId: string): Promise<void>;
  subscribeMonitor(
    ownerId: string,
    config: PRMonitorConfig,
    originatingRunId: string,
    ownerGeneration?: number,
  ): Promise<PRMonitor>;
  reactivateMonitor?(
    monitorId: string,
    ownerId: string,
    revision: number,
    ownerGeneration?: number,
  ): Promise<PRMonitor>;
  verifyPrAccessible?(
    config: PRMonitorConfig,
    ownerId: string,
    ownerGeneration?: number,
  ): Promise<PRMonitorObservation>;
  markMonitorLongTerm(
    monitorId: string,
    ownerId: string,
    handoff: {
      handedOffAt: string;
      sourceRunId: string;
      releasedSlotId?: string;
      autoTransition?: boolean;
    },
    ownerGeneration?: number,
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
  resolveProjectRepo?(project: string): Promise<string | undefined>;
  reconcileStackedChildren(params: {
    parentRunId?: string;
    project: string;
    prNumber: number;
    prKey?: string;
    repo?: string;
    headBranch?: string;
    headSha?: string;
    previousHeadSha?: string;
    merged: boolean;
    mergeSha?: string;
  }): Promise<void> | void;
  advanceWorkGraphs(): Promise<unknown> | unknown;
  pruneWorkspace?(monitor: PRMonitor): Promise<void> | void;
}

function resolvePrIdentityFromRun(run: Run, fallbackRepo?: string): MonitoredPRIdentity {
  const pub = run.prPublications?.at(-1);
  if (pub) return { ...pub.pr };
  for (const link of run.links ?? []) {
    const parsed = parseGitHubPullUrl(link.url);
    if (parsed) return { host: 'github.com', repo: parsed.repo, number: parsed.number };
  }
  const repo = run.park?.detachedCiRepo ?? fallbackRepo;
  const prNumber = run.park?.detachedCiPrNumber ?? run.prNumber;
  if (repo && prNumber && prNumber > 0) return { host: 'github.com', repo, number: prNumber };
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

export const isRunEligibleForLongTermHandoff = evaluateRunLongTermHandoffEligibility;

function resolveHeldSlotForHandoff(
  run: Run,
  mode: 'done' | 'detached-parked' | 'active-ci-watching',
): string | undefined {
  if (mode === 'done' || mode === 'detached-parked') return undefined;
  if (!isTerminalRunStatus(run.status) && run.slotId && !run.park?.slotFreedAt) return run.slotId;
  return run.park?.slotId && !run.park.slotFreedAt ? run.park.slotId : undefined;
}

function buildHandoffRunPatch(run: Run, pr: MonitoredPRIdentity, now: string): Partial<Run> {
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

async function resolveVerifiedHandoffAccount(
  params: LongTermHandoffParams,
  run: Run,
  pr: MonitoredPRIdentity,
  deps: LongTermHandoffDeps,
): Promise<PRSourceAccount> {
  const account =
    params.account ??
    deps.defaultAccountForProject?.(params.ownerId, run.project) ??
    (await deps.resolveFallbackAccount?.(params.ownerId, pr.repo));
  if (!account) {
    throw new Error(
      'No verified GitHub account available for long-term PR monitoring; configure a project account or pass account explicitly',
    );
  }
  await deps.verifyAccount?.(account, params.ownerId);
  return account;
}

async function confirmHandoffSlotRelease(
  run: Run,
  heldSlotId: string | undefined,
  deps: LongTermHandoffDeps,
): Promise<string | undefined> {
  if (!heldSlotId) return undefined;
  const released = deps.parkAndReleaseSlot
    ? await deps.parkAndReleaseSlot(run, heldSlotId)
    : deps.freeSlot
      ? await deps.freeSlot(heldSlotId, run.id)
      : false;
  if (!released) {
    throw new Error(
      `Slot release was not confirmed for ${heldSlotId}; refusing to settle run ${run.id} or hand off slot ownership`,
    );
  }
  return heldSlotId;
}

async function enrollActiveAccessibleMonitor(
  params: LongTermHandoffParams,
  run: Run,
  pr: MonitoredPRIdentity,
  account: PRSourceAccount,
  deps: LongTermHandoffDeps,
): Promise<PRMonitor> {
  let enrolled = await deps.subscribeMonitor(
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
    params.ownerGeneration,
  );
  if (enrolled.lifecycle !== 'active') {
    if (deps.reactivateMonitor && enrolled.lifecycle !== 'finished') {
      enrolled = await deps.reactivateMonitor(
        enrolled.id,
        params.ownerId,
        enrolled.revision,
        params.ownerGeneration,
      );
    }
    if (enrolled.lifecycle !== 'active') {
      throw new Error(
        `Monitor ${enrolled.id} is ${enrolled.lifecycle} and cannot accept long-term handoff until active`,
      );
    }
  }
  if (enrolled.observationError) {
    throw new Error(
      `Cannot hand off ${monitoredPRKey(pr)} to long-term monitoring: PR is not readable (${enrolled.observationError})`,
    );
  }
  if (!enrolled.observation) {
    if (!deps.verifyPrAccessible) {
      throw new Error(
        `Cannot hand off ${monitoredPRKey(pr)} to long-term monitoring: PR is not readable (no observation)`,
      );
    }
    try {
      await deps.verifyPrAccessible(enrolled.config, params.ownerId, params.ownerGeneration);
    } catch (error) {
      throw new Error(
        `Cannot hand off ${monitoredPRKey(pr)} to long-term monitoring: PR is not readable (${error instanceof Error ? error.message : String(error)})`,
        { cause: error },
      );
    }
  }
  return enrolled;
}

export async function handoffRunToLongTermMonitoring(
  params: LongTermHandoffParams,
  deps: LongTermHandoffDeps,
): Promise<LongTermHandoffResult> {
  const run = deps.getRun(params.runId);
  if (!run) throw new Error(`Run not found: ${params.runId}`);
  const eligibility = isRunEligibleForLongTermHandoff(run);
  if (!eligibility.eligible || !eligibility.mode)
    throw new Error(eligibility.reason ?? 'Run is not eligible for long-term monitoring handoff');
  const fallbackRepo = deps.resolveProjectRepo
    ? await deps.resolveProjectRepo(run.project)
    : undefined;
  const pr = resolvePrIdentityFromRun(run, fallbackRepo);
  const account = await resolveVerifiedHandoffAccount(params, run, pr, deps);
  const now = deps.now ? deps.now() : new Date().toISOString();
  const heldSlotId = resolveHeldSlotForHandoff(run, eligibility.mode);
  const enrolled = await enrollActiveAccessibleMonitor(params, run, pr, account, deps);
  const releasedSlotId = await confirmHandoffSlotRelease(run, heldSlotId, deps);
  const monitor = await deps.markMonitorLongTerm(
    enrolled.id,
    params.ownerId,
    {
      handedOffAt: now,
      sourceRunId: run.id,
      ...(releasedSlotId ? { releasedSlotId } : {}),
      ...(params.autoTransition ? { autoTransition: true } : {}),
    },
    params.ownerGeneration,
  );
  const updatedRun = deps.updateRun(
    run.id,
    buildHandoffRunPatch(deps.getRun(run.id) ?? run, pr, now),
  );
  await deps.persistRun(updatedRun, 'handoff-long-term-pr-monitoring');
  await deps.emit?.(Events.RUN_UPDATED, { run: updatedRun });
  if (!isTerminalRunStatus(run.status))
    await deps.emit?.(Events.RUN_COMPLETED, { run: updatedRun });
  if (releasedSlotId) await deps.onSlotFreed?.(releasedSlotId);
  const advancedGraphIds = (await deps.advanceWorkGraphs?.()) ?? [];
  return {
    monitor,
    run: updatedRun,
    ...(releasedSlotId ? { releasedSlotId } : {}),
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

  const projectRepo =
    project && deps.resolveProjectRepo ? await deps.resolveProjectRepo(project) : undefined;
  const originatingIds = new Set(monitor.originatingRunIds);
  if (monitor.longTermMonitoring?.sourceRunId) {
    originatingIds.add(monitor.longTermMonitoring.sourceRunId);
  }
  const linkedRuns = deps
    .allRuns()
    .filter((run) =>
      runMatchesMonitoredPR(run, monitor.config.pr, originatingIds, project, projectRepo),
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

  const repoMatchesProject =
    !projectRepo || projectRepo.toLowerCase() === monitor.config.pr.repo.toLowerCase();
  if (project && (linkedRuns.length > 0 || repoMatchesProject)) {
    await deps.reconcileStackedChildren({
      parentRunId: linkedRuns[0]?.id,
      project,
      prNumber,
      prKey: monitoredPRKey(monitor.config.pr),
      repo: monitor.config.pr.repo,
      headBranch,
      headSha: observation.headSha,
      previousHeadSha: previousObservation?.headSha,
      merged,
    });
  }
  await deps.advanceWorkGraphs();
}

export function defaultReconcileDeps(
  monitoring?: PRMonitoringService,
): MonitoredPRWorkGraphReconcileDeps {
  return {
    allRuns: getAllRuns,
    updateRun,
    persistRun: persistRunNow,
    resolveProjectRepo: async (project) => (await loadProjectConfig(project))?.ci.repo,
    reconcileStackedChildren: async (params) => {
      await reconcileStackedChildrenForParentPr(params);
    },
    advanceWorkGraphs: async () => {
      await schedulerTick();
    },
    ...(monitoring
      ? {
          pruneWorkspace: async (monitor: PRMonitor) => {
            if (!monitor.repairWorkspace) return;
            try {
              await runWithPrincipalOwner(monitor, () =>
                monitoring.pruneWorkspace(monitor.id, monitor.ownerId, undefined, {
                  machine: monitor.repairWorkspace!.machine,
                  workspaceId: monitor.repairWorkspace!.workspaceId,
                }),
              );
            } catch (pruneError) {
              // Active repair ownership defers deletion until the repair exits and sweep runs.
              console.warn('[pr-monitoring] deferred terminal worktree prune:', pruneError);
            }
          },
        }
      : {}),
  };
}

async function guardedParkAndReleaseForHandoff(run: Run, slotId: string): Promise<boolean> {
  const fleet = await loadFleetStatus();
  const slot = fleet.slots.find((entry) => entry.slot === slotId);
  const machine = run.park?.machine ?? slot?.machine;
  if (!machine) return false;
  const preview = await machineParkingService.preview({
    machine,
    mode: 'release',
    selector: { kind: 'include', runIds: [run.id] },
  });
  const target = preview.runs.find((entry) => entry.runId === run.id);
  if (!target || !target.eligibility.eligible) return false;
  const executed = await machineParkingService.execute({
    machine,
    mode: 'release',
    previewId: preview.previewId,
    reviewedTargets: [{ runId: target.runId, generation: target.generation }],
  });
  const record = executed.records.find((entry) => entry.runId === run.id);
  return Boolean(executed.ok && record && record.phase === 'parked' && record.slotFreedAt);
}

export function defaultLongTermHandoffDeps(monitoring: PRMonitoringService): LongTermHandoffDeps {
  return {
    getRun,
    updateRun,
    persistRun: persistRunNow,
    parkAndReleaseSlot: guardedParkAndReleaseForHandoff,
    resolveProjectRepo: async (project) => (await loadProjectConfig(project))?.ci.repo,
    defaultAccountForProject: (ownerId, project) =>
      monitoring.store.projectPolicies(ownerId).find((policy) => policy.project === project)?.config
        .account,
    resolveFallbackAccount: async (ownerId, repo) =>
      (await resolveDefaultPublicationAccount(ownerId, repo)).account,
    verifyAccount: async (account, ownerId) => {
      await verifyPRSourceAccountChange(account, ownerId);
    },
    subscribeMonitor: (ownerId, config, originatingRunId, ownerGeneration) =>
      monitoring.subscribe(ownerId, config, originatingRunId, ownerGeneration),
    reactivateMonitor: (monitorId, ownerId, revision, ownerGeneration) =>
      runWithPrincipalOwner({ ownerId, ownerGeneration }, async () => {
        await monitoring.lifecycle(monitorId, ownerId, revision, 'active');
        return monitoring.refresh(monitorId, ownerId);
      }),
    verifyPrAccessible: (config, ownerId, ownerGeneration) =>
      monitoring.verifyPRReadable(config, ownerId, ownerGeneration),
    markMonitorLongTerm: (monitorId, ownerId, handoff, ownerGeneration) =>
      monitoring.markLongTermMonitoring(monitorId, ownerId, handoff, ownerGeneration),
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
