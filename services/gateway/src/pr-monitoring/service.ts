import { resolve } from 'node:path';

import {
  type PRLongTermMonitoringState,
  type PRMonitor,
  type PRMonitorConfig,
  type PRMonitorLifecycle,
  type PRMonitorObservation,
  type PRRepairWorkspaceSnapshot,
  type Run,
} from '@farmslot/protocol';

import { getQueueSnapshot } from '../backlog/dispatch-queue.js';
import { farmslotRoot, loadProjectConfig } from '../fleet/state.js';
import { publishPRAutomationResources } from '../resources/pr-automation-changes.js';
import { getAllRuns } from '../runs/store.js';
import {
  principalOwnerGeneration,
  runWithPrincipalOwner,
  runWithSystemOriginator,
} from '../security/work-originator.js';

import { activePRRuns } from './active-work.js';
import { fetchPRMonitorObservation } from './github-observation.js';
import { type ManualRepairSelection, monitorRepairIsOpen } from './repair-plan.js';
import {
  findActiveRepairOwnership,
  pruneRepairWorktree,
  sweepRepairWorktrees,
  type SweepRepairWorktreesResult,
} from './repair-workspace.js';
import type { PRMonitorStore } from './store.js';

type Observer = (config: PRMonitorConfig, ownerId: string) => Promise<PRMonitorObservation>;
type ObservationHook = (
  monitor: PRMonitor,
  previousObservation: PRMonitorObservation | undefined,
) => Promise<void> | void;

export class PRMonitoringService {
  private timer?: ReturnType<typeof setInterval>;
  private sweep?: Promise<void>;
  private readonly refreshing = new Map<string, Promise<PRMonitor>>();
  private readonly workSnapshots = new Map<string, string>();
  schedulerError?: string;

  private setSchedulerError(error: string | undefined): void {
    if (this.schedulerError === error) return;
    this.schedulerError = error;
    publishPRAutomationResources();
  }

  constructor(
    readonly store: PRMonitorStore,
    private readonly authorized: (ownerId: string, generation?: number) => boolean,
    private readonly broadcast: (ownerId: string, monitor: PRMonitor) => void,
    private readonly observe: Observer = fetchPRMonitorObservation,
    private readonly runs: () => Run[] = getAllRuns,
    private readonly onObserved?: ObservationHook,
    readonly repairWorkspacesRoot: string = resolve(farmslotRoot(), '.pr-repair-workspaces'),
  ) {}

  present(monitor: PRMonitor): PRMonitor {
    return {
      ...monitor,
      activeRuns: this.authorized(monitor.ownerId, monitor.ownerGeneration ?? 0)
        ? activePRRuns(monitor, this.runs())
        : [],
    };
  }

