import type {
  ProjectResourcePostureConfig,
  RuntimeCapabilityAcquireConflict,
  RuntimeCapabilityCatalogEntry,
  RuntimeCapabilityClaimScope,
  RuntimeCapabilityLease,
  RuntimeCapabilityLeaseClaim,
  RuntimeCapabilityLeaseOwner,
  RuntimeCapabilityLifecycleEvent,
  RuntimeCapabilityPressureAdvisory,
  RuntimeCapabilityProviderActionRef,
} from '@farmslot/protocol';

import type {
  SharedDeviceCatalogBinding,
  SharedDeviceRegistryOptions,
} from '../shared-devices/registry-hooks.js';
import type { RuntimeCapabilityStore, RuntimeCapabilityStoreSnapshot } from '../store.js';

export interface RuntimeCapabilityCatalogContext {
  slotId: string;
  project: string;
  recordingCapability?: string;
  /**
   * The machine this slot runs on, stamped onto every lease it takes so a
   * `machine`-scoped claim can be arbitrated from the snapshot alone. Absent
   * when the caller has no fleet (tests, validation gateways): those leases can
   * only arbitrate at `slot` and `fleet` scope.
   */
  machine?: string;
  capabilities: RuntimeCapabilityCatalogEntry[];
  /** Project posture defaults (ADR-054); provider `retention` wins over these. */
  posture?: ProjectResourcePostureConfig;
  /** ADR-080 Part B: the dedicated device this slot borrows through `$shared`. */
  sharedDevice?: SharedDeviceCatalogBinding;
}

/** What one keep-warm sweep did, so a caller can report it without guessing. */
export interface WarmSweepSummary {
  /** Warm leases the selector matched. */
  selected: RuntimeCapabilityLease[];
  /** Left warm because something active or still warm depends on them. */
  deferred: RuntimeCapabilityLease[];
  /** Providers actually stopped. */
  released: RuntimeCapabilityLease[];
  /** Warm window cleared, but another lease still owns the running provider. */
  stillHeld: RuntimeCapabilityLease[];
  failures: Array<{ leaseId: string; capabilityId: string; reason: string }>;
  effects: string[];
}

/** Internal posture consumer; no new RPC or persisted format. */
export type RuntimeCapabilityBatchAcquireResult =
  | { ok: true; completed: number }
  | {
      ok: false;
      completed: number;
      capabilityId: string;
      conflict: RuntimeCapabilityAcquireConflict;
      cleanupFailures: Array<{ capabilityId: string; leaseId: string; reason: string }>;
    };

export interface RuntimeCapabilityActionResult {
  ok: boolean;
  /** Newly started identities retained when ownership metadata cannot be written. */
  providerProcesses?: RuntimeCapabilityLease['providerProcesses'];
  /** Observation/transport unavailable; do not interpret as a stopped provider. */
  unavailable?: boolean;
  detail?: string;
}

/**
 * A scoped claim handed to the run that was next in line.
 *
 * The registry reserves the claim and stops there: it holds no opinion about
 * how a run prepares, and booting a provider for a run the engine has moved on
 * from is exactly the lie ADR-054 forbids. The engine takes it from here by
 * re-running the run's own preparation, which completes the reservation through
 * the ordinary acquire path.
 */
export interface RuntimeCapabilityClaimGrant {
  owner: RuntimeCapabilityLeaseOwner;
  slotId: string;
  capabilityId: string;
  /** The reserved lease, `acquiring` with no provider behind it yet. */
  leaseId: string;
  claimId: string;
  purpose?: 'recording';
}

export interface DeviceControlEntry {
  slotId: string;
  ownerRunId: string;
  resourceId: string;
}

