import type {
  ProjectResourcePostureConfig,
  ResourcePostureRetention,
  ResourcePostureRetentionBoundary,
} from './resource-posture.js';

export type RuntimeCapabilityCostClass = 'low' | 'medium' | 'high'; // acquired after core prepare
export type RuntimeCapabilitySharePolicy = 'exclusive' | 'shared';
export type RuntimeCapabilityLeaseState =
  | 'queued'
  | 'acquiring'
  | 'acquired'
  | 'releasing'
  | 'released'
  | 'error';
export type RuntimeCapabilityHealthState = 'unknown' | 'healthy' | 'unhealthy';
/** Proof modes a requirement may ask for. Exported as a value so clients can
 * build option lists and validators from the protocol instead of retyping it. */
export const RUNTIME_CAPABILITY_PROOF_MODES = ['state', 'visual', 'mixed'] as const;
export type RuntimeCapabilityProofMode = (typeof RUNTIME_CAPABILITY_PROOF_MODES)[number];

export function isRuntimeCapabilityProofMode(value: unknown): value is RuntimeCapabilityProofMode {
  return RUNTIME_CAPABILITY_PROOF_MODES.includes(value as RuntimeCapabilityProofMode);
}

/**
 * How far a resource claim's exclusivity reaches.
 *
 * `slot` is the historical behaviour and stays the default: the claim only
 * arbitrates against other leases on the same slot. `machine` reaches every
 * slot on the same host, and `fleet` reaches every slot the Gateway knows
 * about, which is how one physical device shared by several slots is expressed.
 */
export const RUNTIME_CAPABILITY_CLAIM_SCOPES = ['slot', 'machine', 'fleet'] as const;
export type RuntimeCapabilityClaimScope = (typeof RUNTIME_CAPABILITY_CLAIM_SCOPES)[number];

export function isRuntimeCapabilityClaimScope(
  value: unknown,
): value is RuntimeCapabilityClaimScope {
  return RUNTIME_CAPABILITY_CLAIM_SCOPES.includes(value as RuntimeCapabilityClaimScope);
}

export interface RuntimeCapabilityResourceClaim {
  /** Derive this exclusive, scoped claim from provider-validated recording parameters. */
  binding?: 'recording-target';
  id: string;
  access: RuntimeCapabilitySharePolicy;
  /** Maximum simultaneous leases for a shared claim; absent means unlimited. */
  capacity?: number;
  kind?: 'port' | 'device' | 'process' | 'service' | 'other';
  /**
   * Absent means `slot`. Normalization fills it in, so a catalog entry always
   * carries an explicit scope; the field stays optional because leases and
   * fixtures written before scopes existed have none, and those are slot-scoped
   * by definition.
   */
  scope?: RuntimeCapabilityClaimScope;
}

/** A claim's effective scope. The one place the `slot` default is applied. */
export function runtimeCapabilityClaimScope(
  claim: Pick<RuntimeCapabilityResourceClaim, 'scope'>,
): RuntimeCapabilityClaimScope {
  return claim.scope ?? 'slot';
}

/**
 * The widest of two scopes.
 *
 * Arbitration is symmetric: if either side declares a claim `fleet`, the two
 * are contending for one physical thing whatever the other side declared. Two
 * projects can describe the same claim id differently, so the wider declaration
 * wins rather than whichever acquire happened to come second.
 */
export function widerRuntimeCapabilityClaimScope(
  left: RuntimeCapabilityClaimScope,
  right: RuntimeCapabilityClaimScope,
): RuntimeCapabilityClaimScope {
  if (left === 'fleet' || right === 'fleet') return 'fleet';
  if (left === 'machine' || right === 'machine') return 'machine';
  return 'slot';
}

export interface RuntimeCapabilityCost {
  class: RuntimeCapabilityCostClass;
  resources: RuntimeCapabilityResourceClaim[];
}

export type RuntimeCapabilityProviderActionRef =
  | {
      kind: 'resource';
      resourceId: string;
      action: 'boot' | 'health' | 'shutdown' | 'relaunch';
    }
  | {
      kind: 'slot-action';
      actionId: string;
    }
  | import('./computer-use.js').RuntimeCapabilityNodeToolRef;