  start(): void {
    if (this.timer) return;
    const poll = () => {
      void this.tick().then(
        () => {
          this.setSchedulerError(undefined);
        },
        (error: unknown) => {
          // Persistence/system failures remain visible through status; the next sweep retries.
          // Provider failures are separately persisted on each monitor by refresh().
          this.setSchedulerError(error instanceof Error ? error.message : String(error));
        },
      );
    };
    this.timer = setInterval(poll, 30_000);
    this.timer.unref();
    poll();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  tick(now = Date.now()): Promise<void> {
    if (this.sweep) return this.sweep;
    this.sweep = runWithSystemOriginator(() => this.reconcileDue(now)).finally(() => {
      this.sweep = undefined;
    });
    return this.sweep;
  }

  async sweepWorkspaces(now = Date.now()): Promise<SweepRepairWorktreesResult> {
    const result = await sweepRepairWorktrees({
      rootDir: this.repairWorkspacesRoot,
      monitors: this.store.snapshot().monitors,
      runs: this.runs(),
      now,
    });
    const prunedIds = new Set(result.prunedWorkspaceIds);
    for (const monitorId of new Set(result.prunedMonitorIds)) {
      const monitor = this.store.snapshot().monitors.find((entry) => entry.id === monitorId);
      if (!monitor?.repairWorkspace) continue;
      if (!prunedIds.has(monitor.repairWorkspace.workspaceId)) continue;
      const updated = await runWithPrincipalOwner(monitor, () =>
        this.store.patchMonitorMeta(monitor.id, monitor.ownerId, { repairWorkspace: null }),
      );
      this.broadcast(monitor.ownerId, updated);
    }
    return result;
  }

  private async reconcileDue(now: number): Promise<void> {
    try {
      await this.sweepWorkspaces(now);
    } catch (sweepError) {
      // Surface sweep failure via schedulerError without blocking PR observation refreshes.
      this.setSchedulerError(
        `Repair worktree sweep failed: ${sweepError instanceof Error ? sweepError.message : String(sweepError)}`,
      );
    }
    for (const monitor of this.store.snapshot().monitors) {
      // Suspension updates contain live run metadata and must respect revocation too.
      if (!this.authorized(monitor.ownerId, monitor.ownerGeneration ?? 0)) continue;
      const work = activePRRuns(monitor, this.runs());
      const snapshot = JSON.stringify(work);
      const previous = this.workSnapshots.get(monitor.id);
      this.workSnapshots.set(monitor.id, snapshot);
      if (
        (previous !== undefined && previous !== snapshot) ||
        (previous === undefined && work.length > 0)
      ) {
        publishPRAutomationResources();
        this.broadcast(monitor.ownerId, monitor);
      }
      if (
        monitor.lifecycle !== 'active' ||
        work.length > 0 ||
        (monitor.nextCheckAt && Date.parse(monitor.nextCheckAt) > now)
      )
        continue;
      await runWithPrincipalOwner(monitor, () => this.refresh(monitor.id, monitor.ownerId));
    }
  }

  async subscribe(
    ownerId: string,
    config: PRMonitorConfig,
    originatingRunId?: string,
    ownerGeneration?: number,
  ): Promise<PRMonitor> {
    const gen = ownerGeneration ?? principalOwnerGeneration(ownerId);
    this.assertAuthorized(ownerId, gen);
    const monitor = await runWithPrincipalOwner({ ownerId, ownerGeneration: gen }, () =>
      this.store.subscribe(ownerId, config, originatingRunId),
    );
    this.broadcast(ownerId, monitor);
    // Initial enrollment shows existing evidence, and does not defer it until the next tick.
    return monitor.lifecycle === 'active'
      ? runWithPrincipalOwner(monitor, () => this.refresh(monitor.id, ownerId))
      : monitor;
  }

  async configure(
    id: string,
    ownerId: string,
    revision: number,
    config: PRMonitorConfig,
  ): Promise<PRMonitor> {
    this.assertAuthorized(ownerId);
    const monitor = await this.store.configure(id, ownerId, revision, config);
    this.broadcast(ownerId, monitor);
    return config.policy.mode === 'automatic-repair' && monitor.lifecycle === 'active'
      ? this.refresh(id, ownerId)
      : monitor;
  }

  async lifecycle(
    id: string,
    ownerId: string,
    revision: number,
    lifecycle: Exclude<PRMonitorLifecycle, 'finished'>,
  ): Promise<PRMonitor> {
    this.assertAuthorized(ownerId);
    if (lifecycle === 'stopped') {
      const current = this.store.get(id, ownerId);
      const ownership = findActiveRepairOwnership(
        current,
        this.runs(),
        current.repairWorkspace?.workspaceId,
      );
      if (ownership.blocked) {
        throw new Error(
          `Cannot stop PR monitoring while ${ownership.reason} owns the repair workspace; cancel or wait for the repair to finish first`,
        );
      }
    }
    let monitor = await this.store.setLifecycle(id, ownerId, revision, lifecycle);
    if (lifecycle === 'stopped' && monitor.repairWorkspace) {
      const ownership = findActiveRepairOwnership(
        monitor,
        this.runs(),
        monitor.repairWorkspace.workspaceId,
      );
      if (!ownership.blocked) {
        try {
          await pruneRepairWorktree({ checkoutPath: monitor.repairWorkspace.checkoutPath });
          monitor = await this.store.patchMonitorMeta(id, ownerId, { repairWorkspace: null });
        } catch (pruneError) {
          // Surface failure via schedulerError and leave repairWorkspace intact for retry/sweep.
          this.setSchedulerError(
            `Repair worktree prune failed on stop: ${pruneError instanceof Error ? pruneError.message : String(pruneError)}`,
          );
        }
      }
    }
    this.broadcast(ownerId, monitor);
    return monitor;
  }

  async markLongTermMonitoring(
    id: string,
    ownerId: string,
    handoff: PRLongTermMonitoringState,
    ownerGeneration?: number,
  ): Promise<PRMonitor> {
    const gen = ownerGeneration ?? principalOwnerGeneration(ownerId);
    this.assertAuthorized(ownerId, gen);
    const monitor = await runWithPrincipalOwner({ ownerId, ownerGeneration: gen }, () =>
      this.store.patchMonitorMeta(id, ownerId, {
        longTermMonitoring: handoff,
      }),
    );
    this.broadcast(ownerId, monitor);
    return monitor;
  }

  async setRepairWorkspace(
    id: string,
    ownerId: string,
    workspace: PRRepairWorkspaceSnapshot | null,
    ownerGeneration?: number,
  ): Promise<PRMonitor> {
    const gen = ownerGeneration ?? principalOwnerGeneration(ownerId);
    this.assertAuthorized(ownerId, gen);
    const monitor = await runWithPrincipalOwner({ ownerId, ownerGeneration: gen }, () =>
      this.store.patchMonitorMeta(id, ownerId, {
        repairWorkspace: workspace,
      }),
    );
    this.broadcast(ownerId, monitor);
    return monitor;
  }

  async pruneWorkspace(
    id: string,
    ownerId: string,
    revision?: number,
    target?: { machine?: string; workspaceId?: string },
  ): Promise<{ monitor: PRMonitor; pruned: boolean; reclaimedBytes: number }> {
    const gen = principalOwnerGeneration(ownerId);
    this.assertAuthorized(ownerId, gen);
    const current = this.store.get(id, ownerId);
    if (revision !== undefined && current.revision !== revision) {
      throw new Error('Monitor changed; refresh before pruning repair workspace');
    }
    const workspace = current.repairWorkspace;
    if (!workspace) {
      return { monitor: current, pruned: false, reclaimedBytes: 0 };
    }
    if (target?.machine && workspace.machine !== target.machine) {
      throw new Error(
        `Repair workspace belongs to machine ${workspace.machine}, not ${target.machine}`,
      );
    }
    if (target?.workspaceId && workspace.workspaceId !== target.workspaceId) {
      throw new Error(
        `Repair workspace identity mismatch: active workspace is ${workspace.workspaceId}`,
      );
    }
    const ownership = findActiveRepairOwnership(current, this.runs(), workspace.workspaceId);
    if (ownership.blocked) {
      throw new Error(
        `Cannot prune repair workspace ${workspace.workspaceId} on ${workspace.machine} while ${ownership.reason} owns it`,
      );
    }
    const result = await pruneRepairWorktree({
      checkoutPath: workspace.checkoutPath,
    });
    const monitor = await this.store.patchMonitorMeta(id, ownerId, { repairWorkspace: null });
    this.broadcast(ownerId, monitor);
    return { monitor, pruned: result.pruned, reclaimedBytes: result.reclaimedBytes };
  }

  async acknowledge(
    id: string,
    ownerId: string,
    revision: number,
    incidentId: string,
    snoozedUntil?: string,
  ): Promise<PRMonitor> {
    this.assertAuthorized(ownerId);
    const monitor = await this.store.acknowledge(id, ownerId, revision, incidentId, snoozedUntil);
    this.broadcast(ownerId, monitor);
    return monitor;
  }

  /** Verify live PR read access for the owner+account even while an originating run is still active. */
  async verifyPRReadable(
    config: PRMonitorConfig,
    ownerId: string,
    ownerGeneration?: number,
  ): Promise<PRMonitorObservation> {
    const gen = ownerGeneration ?? principalOwnerGeneration(ownerId);
    this.assertAuthorized(ownerId, gen);
    return runWithPrincipalOwner({ ownerId, ownerGeneration: gen }, () =>
      this.observe(config, ownerId),
    );
  }

  refresh(id: string, ownerId: string): Promise<PRMonitor> {
    this.store.get(id, ownerId);
    const key = `${ownerId}:${id}`;
    const existing = this.refreshing.get(key);
    if (existing) return existing;
    const promise = this.refreshOnce(id, ownerId).finally(() => this.refreshing.delete(key));
    this.refreshing.set(key, promise);
    return promise;
  }

  private async refreshOnce(id: string, ownerId: string): Promise<PRMonitor> {
    const monitor = this.store.get(id, ownerId);
    if (monitor.lifecycle !== 'active') return monitor;
    if (
      activePRRuns(monitor, this.runs()).length &&
      this.authorized(ownerId, monitor.ownerGeneration ?? 0)
    )
      return monitor;
    let result: { observation: PRMonitorObservation } | { error: string; checkedAt: string };
    try {
      this.assertAuthorized(ownerId, monitor.ownerGeneration ?? 0);
      result = { observation: await this.observe(monitor.config, ownerId) };
      // Revocation while GitHub was responding must prevent publishing fresh private facts.
      this.assertAuthorized(ownerId, monitor.ownerGeneration ?? 0);
    } catch (error) {
      result = {
        error: error instanceof Error ? error.message : String(error),
        checkedAt: new Date().toISOString(),
      };
    }
    // A run may acquire the PR while GitHub is responding. Its work owns the PR's state now.
    if (activePRRuns(monitor, this.runs()).length) return this.store.get(id, ownerId);
    const previousObservation = monitor.observation;
    const updated = await this.store.observe(
      id,
      ownerId,
      monitor.revision,
      result,
      monitor.observationGeneration ?? 0,
      () =>
        ('error' in result || this.authorized(ownerId, monitor.ownerGeneration ?? 0)) &&
        !activePRRuns(monitor, this.runs()).length,
    );
    if (updated) {
      if (updated.observation && updated.observation.state !== 'open' && updated.repairWorkspace) {
        try {
          await pruneRepairWorktree({ checkoutPath: updated.repairWorkspace.checkoutPath });
          await this.store.patchMonitorMeta(id, ownerId, { repairWorkspace: null });
        } catch (pruneError) {
          // Surface failure via schedulerError and keep repairWorkspace intact for retry/sweep.
          this.setSchedulerError(
            `Repair worktree prune failed on closed PR: ${pruneError instanceof Error ? pruneError.message : String(pruneError)}`,
          );
        }
      }
      const latest = this.store.get(id, ownerId);
      if ('observation' in result && this.onObserved) {
        await this.onObserved(latest, previousObservation);
      }
      this.broadcast(ownerId, latest);
      return latest;
    }
    return this.store.get(id, ownerId);
  }

  private assertAuthorized(ownerId: string, generation?: number): void {
    if (!this.authorized(ownerId, generation))
      throw new Error('Subscription owner no longer has monitoring authority');
  }

  async requestRepair(
    id: string,
    ownerId: string,
    revision: number,
    selection: ManualRepairSelection,
  ): Promise<PRMonitor> {
    this.assertAuthorized(ownerId);
    const before = this.store.get(id, ownerId);
    this.assertNoActiveWork(before);
    if (before.revision !== revision)
      throw new Error('Monitor changed; refresh before requesting repair');
    await this.refresh(id, ownerId);
    const current = this.store.get(id, ownerId);
    if (JSON.stringify(current.config) !== JSON.stringify(before.config))
      throw new Error(
        'Monitor policy changed while refreshing; review it before requesting repair',
      );
    const projectConfig = await loadProjectConfig(selection.project);
    const repair = await this.store.ensureRepair(
      id,
      ownerId,
      selection,
      () => {
        this.assertNoActiveWork(this.store.get(id, ownerId));
        const active = this.store.get(id, ownerId).repairs?.find(monitorRepairIsOpen);
        if (
          active?.runId ||
          getQueueSnapshot().some(
            (item) => item.prWork?.sourceId === id && item.status === 'dispatching',
          )
        )
          throw new Error('A repair is already starting or running; use its linked run controls');
      },
      projectConfig?.prRepair,
    );
    if (!repair) throw new Error('No fresh unresolved incidents are available for repair');
    const result = this.store.get(id, ownerId);
    this.broadcast(ownerId, result);
    return result;
  }

  private assertNoActiveWork(monitor: PRMonitor): void {
    const run = activePRRuns(monitor, this.runs())[0];
    if (run)
      throw new Error(
        `PR work is ongoing in run ${run.id}${run.slotId ? ` on ${run.slotId}` : ''}; monitoring resumes when it ends`,
      );
  }

  async enrolled(id: string, ownerId: string): Promise<PRMonitor> {
    this.assertAuthorized(ownerId);
    const monitor = this.store.get(id, ownerId);
    this.broadcast(ownerId, monitor);
    return monitor.lifecycle === 'active' ? this.refresh(id, ownerId) : monitor;
  }
}

let activeMonitoringService: PRMonitoringService | undefined;

export function setActivePRMonitoringService(instance: PRMonitoringService | undefined): void {
  activeMonitoringService = instance;
}

export function getActivePRMonitoringService(): PRMonitoringService | undefined {
  return activeMonitoringService;
}

let autoLongTermHandoffHandler: ((run: Run) => Promise<PRMonitor | undefined>) | undefined;

export function registerAutoLongTermHandoffHandler(
  handler: ((run: Run) => Promise<PRMonitor | undefined>) | undefined,
): void {
  autoLongTermHandoffHandler = handler;
}

export async function invokeAutoLongTermHandoff(run: Run): Promise<PRMonitor | undefined> {
  return autoLongTermHandoffHandler ? autoLongTermHandoffHandler(run) : undefined;
}

export async function attemptDetachedAutoLongTermHandoff(
  run: Run,
  needsDecision: boolean,
  getRun: (id: string) => Run | undefined,
  handoff?: (run: Run) => Promise<unknown> | unknown,
): Promise<'settled' | 'deferred' | 'continue'> {
  if (needsDecision || !handoff) return 'continue';
  try {
    const enrolled = await handoff(run);
    return enrolled && getRun(run.id)?.status === 'done' ? 'settled' : 'continue';
  } catch (error) {
    console.warn(
      `[detached-ci-watch] auto-handoff deferred for run ${run.id.slice(0, 8)}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 'deferred';
  }
}
