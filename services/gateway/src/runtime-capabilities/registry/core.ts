import { randomUUID } from 'node:crypto';

import type {
  RuntimeCapabilityCatalogEntry,
  RuntimeCapabilityLease,
  RuntimeCapabilityLifecycleEvent,
  RuntimeCapabilityProviderActionRef,
} from '@farmslot/protocol';

import { ResourceCommandUnavailableError } from '../../core/resource-command-error.js';
import type {
  SharedDeviceHookContext,
  SharedDeviceRegistryOptions,
} from '../shared-devices/registry-hooks.js';
import { RUNTIME_CAPABILITY_EVENT_LIMIT, type RuntimeCapabilityStoreSnapshot } from '../store.js';

import { TerminalFenceTracker } from './fencing.js';
import { declaredParameterNames } from './lease-factory.js';
import type {
  DeviceControlEntry,
  FenceVerdict,
  RuntimeCapabilityActionResult,
  RuntimeCapabilityClaimGrant,
  RuntimeCapabilityRegistryOptions,
} from './types.js';

/**
 * Shared runtime state, mutation serialization, durable persistence,
 * terminal-fence bookkeeping, and provider action execution for the registry.
 */
export class RegistryContext implements SharedDeviceHookContext {
  readonly now: () => Date;
  readonly leaseId: () => string;
  readonly fences = new TerminalFenceTracker();
  /** Per-slot tail of runtime controls: a slot's run one at a time, different slots' in parallel. */
  readonly slotControlTails = new Map<string, Promise<void>>();
  /** Device controls running now, which the device guard treats as holders. */
  readonly deviceControls = new Set<DeviceControlEntry>();
  /** Windows a controlled install owns now, each settled once its result is committed. */
  readonly windowInstalls = new Map<string, Promise<void>>();

  private pendingEvents: RuntimeCapabilityLifecycleEvent[] = [];
  /**
   * Claims reserved for a waiter, announced once the reservation is durable.
   *
   * Flushed by `persist` beside the lifecycle events, for the same reason: a
   * grant announced before the write would tell the run engine to complete a
   * reservation a crash could erase. Nothing here is the durable record — the
   * `acquiring` lease with its wait attached is, and `recover` re-announces it.
   */
  private pendingGrants: RuntimeCapabilityClaimGrant[] = [];
  private loaded = false;
  private loadPromise: Promise<void> | null = null;
  private mutationTail: Promise<void> = Promise.resolve();

  constructor(readonly options: RuntimeCapabilityRegistryOptions) {
    this.now = options.now ?? (() => new Date());
    this.leaseId = options.leaseId ?? (() => `cap-${randomUUID()}`);
  }

  async initialize(): Promise<void> {
    if (this.loaded) return;
    if (!this.loadPromise) {
      this.loadPromise = this.options.store.load().then((snapshot) => {
        // Rebuild the fence from durable state before anything can acquire. A
        // registry that came up empty here handed a terminal run a provider
        // again after every restart, and nothing would have released it.
        this.fences.hydrateFromSnapshot(snapshot, this.timestamp());
        this.loaded = true;
      });
    }
    await this.loadPromise;
  }