export interface RuntimeCapabilityProviderActions {
  acquire: RuntimeCapabilityProviderActionRef;
  health: RuntimeCapabilityProviderActionRef;
  release: RuntimeCapabilityProviderActionRef;
}

/**
 * Who owns the lifecycle of a slot resource a provider touches.
 * - `capability`: the lease is the resource's owner, so a running resource with
 *   no lease is an unowned leak and machine parking refuses to stop it.
 * - `slot-lifecycle`: prepare (or the operator) owns the resource and the
 *   capability only rides on it, so no lease is required for it to be running.
 */
export const RUNTIME_CAPABILITY_AFFECTED_OWNERSHIPS = ['capability', 'slot-lifecycle'] as const;
export type RuntimeCapabilityAffectedOwnership =
  (typeof RUNTIME_CAPABILITY_AFFECTED_OWNERSHIPS)[number];

/**
 * What releasing the provider factually does to the resource. This is a claim
 * about mechanics, not a policy knob: `retain` means the provider's release
 * action leaves the resource running, so parking must not stop it either and
 * restore must find it still running rather than boot it.
 */
export const RUNTIME_CAPABILITY_AFFECTED_RELEASE_EFFECTS = ['stop', 'retain'] as const;
export type RuntimeCapabilityAffectedReleaseEffect =
  (typeof RUNTIME_CAPABILITY_AFFECTED_RELEASE_EFFECTS)[number];

/** One slot resource a provider touches, declared by the project catalog. */
export interface RuntimeCapabilityAffectedResource {
  /** Names a key of the project's `resources` map. */
  resourceId: string;
  ownership: RuntimeCapabilityAffectedOwnership;
  releaseEffect: RuntimeCapabilityAffectedReleaseEffect;
}

export interface RuntimeCapabilityProviderConfig {
  label: string;
  description?: string;
  version: string;
  dependencies?: string[];
  sharePolicy: RuntimeCapabilitySharePolicy;
  cost: RuntimeCapabilityCost;
  /** JSON Schema object for acquire parameters. */
  parameters?: Record<string, unknown>;
  actions: RuntimeCapabilityProviderActions;
  /**
   * Slot resources this provider touches. Absent means "derive from the
   * resource-kind action refs" (every referenced resource, owned by the
   * capability, stopped on release) — the behaviour every catalog had before
   * this field existed. An empty array is a deliberate declaration that the
   * provider touches no watched slot resource, which is distinct from absent.
   */
  affectedResources?: RuntimeCapabilityAffectedResource[];
  releaseEffects: string[];
  /** Explicit project policy; zero/absent means release immediately. */
  keepWarmMs?: number;
  /**
   * Per-posture retention (ADR-054). Overrides the project posture defaults for
   * this provider. `retain` is not accepted at `terminal`.
   */
  retention?: Partial<Record<ResourcePostureRetentionBoundary, ResourcePostureRetention>>;
}

export interface ProjectRuntimeCapabilitiesConfig {
  providers: Record<string, RuntimeCapabilityProviderConfig>;
  /** Project-wide posture defaults (ADR-054); provider `retention` wins over these. */
  posture?: ProjectResourcePostureConfig;
  /** Opt-in host-pressure admission for this project's capability acquires. */
  hostPressureAdmission?: ProjectHostPressureAdmissionConfig;
}

/**
 * How this project's medium/high-cost capability acquires react to critical
 * host pressure.
 *
 * `off` (the DEFAULT when the block is absent) never refuses: pressure is still
 * evaluated and carried on the granted lease as an advisory. `refuse` blocks the
 * acquire. `queue` blocks it and parks the caller in the pressure queue whether
 * or not the caller passed `queueOnPressure`.
 */
export type HostPressureAdmissionMode = 'off' | 'refuse' | 'queue';

export const HOST_PRESSURE_ADMISSION_MODES: readonly HostPressureAdmissionMode[] = [
  'off',
  'refuse',
  'queue',
];

/**
 * Project overrides for the critical thresholds that decide the pressure
 * severity an enforcing mode acts on. Every field is optional and falls back to
 * the gateway defaults (1.5x cores, 90% CPU, 90% memory, 95% disk); the warn
 * band and thermal pressure are not project-tunable.
 */
