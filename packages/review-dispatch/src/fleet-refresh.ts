import {
  Events,
  type FleetRefreshScheduledEvent,
  type FleetRefreshSlotsResult,
  type FleetRefreshSlotStatus,
  type FleetRefreshSlotUpdateEvent,
  type FleetRefreshSummaryEvent,
  type FleetStatusResult,
  Methods,
  parksSlotCommits,
  type ScriptOutput,
  slotParkedDetail,
  type SlotRecoveryEligibility,
  slotRecoveryEligibility,
  type SlotRefreshResult,
  type SlotStatus,
  type SlotWorkspaceIdentity,
  slotWorkspaceIdentity,
} from '@farmslot/protocol';

const CHECKING_WORKSPACE = 'Checking workspace. Try release again when ready.';

interface FleetRowRead {
  generation: number;
  again: boolean;
  promise?: Promise<void>;
}

interface PendingWorkspaceInspection {
  slotId: string;
  observedAt: string | undefined;
}

export interface FleetRefreshClient {
  contextKey(): string;
  /** The current fleet from the client's shared cache; inspection never reads the gateway directly. */
  readFleet(): Promise<FleetStatusResult>;
  /** Release and cancel commands. */
  request<T>(method: string, params?: unknown, timeout?: number): Promise<T>;
  subscribe(event: string, callback: (payload: unknown) => void): () => void;
}

export interface FleetWorkspaceRow {
  slotId: string;
  branch: string;
  owner: string;
  publication: string;
  behind: string;
  referenceTime: string;
  action: string;
  warning: string;
  eligibility: SlotRecoveryEligibility;
}

/** The checked-out branch: the workspace observation's when the slot has one. */
export function fleetSlotBranch(slot: Pick<SlotStatus, 'branch' | 'workspace'>): string {
  return slot.workspace?.branch ?? slot.branch;
}

/**
 * "3 behind main" from the slot's workspace observation; null when the distance is unknown. A
 * releasable slot's expired observation is unknown. A busy or manual slot keeps its last
 * observed distance, since its eligibility is refused before the age check.
 */
export function fleetBehindDefault(
  slot: SlotStatus,
  eligibility: SlotRecoveryEligibility = slotRecoveryEligibility(slot),
): string | null {
  const work = slot.workspace;
  if (eligibility.reason === 'unknown' || work?.behind == null) return null;
  return `${work.behind} behind ${work.defaultBranch ?? 'main'}${work.remoteAdvanced ? ' · remote advanced' : ''}`;
}

/** The fleet's own label: nothing for a slot level with its default branch. */
export function fleetBehindDefaultIfBehind(slot: SlotStatus): string | null {
  const work = slot.workspace;
  if (work?.behind === 0 && !work.remoteAdvanced) return null;
  return fleetBehindDefault(slot);
}

/** One row for the Command Center and Companion release reviews. */
export function fleetWorkspaceRow(slot: SlotStatus): FleetWorkspaceRow {
  const work = slot.workspace;
  const defaultBranch = work?.defaultBranch ?? 'main';
  const currentRun = work ? work.currentRunId : slot.currentRunId;
  const eligibility = slotRecoveryEligibility(slot);
  const owners = [
    currentRun ? `Run ${currentRun.slice(0, 8)}` : null,
    (work ? work.cleanupRunId : slot.cleanupRunId)
      ? `Cleanup ${(work ? work.cleanupRunId : slot.cleanupRunId)!.slice(0, 8)}`
      : null,
    (work ? work.handoffRunId : slot.handoffRunId)
      ? `Handoff ${(work ? work.handoffRunId : slot.handoffRunId)!.slice(0, 8)}`
      : null,
  ].filter((value): value is string => !!value);
  return {
    slotId: slot.slot,
    branch: fleetSlotBranch(slot) ?? 'Unknown branch',
    owner: owners.length ? owners.join(' / ') : 'Unowned',
    publication: eligibility.reason === 'unknown' ? 'unknown' : (work?.publication ?? 'unknown'),
    behind: fleetBehindDefault(slot, eligibility) ?? `Behind ${defaultBranch} unknown`,
    referenceTime:
      work?.defaultFetchedAt && Number.isFinite(Date.parse(work.defaultFetchedAt))
        ? `Fetched ${new Date(work.defaultFetchedAt).toISOString().slice(0, 16).replace('T', ' ')}Z`
        : 'Fetch time unknown',
    action:
      eligibility.reason === 'unknown' && (!work || work.publication === 'unknown')
        ? 'Inspect workspace'
        : work?.recovery
          ? 'Retry release and update to main'
          : 'Release and update to main',
    warning:
      eligibility.allowed && work?.dirtyCount
        ? `${work.dirtyCount} changed files on ${work.branch} will be parked before the update`
        : eligibility.allowed && work && parksSlotCommits(work)
          ? `${work.unpublishedCount} unpushed commit${work.unpublishedCount === 1 ? '' : 's'} on ${work.branch} will be parked under refs/farmslot/parked before the update`
          : (eligibility.detail ?? slot.workspaceError ?? ''),
    eligibility,
  };
}