  async mutate<T>(operation: () => Promise<T>): Promise<T> {
    await this.initialize();
    const previous = this.mutationTail;
    let release!: () => void;
    this.mutationTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  async waitMutationTail(): Promise<void> {
    await this.mutationTail;
  }

  timestamp(): string {
    return this.now().toISOString();
  }

  get sharedDevices(): SharedDeviceRegistryOptions | undefined {
    return this.options.sharedDevices;
  }

  isInstalling(windowId: string): boolean {
    return this.windowInstalls.has(windowId);
  }

  /** The install going onto a device that one of these leases holds, settled once it ended. */
  installUnder(
    snapshot: RuntimeCapabilityStoreSnapshot,
    leaseIds: ReadonlySet<string>,
  ): Promise<void> | undefined {
    const window = snapshot.windows?.find(
      (candidate) =>
        this.isInstalling(candidate.id) && candidate.leaseIds.some((id) => leaseIds.has(id)),
    );
    return window && this.windowInstalls.get(window.id);
  }

  windowId(): string {
    return `window-${randomUUID()}`;
  }

  recordEvent(
    snapshot: RuntimeCapabilityStoreSnapshot,
    event: Omit<RuntimeCapabilityLifecycleEvent, 'at'>,
  ): void {
    const record = { ...event, at: this.timestamp() };
    snapshot.events.push(record);
    if (snapshot.events.length > RUNTIME_CAPABILITY_EVENT_LIMIT) {
      snapshot.events.splice(0, snapshot.events.length - RUNTIME_CAPABILITY_EVENT_LIMIT);
    }
    this.pendingEvents.push(record);
  }

  /** Queue the grant this reservation owes the run engine, flushed by `persist`. */
  announceGrant(lease: RuntimeCapabilityLease, claimId: string): void {
    this.pendingGrants.push({
      owner: structuredClone(lease.owner),
      slotId: lease.slotId,
      capabilityId: lease.capabilityId,
      leaseId: lease.id,
      claimId,
      ...(lease.purpose ? { purpose: lease.purpose } : {}),
    });
  }

  fenceVerdict(ownerRunId: string, familyId?: string): FenceVerdict | null {
    return this.fences.fenceVerdict(ownerRunId, familyId, this.options);
  }

  isFencedOwner(ownerRunId: string, familyId?: string): boolean {
    return this.fences.isFencedOwner(ownerRunId, familyId, this.options);
  }

  fenceOwner(ownerRunId: string, viaFamily = false): void {
    this.fences.fenceOwner(ownerRunId, this.timestamp(), viaFamily);
  }

  fenceFamily(familyId: string): void {
    this.fences.fenceFamily(familyId, this.timestamp());
  }

  async persist(snapshot: RuntimeCapabilityStoreSnapshot): Promise<void> {
    const events = this.pendingEvents;
    this.pendingEvents = [];
    // Stamped on every write, so the terminal fence lands in the SAME replace as
    // the release that armed it. A separate write would leave a window where the
    // providers were stopped but the fence was not durable yet.
    this.fences.syncToSnapshot(snapshot, this.now().getTime(), this.options);
    const grants = this.pendingGrants;
    this.pendingGrants = [];
    await this.options.store.replace(snapshot);
    this.options.onCommit?.(this.options.store.snapshot());
    for (const event of events) this.options.onEvent?.(event);
    // After the write, always. A grant is an instruction to go boot a provider;
    // issuing it for a reservation that never reached disk would have the run
    // engine complete a claim no restart could account for.
    for (const grant of grants) this.options.onClaimGranted?.(grant);
  }

  async runAction(
    slotId: string,
    action: RuntimeCapabilityProviderActionRef,
    parameters: Record<string, unknown>,
    /** The provider the action belongs to; its schema is the substitution allowlist. */
    entry: Pick<RuntimeCapabilityCatalogEntry, 'parameters'>,
    ownerRunId?: string,
  ): Promise<RuntimeCapabilityActionResult> {
    try {
      return await this.options.runAction(
        slotId,
        action,
        parameters,
        declaredParameterNames(entry),
        ownerRunId,
      );
    } catch (error) {
      return {
        ok: false,
        ...(error instanceof ResourceCommandUnavailableError ? { unavailable: true } : {}),
        detail: `Provider action threw: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  async releaseProvider(
    lease: RuntimeCapabilityLease,
    entry: RuntimeCapabilityCatalogEntry,
  ): Promise<RuntimeCapabilityActionResult> {
    try {
      const blocker = await this.options.checkProviderCleanup?.(
        lease.slotId,
        entry,
        lease.providerProcesses,
      );
      if (blocker) return { ok: false, detail: blocker };
      const result = await this.runAction(
        lease.slotId,
        entry.actions.release,
        lease.parameters,
        entry,
      );
      if (!result.ok) {
        // A hook that refuses because its process already exited leaves nothing to stop.
        // A probe that can't tell keeps the hook's failure.
        let gone = false;
        let probeError: string | undefined;
        const probe = this.options.providerProcessesGone?.(
          lease.slotId,
          entry,
          lease.providerProcesses,
        );
        if (probe) {
          try {
            gone = await probe;
          } catch (error) {
            probeError = error instanceof Error ? error.message : String(error);
          }
        }
        if (gone) {
          return {
            ok: true,
            detail: `Provider processes had already exited; ${result.detail ?? ''}`,
          };
        }
        if (probeError) {
          return {
            ...result,
            detail: result.detail
              ? `${result.detail} (process exit probe failed: ${probeError})`
              : `process exit probe failed: ${probeError}`,
          };
        }
        return result;
      }
      // A successful hook can lose its pidfile while the captured process survives.
      // Recheck the same identities before reporting the provider released.
      const residual = await this.options.checkProviderCleanup?.(
        lease.slotId,
        entry,
        lease.providerProcesses,
      );
      return residual ? { ok: false, detail: residual } : result;
    } catch (error) {
      return {
        ok: false,
        detail: `Provider cleanup ownership check failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
}