export interface ProjectHostPressureAdmissionConfig {
  mode: HostPressureAdmissionMode;
  load1CriticalMultiplier?: number;
  cpuCriticalPercent?: number;
  memoryCriticalPercent?: number;
  diskCriticalPercent?: number;
}

export interface RuntimeCapabilityProviderProvenance {
  project: string;
  providerId: string;
  version: string;
  digest: string;
}

export type RuntimeCapabilityAvailability = { state: 'available' | 'unavailable'; reason?: string };

export interface RuntimeCapabilityCatalogEntry extends RuntimeCapabilityProviderConfig {
  id: string;
  project: string;
  provenance: RuntimeCapabilityProviderProvenance;
  availability: RuntimeCapabilityAvailability;
}

export interface RuntimeCapabilityProofRequirement {
  capabilityId: string;
  reason: string;
  mode: RuntimeCapabilityProofMode;
  parameters?: Record<string, unknown>;
}

export interface RuntimeCapabilityProofPlan {
  version: 1;
  slotId: string;
  ownerRunId: string;
  createdAt: string;
  requirements: RuntimeCapabilityProofRequirement[];
}

/** ADR-080: `kind` absent is the legacy run owner. Lean V1 lends devices to runs only. */
export interface RuntimeCapabilityLeaseOwner {
  kind?: 'run';
  runId: string;
  familyId?: string;
}

export interface RuntimeCapabilityLeaseHealth {
  state: RuntimeCapabilityHealthState;
  checkedAt?: string;
  detail?: string;
}

export interface RuntimeCapabilityLease {
  id: string;
  /** Server-derived command lifetime; omitted leases follow the run resource plan. */
  purpose?: 'recording';
  invocationId?: string;
  /** Invocation-scoped requirement retained for audit without changing the run plan. */
  proofRequirement?: RuntimeCapabilityProofRequirement;
  slotId: string;
  project: string;
  capabilityId: string;
  owner: RuntimeCapabilityLeaseOwner;
  state: RuntimeCapabilityLeaseState;
  referenceCount: number;
  parameters: Record<string, unknown>;
  provenance: RuntimeCapabilityProviderProvenance;
  health: RuntimeCapabilityLeaseHealth;
  dependencyLeaseIds: string[];
  acquiredAt?: string;
  updatedAt: string;
  releasedAt?: string;
  keepWarmUntil?: string;
  /** Logical ownership ended while foreign occupancy forbade provider shutdown. */
  providerCleanupDeferred?: string;
  /** Kernel identities captured for this provider, preserved across warm reuse. */
  providerProcesses?: Array<{ pid: number; group: number; identity: string; resourceId?: string }>;
  cleanupFailure?: string;
  /**
   * The `cleanupFailure` of a release action that could not reach the slot's
   * node. The node's reconnect retries that cleanup. A later failure or a
   * successful cleanup replaces or clears `cleanupFailure`, which then no longer
   * matches, so a cleanup that recovery refused is never retried this way.
   */
  cleanupUnreachable?: string;
  /** Admission pressure retained while this lease is queued. */
  pressure?: RuntimeCapabilityLeasePressure;
  /**
   * The machine the slot ran on when the lease was taken.
   *
   * Persisted rather than resolved on read: judging a foreign lease's claim
   * needs its machine, and reading another slot's config to get it would make
   * arbitration depend on a file that can be mid-write. A lease without it
   * (written before scopes existed, or by a Gateway with no fleet) can only
   * arbitrate at `slot` and `fleet` scope.
   */
  machine?: string;
  /**
   * The resource claims this lease holds, resolved from the catalog entry at
   * acquire time.
   *
   * Persisted for the same reason as `machine`: a conflict check across slots
   * would otherwise need every foreign slot's catalog, possibly from another
   * project. A lease with no `claims` predates scoped arbitration and is
   * treated as slot-scoped, which is exactly how it behaved when it was taken.
   */
  claims?: RuntimeCapabilityLeaseClaim[];
  /** Why this lease is queued behind a scoped claim, while it is queued. */
  wait?: RuntimeCapabilityScopedClaimWait;
  /** ADR-080 server-derived authority; written on shared-device leases (store v2). */
  authority?: import('./shared-device-leases.js').RuntimeCapabilityLeaseAuthority;
}