export function fleetRecoverySummary(slots: readonly SlotStatus[]): {
  count: number;
  canInspect: boolean;
} {
  const eligibility = slots.map((slot) => slotRecoveryEligibility(slot));
  return {
    count: eligibility.filter((row) => row.bulkAllowed).length,
    canInspect: eligibility.some((row) => row.bulkInspectable),
  };
}

export interface FleetRefreshRow extends FleetWorkspaceRow {
  slot: SlotStatus;
  status: FleetRefreshSlotStatus | 'idle';
  detail: string;
  log: string[];
}
export interface FleetDiscardConfirmation {
  slotId: string;
  warning: string;
  identity: SlotWorkspaceIdentity;
}

/** One state machine for CC and Companion. Clients only render and forward presses. */
export class FleetRefreshViewModel {
  rows: FleetRefreshRow[] = [];
  phase: 'loading' | 'review' | 'running' | 'done' | 'error' = 'loading';
  error = '';
  summary: FleetRefreshSummaryEvent | null = null;
  confirmation: FleetDiscardConfirmation | null = null;
  private listeners = new Set<() => void>();
  private unsubscribers: Array<() => void> = [];
  private scope: ReadonlySet<string> | null = null;
  private requestId = '';
  private bulkRunning = false;
  /** Sticky: a later inspection resets row statuses, not the fact that a release was sent. */
  released = false;
  get canCancel(): boolean {
    return this.phase === 'running' && this.bulkRunning;
  }
  private perSlotIds = new Map<string, string>();
  private activeTargets = new Set<string>();
  private loadGeneration = 0;
  private rowRead: FleetRowRead = { generation: 0, again: false };
  private stopFleetObservation?: () => void;
  private waitingForInspection?: PendingWorkspaceInspection;
  private inspectedContext: string | undefined;
  private displayContext: string | undefined;
  inspecting = false;
  get canRelease(): boolean {
    return (
      !this.inspecting &&
      this.inspectedContext !== undefined &&
      this.inspectedContext === this.client.contextKey()
    );
  }
  constructor(
    private readonly client: FleetRefreshClient,
    private readonly makeId: () => string,
  ) {}
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  private changed(): void {
    for (const listener of this.listeners) listener();
  }
  get bulkCount(): number {
    return this.rows.filter((row) => row.eligibility.bulkAllowed).length;
  }
  async load(slotIds?: readonly string[], cachedSlots?: readonly SlotStatus[]): Promise<void> {
    const generation = ++this.loadGeneration;
    this.rowRead = { generation, again: false };
    this.stopFleetObservation?.();
    const context = this.client.contextKey();
    this.inspectedContext = undefined;
    this.waitingForInspection = undefined;
    const saved =
      cachedSlots ?? (this.displayContext === context ? this.rows.map((row) => row.slot) : []);
    this.summary = null;
    this.detach();
    this.scope = slotIds ? new Set(slotIds) : null;
    this.rows = saved
      .filter((slot) => !this.scope || this.scope.has(slot.slot))
      .map((slot) => ({ ...fleetWorkspaceRow(slot), slot, status: 'idle', detail: '', log: [] }));
    this.displayContext = context;
    this.inspecting = true;
    this.phase = this.rows.length ? 'review' : 'loading';
    this.error = '';
    this.confirmation = null;
    this.changed();
    let changedDuringLoad = false;
    const refreshObservedRows = () =>
      this.refreshRows().catch((error: unknown) => {
        if (generation !== this.loadGeneration || context !== this.client.contextKey()) return;
        // Keep saved rows, but pause release until an explicit successful retry.
        this.inspectedContext = undefined;
        this.error = error instanceof Error ? error.message : String(error);
        this.phase = 'error';
        this.changed();
      });
    this.stopFleetObservation = this.client.subscribe(Events.FLEET_UPDATED, () => {
      if (generation !== this.loadGeneration) return;
      if (context !== this.client.contextKey()) {
        this.sameContext();
        return;
      }
      if (this.inspecting) changedDuringLoad = true;
      else if (this.phase === 'review' || this.phase === 'done') void refreshObservedRows();
    });
    try {
      const { fleet } = await this.client.readFleet();
      if (generation !== this.loadGeneration) return;
      if (context !== this.client.contextKey())
        throw new Error('Farm connection changed; inspect again');
      this.inspectedContext = context;
      this.rows = fleet.slots
        .filter((slot) => !this.scope || this.scope.has(slot.slot))
        .map((slot) => ({ ...fleetWorkspaceRow(slot), slot, status: 'idle', detail: '', log: [] }));
      this.phase = 'review';
      this.error = '';
    } catch (error) {
      if (generation !== this.loadGeneration) return;
      if (context !== this.client.contextKey()) {
        this.rows = [];
        this.displayContext = undefined;
      }
      this.error = error instanceof Error ? error.message : String(error);
      this.phase = 'error';
    }
    if (generation !== this.loadGeneration) return;
    this.inspecting = false;
    this.changed();
    if (changedDuringLoad && this.phase === 'review') await refreshObservedRows();
  }
  private sameContext(): boolean {
    if (this.inspectedContext !== undefined && this.inspectedContext === this.client.contextKey())
      return true;
    if (this.displayContext === this.client.contextKey()) {
      if (!this.error)
        this.error = this.inspecting
          ? 'Checking current workspaces; release is paused'
          : 'Current inspection unavailable; inspect again';
      this.changed();
      return false;
    }
    this.rows = [];
    this.confirmation = null;
    this.phase = 'error';
    this.error = 'Farm connection changed; inspect again';
    this.changed();
    return false;
  }
  cancelConfirmation(): void {
    this.confirmation = null;
    this.changed();
  }
  async release(slotId: string): Promise<void> {
    if (!this.sameContext()) return;
    const row = this.rows.find((value) => value.slotId === slotId);
    if (!row) return;
    if (row.status === 'failed') {
      await this.load(this.rows.map((value) => value.slotId));
      const fresh = this.rows.find((value) => value.slotId === slotId);
      if (fresh?.eligibility.allowed) await this.release(slotId);
      return;
    }
    if (row.eligibility.reason === 'unknown') {
      const releaseRequested = row.action !== 'Inspect workspace';
      await this.load(this.rows.map((value) => value.slotId));
      const fresh = this.rows.find((value) => value.slotId === slotId);
      if (releaseRequested && fresh?.eligibility.allowed) await this.release(slotId);
      else if (
        releaseRequested &&
        this.phase === 'review' &&
        fresh?.eligibility.reason === 'unknown'
      ) {
        this.waitingForInspection = { slotId, observedAt: fresh.slot.workspace?.observedAt };
        this.error = CHECKING_WORKSPACE;
        this.changed();
      }
      return;
    }
    if (!row.eligibility.allowed || !row.slot.workspace) return;
    if (row.eligibility.confirmationRequired) {
      this.confirmation = {
        slotId,
        warning: row.warning,
        identity: slotWorkspaceIdentity(row.slot.workspace),
      };
      this.changed();
      return;
    }
    await this.releaseOne(slotId, 'safe', slotWorkspaceIdentity(row.slot.workspace));
  }
  async confirmDiscard(): Promise<void> {
    if (!this.sameContext()) return;
    const confirmation = this.confirmation;
    if (!confirmation) return;
    this.confirmation = null;
    this.changed();
    await this.releaseOne(confirmation.slotId, 'force', confirmation.identity);
  }
  private refreshRows(): Promise<void> {
    const read = this.rowRead;
    read.again = true;
    if (read.promise) return read.promise;
    read.promise = Promise.resolve()
      .then(async () => {
        while (read.again) {
          read.again = false;
          if (read.generation !== this.loadGeneration || !this.sameContext()) return;
          const { fleet } = await this.client.readFleet();
          if (read.generation !== this.loadGeneration || !this.sameContext()) return;
          // A newer observation arrived during this read; take one current
          // snapshot instead of applying the older reply over it.
          if (read.again) continue;
          const current = new Map(fleet.slots.map((slot) => [slot.slot, slot]));
          this.rows = this.rows.map((row) => {
            const slot = current.get(row.slotId);
            return slot ? { ...row, ...fleetWorkspaceRow(slot), slot } : row;
          });
          const pending = this.waitingForInspection;
          const waiting = this.rows.find((row) => row.slotId === pending?.slotId);
          if (
            waiting &&
            (waiting.eligibility.reason !== 'unknown' ||
              waiting.slot.workspaceError ||
              waiting.slot.workspace?.error ||
              waiting.slot.workspace?.observedAt !== pending?.observedAt)
          ) {
            this.waitingForInspection = undefined;
            if (this.error === CHECKING_WORKSPACE) this.error = '';
          }
          this.changed();
        }
      })
      .finally(() => {
        read.promise = undefined;
      });
    return read.promise;
  }
  private update(slotId: string, fields: Partial<FleetRefreshRow>): void {
    this.rows = this.rows.map((row) => (row.slotId === slotId ? { ...row, ...fields } : row));
    this.changed();
  }
  private setPerSlotIds(ids: Record<string, string>): void {
    for (const [slotId, id] of Object.entries(ids))
      if (this.activeTargets.has(slotId)) this.perSlotIds.set(id, slotId);
  }
  private attach(requestId: string): void {
    this.detach();
    this.requestId = requestId;
    this.unsubscribers.push(
      this.client.subscribe(Events.FLEET_REFRESH_SCHEDULED, (payload) => {
        const event = payload as FleetRefreshScheduledEvent;
        if (event.requestId !== requestId || !this.sameContext()) return;
        this.setPerSlotIds(event.perSlotRequestIds);
      }),
    );
    this.unsubscribers.push(
      this.client.subscribe(Events.FLEET_REFRESH_SLOT_UPDATE, (payload) => {
        const event = payload as FleetRefreshSlotUpdateEvent;
        if (event.requestId !== requestId || !this.sameContext()) return;
        this.update(event.slotId, {
          status: event.status,
          detail: event.detail ?? event.reason ?? '',
        });
      }),
    );
    this.unsubscribers.push(
      this.client.subscribe(Events.FLEET_REFRESH_SUMMARY, (payload) => {
        const event = payload as FleetRefreshSummaryEvent;
        if (event.requestId !== requestId || !this.sameContext()) return;
        this.summary = event;
        this.bulkRunning = false;
        void this.refreshRows()
          .then(() => {
            if (event.requestId !== this.requestId || !this.sameContext()) return;
            this.phase = 'done';
            this.detach();
            this.changed();
          })
          .catch((error: unknown) => {
            if (event.requestId !== this.requestId || !this.sameContext()) return;
            this.error = error instanceof Error ? error.message : String(error);
            this.rows = this.rows.map((row) => {
              const slot = { ...row.slot, workspace: undefined, workspaceError: this.error };
              return { ...row, ...fleetWorkspaceRow(slot), slot };
            });
            this.phase = 'error';
            this.detach();
            this.changed();
          });
        this.changed();
      }),
    );
    this.unsubscribers.push(
      this.client.subscribe(Events.SCRIPT_OUTPUT, (payload) => {
        const event = payload as ScriptOutput;
        const slotId = this.perSlotIds.get(event.requestId);
        const row = this.rows.find((value) => value.slotId === slotId);
        if (row)
          this.update(row.slotId, {
            log: [...row.log, ...event.data.split('\n').filter(Boolean)].slice(-100),
          });
      }),
    );
  }
  private async releaseOne(
    slotId: string,
    mode: 'safe' | 'force',
    identity: SlotWorkspaceIdentity,
  ): Promise<void> {
    if (!this.sameContext()) return;
    const requestId = this.makeId();
    this.released = true;
    this.bulkRunning = false;
    this.activeTargets = new Set([slotId]);
    this.attach(requestId);
    this.perSlotIds = new Map([[requestId, slotId]]);
    this.phase = 'running';
    this.update(slotId, { status: 'running', detail: '', log: [] });
    try {
      const result = await this.client.request<SlotRefreshResult>(
        Methods.SLOT_REFRESH,
        { slotId, mode, release: true, expectedWorkspace: identity, requestId },
        30 * 60_000,
      );
      if (!this.sameContext()) {
        this.detach();
        return;
      }
      this.update(slotId, {
        status: result.refreshed ? 'refreshed' : 'failed',
        detail:
          result.refreshed && result.parked?.length
            ? slotParkedDetail(result.parked)
            : (result.detail ?? result.reason ?? 'Ready on main'),
      });
      this.phase = 'done';
      await this.refreshRows();
    } catch (error) {
      this.update(slotId, {
        status: 'failed',
        detail: error instanceof Error ? error.message : String(error),
      });
      this.phase = 'done';
    }
    this.detach();
    this.changed();
  }
  async releaseIdle(): Promise<void> {
    if (!this.sameContext()) return;
    // Freeze exact logical membership before the request. No bulk force path.
    const targets = this.rows
      .filter((row) => row.eligibility.bulkAllowed && row.slot.workspace)
      .map((row) => ({
        slotId: row.slotId,
        mode: 'safe' as const,
        release: true,
        expectedWorkspace: slotWorkspaceIdentity(row.slot.workspace!),
      }));
    if (!targets.length) return;
    const requestId = this.makeId();
    this.released = true;
    this.bulkRunning = true;
    this.attach(requestId);
    this.activeTargets = new Set(targets.map((target) => target.slotId));
    this.perSlotIds = new Map();
    for (const target of targets)
      this.update(target.slotId, { status: 'pending', detail: '', log: [] });
    this.phase = 'running';
    this.changed();
    try {
      const result = await this.client.request<FleetRefreshSlotsResult>(
        Methods.FLEET_REFRESH_SLOTS,
        { requestId, slots: targets },
        30 * 60_000,
      );
      if (!this.sameContext()) return;
      if (result.requestId !== requestId) throw new Error('Bulk request identity changed');
      this.setPerSlotIds(result.perSlotRequestIds);
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
      this.phase = 'error';
      this.detach();
      this.changed();
    }
  }
  async cancel(): Promise<void> {
    if (!this.canCancel || !this.sameContext()) return;
    try {
      await this.client.request(Methods.FLEET_REFRESH_SLOTS_CANCEL, { requestId: this.requestId });
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
      this.changed();
    }
  }
  private detach(): void {
    for (const unsubscribe of this.unsubscribers) unsubscribe();
    this.unsubscribers = [];
  }
  close(): void {
    ++this.loadGeneration;
    this.rowRead.again = false;
    this.stopFleetObservation?.();
    this.stopFleetObservation = undefined;
    this.inspectedContext = undefined;
    this.waitingForInspection = undefined;
    this.confirmation = null;
  }
  dispose(): void {
    this.close();
    this.detach();
    this.listeners.clear();
  }
}

/**
 * Both fleet renderers consume only the held bounded inventory summary. Only a
 * probed, non-zero count renders: an unprobed or empty slot stays quiet.
 */
export function fleetSlotParkedWork(slot: SlotStatus): string | null {
  if (slot.enabled === false || slot.lifecycle === 'disabled') return null;
  const count = slot.parkedWork?.count;
  return count ? `${count} parked snapshot${count === 1 ? '' : 's'}` : null;
}