export interface RuntimeCapabilityRegistryOptions {
  store: RuntimeCapabilityStore;
  catalogForSlot: (slotId: string) => Promise<RuntimeCapabilityCatalogContext>;
  /** Current allocation authority for command-scoped recording permits. */
  recordingOwnerMatches?: (runId: string, slotId: string, project: string) => boolean;
  captureProviderProcesses?: (
    slotId: string,
    entry: RuntimeCapabilityCatalogEntry,
    ownerRunId: string,
  ) => Promise<RuntimeCapabilityLease['providerProcesses']>;
  checkProviderCleanup?: (
    slotId: string,
    entry: RuntimeCapabilityCatalogEntry,
    processes: RuntimeCapabilityLease['providerProcesses'],
  ) => Promise<string | null>;
  /** Whether nothing the provider started is still running, so its release has nothing to stop. */
  providerProcessesGone?: (
    slotId: string,
    entry: RuntimeCapabilityCatalogEntry,
    processes: RuntimeCapabilityLease['providerProcesses'],
  ) => Promise<boolean>;
  runAction: (
    slotId: string,
    action: RuntimeCapabilityProviderActionRef,
    /**
     * The acquire parameters of the lease this action belongs to. Device
     * identity travels here (ADR-054 item 3), so a release always stops the
     * device its own lease acquired rather than the slot's configured default.
     */
    parameters: Record<string, unknown>,
    /**
     * The parameter names THIS provider's schema declares. Only these may be
     * substituted into its hook command: the device allowlist is global, so
     * without this a provider that names a parameter `platform` or `simulator`
     * for its own purposes would have it rewritten into its command line, and
     * `platform` would shadow the slot's auto-injected one.
     */
    declaredParameters: readonly string[],
    ownerRunId?: string,
  ) => Promise<RuntimeCapabilityActionResult>;
  /**
   * Refuse a device target that is not usable on this fleet, before the provider
   * boots anything. Returns the refusal reason, or null to allow. Left unwired
   * by tests and validation gateways that have no fleet.
   */
  assertTargetAvailable?: (input: {
    slotId: string;
    capabilityId: string;
    ownerRunId: string;
    parameters: Record<string, unknown>;
    /**
     * Whether this capability claims a device, taken from the catalog entry the
     * registry already resolved under its own lock. The guard must not re-read
     * the catalog to answer this: a config file mid-write would make it skip
     * itself for exactly the acquires it exists to check.
     */
    claimsDevice: boolean;
    /** Leases that currently hold a provider, across every slot. */
    activeLeases: readonly RuntimeCapabilityLease[];
    /**
     * Device controls (a resource boot or shutdown) in progress, across every
     * slot. A slot starting or stopping its device holds it as a lease would.
     */
    controls?: readonly DeviceControlEntry[];
  }) => Promise<string | null>;
  /**
   * The host-pressure verdict for one acquire: a refusal, an unenforced
   * ADVISORY (its own type — it can never be mistaken for a refusal), or null.
   */
  pressureFor?: (
    slotId: string,
    capability: RuntimeCapabilityCatalogEntry,
    queueOnPressure: boolean,
  ) => Promise<RuntimeCapabilityAcquireConflict | RuntimeCapabilityPressureAdvisory | null>;
  /** Family of a run, used when a caller omits the optional `ownerFamilyId`. */
  familyForRun?: (ownerRunId: string) => string | undefined;
  /**
   * Whether the RUN STORE says this owner is already terminal.
   *
   * The durable half of the fence. The persisted owner list is a fast path that
   * survives restart but is bounded, so an owner evicted past that bound still
   * has to be refused — and the run store is what actually knows, from the run's
   * terminal status or its persisted terminal posture. Left unwired only by
   * tests and validation gateways that have no run store.
   */
  isTerminalOwner?: (ownerRunId: string) => boolean;
  /**
   * Whether the RUN STORE vouches for this owner as STILL RUNNING.
   *
   * Not the negation of `isTerminalOwner`: this one answers `true` only for a
   * run the store can actually name as live, so an owner it has evicted,
   * archived or never had reads `false` and stays fenced. That asymmetry is the
   * whole point — family cleanup is scoped by what this vouches for, and an
   * unwired predicate (tests, validation gateways with no run store) keeps the
   * old family-wide behaviour rather than opening the fence for everyone.
   */
  isLiveOwner?: (ownerRunId: string) => boolean;
  /** Latest durable replay of a live run. Older cleanup fences belong to its prior attempt. */
  recoveryStartedAtForRun?: (ownerRunId: string) => number | undefined;

  onEvent?: (event: RuntimeCapabilityLifecycleEvent) => void;
  onCommit?: (snapshot: RuntimeCapabilityStoreSnapshot) => void;
  /**
   * A scoped claim has been reserved for this owner and the run engine should
   * complete it.
   *
   * Fired only AFTER the reservation is durable, so a crash between the two
   * leaves a reservation the restart re-announces rather than a completion for
   * a claim nobody holds. The handler is expected to settle the reservation
   * whatever happens — `settleReservation` keeps it under host pressure and
   * releases it otherwise — and `reclaimStaleReservations` is the backstop for
   * a handler that never got that far. Left unwired by tests and validation
   * gateways with no run engine: the reservation still stands, the owner's own
   * next preparation completes it, and the stale sweep bounds it.
   */
  onClaimGranted?: (grant: RuntimeCapabilityClaimGrant) => void;
  /** ADR-080 Part B window engine. Unwired means a `$shared` device fails closed. */
  sharedDevices?: SharedDeviceRegistryOptions;
  now?: () => Date;
  leaseId?: () => string;
}

/**
 * How long a reserved claim may sit with no provider before it is reclaimed.
 *
 * What the window actually bounds: the time from the grant to the moment a
 * completing acquire takes the lease over. A PROVIDER START is not inside it —
 * `lease.wait` is cleared, under the same mutation lock, before the acquire
 * action runs — but everything the completion does BEFORE that acquire is: the
 * status read, the posture release pass, and every turn it spends queued behind
 * another slot's provider boot on the same lock. That is why ten minutes and
 * not one.
 *
 * If it does fire against a completion still in flight, nothing is corrupted:
 * the sweep releases the reservation and drains, and the completion's own
 * settle then reports `not-reserved` and stops. The cost is a lap of the queue,
 * not a lost claim. Ten minutes is far past any real completion and far short of
 * a shift, so a claim stranded by a completer that died comes back on its own.
 */
export const STALE_RESERVATION_MS = 10 * 60_000;

/** One resource claim a live lease holds that a pending acquire also wants. */
export interface ClaimConflict {
  holder: RuntimeCapabilityLease;
  claimId: string;
  /** The effective (widest) scope of the two declarations. */
  scope: RuntimeCapabilityClaimScope;
  /** Whether the holder is on a different slot than the acquirer. */
  crossSlot: boolean;
  sharedCapacity?: number;
  independentRecording?: boolean;
}

export interface ClaimRequest {
  slotId: string;
  machine?: string;
  capabilityId: string;
  ownerRunId: string;
  claims: RuntimeCapabilityLeaseClaim[];
  excludeLeaseId?: string;
  invocationId?: string;
}

export interface FenceVerdict {
  scope: 'owner' | 'family';
  id: string;
}