/** One resource claim a lease holds, with the scope it was resolved at. */
export interface RuntimeCapabilityLeaseClaim {
  id: string;
  access: RuntimeCapabilitySharePolicy;
  scope: RuntimeCapabilityClaimScope;
  /** Frozen shared-claim limit from the admitted provider. */
  capacity?: number;
}

/**
 * A queued lease's place in a scoped claim's wait queue.
 *
 * `blockingOwner` is carried rather than looked up because
 * `runtime.capability.status` is slot-filtered: the run holding the claim is
 * usually on another slot, so without this a client could only report that
 * something, somewhere, holds it.
 */
export interface RuntimeCapabilityScopedClaimWait {
  kind: 'scoped-claim';
  claimId: string;
  scope: RuntimeCapabilityClaimScope;
  blockingOwner: RuntimeCapabilityLeaseOwner;
  blockingLeaseId: string;
  enqueuedAt: string;
}

/**
 * One waiter in a scoped claim's queue, derived on read.
 *
 * Position is never stored. Order comes from `enqueuedAt` then lease id, so a
 * Gateway restart preserves it for free and nothing has to renumber a queue.
 */
export interface RuntimeCapabilityClaimWaiter {
  claimId: string;
  scope: RuntimeCapabilityClaimScope;
  /** 1-based place in the queue for this claim, across every slot in scope. */
  position: number;
  leaseId: string;
  slotId: string;
  capabilityId: string;
  owner: RuntimeCapabilityLeaseOwner;
  enqueuedAt: string;
  blockingOwner: RuntimeCapabilityLeaseOwner;
  blockingLeaseId: string;
}

export interface RuntimeCapabilityLeaseConflict {
  kind: 'lease-conflict';
  capabilityId: string;
  owner: RuntimeCapabilityLeaseOwner;
  leaseId: string;
  reason: string;
}

/**
 * The acquire was REFUSED because the host is under critical pressure and the
 * project opted in to enforcement.
 *
 * This type only ever describes a refusal. Pressure that was observed but NOT
 * enforced is a `RuntimeCapabilityPressureAdvisory`, which is deliberately a
 * different `kind` and is not a member of `RuntimeCapabilityAcquireConflict`:
 * a client matching `kind === 'host-pressure'` must never be able to paint an
 * admitted acquire as a block, and an absent boolean was too easy to miss.
 */
export interface RuntimeCapabilityPressureConflict {
  kind: 'host-pressure';
  reason: string;
  severity: 'warn' | 'critical';
  machine?: string;
  queued: boolean;
  retryAfterMs?: number;
}

/**
 * Pressure that was observed and NOT enforced: the project (or the gateway env
 * override) has `host_pressure_admission.mode: 'off'`, which is the default.
 * The acquire PROCEEDED. This rides along on the granted lease so operators can
 * still see the machine was loaded, and it is never a refusal.
 *
 * It is a reading taken AT ACQUIRE TIME and never refreshed — hence the
 * required `observedAt`. A live view of the machine is
 * `resource.pressure.snapshot`.
 */
export interface RuntimeCapabilityPressureAdvisory {
  kind: 'host-pressure-advisory';
  reason: string;
  severity: 'warn' | 'critical';
  machine?: string;
  observedAt: string;
}

/**
 * What a lease's `pressure` field may hold: why a QUEUED lease is waiting
 * (a conflict), or the unenforced reading an ACQUIRED lease was taken under
 * (an advisory). The `kind` tells them apart; nothing else has to.
 */
export type RuntimeCapabilityLeasePressure =
  | RuntimeCapabilityPressureConflict
  | RuntimeCapabilityPressureAdvisory;

/**
 * The acquire was refused AND enqueued: a scoped claim is held elsewhere and
 * the caller asked to queue on that conflict.
 *
 * Distinct from `lease-conflict`, which is a flat refusal with nothing to wait
 * for. A client that sees this has a durable place in line — `queuedLeaseId` —
 * and the run is in a resource wait until the holder releases.
 */
export interface RuntimeCapabilityScopedWaitConflict {
  kind: 'scoped-wait';
  capabilityId: string;
  claimId: string;
  scope: RuntimeCapabilityClaimScope;
  /** The run holding the claim, which may be on another slot. */
  owner: RuntimeCapabilityLeaseOwner;
  /** The holder's lease. */
  leaseId: string;
  /** The queued lease this acquire now owns. */
  queuedLeaseId: string;
  /** 1-based place in line at the moment of the refusal. */
  position: number;
  reason: string;
}

export type RuntimeCapabilityAcquireConflict =
  | RuntimeCapabilityLeaseConflict
  | RuntimeCapabilityPressureConflict
  | RuntimeCapabilityScopedWaitConflict
  | {
      kind: 'unavailable' | 'invalid-request';
      capabilityId: string;
      reason: string;
    };

export type RuntimeCapabilityLifecycleEventKind =
  | 'planned'
  | 'queued'
  | 'acquiring'
  | 'acquired'
  | 'health-changed'
  | 'releasing'
  | 'released'
  | 'recovery-adopted'
  | 'recovery-rejected'
  | 'cleanup-failed';

export interface RuntimeCapabilityLifecycleEvent {
  kind: RuntimeCapabilityLifecycleEventKind;
  at: string;
  slotId: string;
  capabilityId: string;
  leaseId?: string;
  owner?: RuntimeCapabilityLeaseOwner;
  detail?: string;
}

/**
 * Device-identity parameters a capability provider may accept so a validation
 * or recipe rerun can name a target device instead of re-dispatching the run to
 * another slot (ADR-054 item 3).
 *
 * These are the ONLY acquire parameters the Gateway turns into hook template
 * variables. Everything else in a provider's parameter schema stays data the
 * provider's own actions read; it never reaches a shell template.
 */
export const RUNTIME_CAPABILITY_TARGET_KEYS = [
  'platform',
  'udid',
  'simulator',
  'avd',
  'adb_serial',
] as const;
export type RuntimeCapabilityTargetKey = (typeof RUNTIME_CAPABILITY_TARGET_KEYS)[number];
export type RuntimeCapabilityTarget = Partial<Record<RuntimeCapabilityTargetKey, string>>;

/**
 * The charset a device identity may use. Deliberately narrow: these values are
 * substituted into project hook command templates, so anything that could carry
 * shell meaning is refused before it reaches a template rather than escaped
 * afterwards.
 *
 * A LEADING dash is refused too. `-x` is shell-safe but it is still an argument
 * to whatever the hook runs — `simctl boot -x`, `adb -s -x` — so an identity
 * must start with an identity character.
 */
export const RUNTIME_CAPABILITY_TARGET_VALUE_PATTERN = /^[A-Za-z0-9._:][A-Za-z0-9._:-]*$/;

export function isRuntimeCapabilityTargetKey(value: unknown): value is RuntimeCapabilityTargetKey {
  return RUNTIME_CAPABILITY_TARGET_KEYS.includes(value as RuntimeCapabilityTargetKey);
}

export function isRuntimeCapabilityTargetValue(value: unknown): value is string {
  return typeof value === 'string' && RUNTIME_CAPABILITY_TARGET_VALUE_PATTERN.test(value);
}

/**
 * The device-identity subset of a lease's stored acquire parameters, for
 * clients that show which device a lease actually resolved to. Values that are
 * not well-formed identities are dropped rather than rendered: a lease can only
 * have been acquired with valid ones, so anything else is not a target.
 */
export function runtimeCapabilityTargetFromParameters(
  parameters: Record<string, unknown> | undefined,
): RuntimeCapabilityTarget | undefined {
  if (!parameters) return undefined;
  const target: RuntimeCapabilityTarget = {};
  for (const key of RUNTIME_CAPABILITY_TARGET_KEYS) {
    const value = parameters[key];
    if (isRuntimeCapabilityTargetValue(value)) target[key] = value;
  }
  return Object.keys(target).length > 0 ? target : undefined;
}

/** `simulator=A, udid=B` in the order the keys are declared. For labels only. */
export function formatRuntimeCapabilityTarget(target: RuntimeCapabilityTarget): string {
  return RUNTIME_CAPABILITY_TARGET_KEYS.filter((key) => target[key] !== undefined)
    .map((key) => `${key}=${target[key]}`)
    .join(', ');
}
