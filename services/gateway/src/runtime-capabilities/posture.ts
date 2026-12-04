/**
 * Run resource posture reconciler (ADR-054).
 *
 * One Gateway-owned answer to "which runtime capabilities should be live at this
 * point in the run". Everything here is keyed to a *semantic* posture handed in
 * by the run engine — never to a run status, a step name, a runner, or a
 * project. It only ever calls the runtime capability registry and the machine
 * parking service, so it structurally cannot stop a worker (ADR-038).
 */
import { randomUUID } from 'node:crypto';

import {
  closeStepWait,
  type DeviceInventoryRefusal,
  hasLiveParkRecord,
  MachineParkEligibilityCodes,
  type MachinePauseExecuteParams,
  type MachinePauseExecuteResult,
  type MachinePausePreviewParams,
  type MachinePausePreviewResult,
  observedStateForLease,
  postureForGateChoice,
  type ProjectResourcePostureConfig,
  RESOURCE_POSTURE_TRANSITION_HISTORY,
  type ResourcePosture,
  type ResourcePostureCapabilityState,
  type ResourcePostureDesiredDisposition,
  type ResourcePostureGateChoice,
  type ResourcePostureObservedState,
  type ResourcePosturePlan,
  type ResourcePosturePolicySource,
  type ResourcePostureRejection,
  type ResourcePostureRetention,
  type ResourcePostureRetentionBoundary,
  type ResourcePostureTransition,
  type ResourcePostureTransitionFailure,
  type ResourcePostureWaitPolicy,
  type ResourcePressureMachine,
  type Run,
  type RunResourcePostureState,
  type RunResourceWait,
  type RunStep,
  type RuntimeCapabilityAcquireParams,
  type RuntimeCapabilityCatalogEntry,
  type RuntimeCapabilityLease,
  type RuntimeCapabilityProofRequirement,
  type RuntimeCapabilityReleaseResult,
  type RuntimeCapabilityScopedWaitConflict,
  type RuntimeCapabilityStatusResult,
  runtimeCapabilityTargetFromParameters,
  type RuntimePostureApplyResult,
  type RuntimePostureStatusResult,
} from '@farmslot/protocol';

import { MachinePausePreviewStaleError } from '../machine-parking/preview-errors.js';

import { sameCapabilityParameters } from './parameters.js';
import type { RuntimeCapabilityBatchAcquireResult } from './registry.js';

const POLICY_SOURCE_RANK: Record<ResourcePosturePolicySource, number> = {
  'gate-choice': 3,
  'run-dispatch': 2,
  'project-default': 1,
  'framework-default': 0,
};

function strongestSource(sources: ResourcePosturePolicySource[]): ResourcePosturePolicySource {
  return sources.reduce(
    (winner, candidate) =>
      POLICY_SOURCE_RANK[candidate] > POLICY_SOURCE_RANK[winner] ? candidate : winner,
    'framework-default' as ResourcePosturePolicySource,
  );
}

export interface PostureCapabilityDecision {
  desired: ResourcePostureDesiredDisposition;
  source: ResourcePosturePolicySource;
  reason: string;
}

export interface EffectivePosturePolicy {
  posture: ResourcePosture;
  policySource: ResourcePosturePolicySource;
  reason: string;
  gateChoice?: ResourcePostureGateChoice;
  perCapability: Map<string, PostureCapabilityDecision>;
}

/**
 * Projects with `<= 2` active/enabled slots on a machine default their
 * operator-wait policy to `'free-slot'` unless an operator gate choice,
 * explicit `run.waitPolicy`, or explicit project posture overrides it (ADR-075).
 */
export const CONSTRAINED_MACHINE_MAX_ACTIVE_SLOTS = 2;

/**
 * True when host memory/resource pressure is elevated and reusable warm
 * infrastructure must shed normally rather than being held warm across
 * back-to-back same-project runs (ADR-075 Phase 2).
 */
export function isHostPressureElevated(
  pressure: Pick<ResourcePressureMachine, 'severity' | 'headroom'> | undefined,
): boolean {
  if (!pressure) return false;
  if (pressure.severity === 'warn' || pressure.severity === 'critical') return true;
  return pressure.headroom === 'yellow' || pressure.headroom === 'red';
}

export interface WarmInfraAffinityInput {
  /** True when eligible queued work (`restore` or `dispatch`) for the same project waits on this machine. */
  queuedSameProject: boolean;
  /** Optional machine pressure snapshot. */
  pressure?: Pick<ResourcePressureMachine, 'severity' | 'headroom'>;
  /** True when the machine is currently rejected by sustained-pressure admission. */
  pressureRejected?: boolean;
}

/**
 * ADR-075 Phase 2 warm-infra affinity decision: retain warm reusable runtime
 * infrastructure across back-to-back same-project runs ONLY when same-project
 * work is immediately queued on the machine AND host pressure is NOT elevated.
 */
export function shouldRetainWarmInfraForSameProject(input: WarmInfraAffinityInput): boolean {
  if (!input.queuedSameProject) return false;
  if (input.pressureRejected) return false;
  if (isHostPressureElevated(input.pressure)) return false;
  return true;
}

export interface EffectiveWaitPolicyInput {
  /** Explicit operator gate choice (highest precedence when not `'project-default'`). */
  gateChoice?: ResourcePostureGateChoice;
  /** Explicit run-level wait policy set at dispatch/queue time. */
  runWaitPolicy?: ResourcePostureWaitPolicy;
  /** Project-level posture configuration. */
  projectPosture?: ProjectResourcePostureConfig;
  /**
   * Number of enabled/active slots configured for this project on the target
   * machine. `undefined` when unknown; `1..2` enables the constrained-machine
   * `'free-slot'` default, while `>= 3` keeps the standard framework default.
   */
  projectActiveSlotCountOnMachine?: number;
  /**
   * Set once by a restore replay/hold so automatic `'free-slot'` parking does
   * not immediately re-park a run before the operator sees it. Explicit gate
   * choices still win.
   */
  suppressAutoFreeSlot?: boolean;
}

export interface EffectiveWaitPolicyResolution {
  waitPolicy?: ResourcePostureWaitPolicy;
  source: ResourcePosturePolicySource;
  constrainedDefaultApplied: boolean;
  reason: string;
}

/**
 * Resolve the effective wait policy for an `operator-wait` boundary (ADR-054 + ADR-075).
 *
 * Precedence:
 *   1. Explicit gate choice (`gateChoice`, when defined and `!== 'project-default'`)
 *   2. Explicit `run.waitPolicy`
 *   3. Explicit project posture default (`projectPosture.waitPolicy` or explicit `defaults['operator-wait']`)
 *   4. Constrained-machine default (`<= 2` enabled/active slots for the project on target machine -> `'free-slot'`)
 *   5. Framework default (`undefined`)
 */
export function resolveEffectiveWaitPolicy(
  input: EffectiveWaitPolicyInput,
): EffectiveWaitPolicyResolution {
  const explicitChoice =
    input.gateChoice && input.gateChoice !== 'project-default' ? input.gateChoice : undefined;
  if (explicitChoice) {
    return {
      waitPolicy: explicitChoice,
      source: 'gate-choice',
      constrainedDefaultApplied: false,
      reason: `operator gate choice '${explicitChoice}'`,
    };
  }
  if (input.runWaitPolicy) {
    if (input.suppressAutoFreeSlot && input.runWaitPolicy === 'free-slot') {
      return {
        waitPolicy: undefined,
        source: 'framework-default',
        constrainedDefaultApplied: false,
        reason: "automatic 'free-slot' suppressed once after restore",
      };
    }
    return {
      waitPolicy: input.runWaitPolicy,
      source: 'run-dispatch',
      constrainedDefaultApplied: false,
      reason: `run dispatch waitPolicy '${input.runWaitPolicy}'`,
    };
  }
  if (input.projectPosture?.waitPolicy) {
    if (input.suppressAutoFreeSlot && input.projectPosture.waitPolicy === 'free-slot') {
      return {
        waitPolicy: undefined,
        source: 'framework-default',
        constrainedDefaultApplied: false,
        reason: "project default 'free-slot' suppressed once after restore",
      };
    }
    return {
      waitPolicy: input.projectPosture.waitPolicy,
      source: 'project-default',
      constrainedDefaultApplied: false,
      reason: `project posture waitPolicy '${input.projectPosture.waitPolicy}'`,
    };
  }
  if (input.projectPosture?.defaults?.['operator-wait']) {
    return {
      waitPolicy: undefined,
      source: 'project-default',
      constrainedDefaultApplied: false,
      reason: `project posture retention '${input.projectPosture.defaults['operator-wait']}' at operator-wait`,
    };
  }
  const slotCount = input.projectActiveSlotCountOnMachine;
  if (
    slotCount !== undefined &&
    Number.isFinite(slotCount) &&
    slotCount > 0 &&
    slotCount <= CONSTRAINED_MACHINE_MAX_ACTIVE_SLOTS &&
    !input.suppressAutoFreeSlot
  ) {
    return {
      waitPolicy: 'free-slot',
      source: 'framework-default',
      constrainedDefaultApplied: true,
      reason: `constrained machine (${slotCount} active project slot${slotCount === 1 ? '' : 's'} <= ${CONSTRAINED_MACHINE_MAX_ACTIVE_SLOTS}) defaults waitPolicy to 'free-slot'`,
    };
  }
  return {
    waitPolicy: undefined,
    source: 'framework-default',
    constrainedDefaultApplied: false,
    reason: 'framework default operator-wait posture',
  };
}

export interface EffectivePosturePolicyInput {
  /** Posture of the lifecycle boundary the run engine reached. */
  posture: ResourcePosture;
  gateChoice?: ResourcePostureGateChoice;
  waitPolicy?: ResourcePostureWaitPolicy;
  projectPosture?: ProjectResourcePostureConfig;
  /** Number of enabled/active project slots on the run's target machine (ADR-075). */
  projectActiveSlotCountOnMachine?: number;
  /** Suppress automatic `free-slot` parking once right after a restore. */
  suppressAutoFreeSlot?: boolean;
  /**
   * ADR-075 Phase 2: true when same-project queued work waits on this machine
   * under normal pressure, so reusable capabilities with keep-warm windows
   * stay warm rather than cold-stopping immediately.
   */
  retainWarmInfraForSameProject?: boolean;
  catalog: RuntimeCapabilityCatalogEntry[];
  proofRequirements: RuntimeCapabilityProofRequirement[];
  /** Capabilities the run holds, planned, or that the boundary needs. */
  capabilityIds: string[];
}

function retentionOverride(
  entry: RuntimeCapabilityCatalogEntry | undefined,
  projectPosture: ProjectResourcePostureConfig | undefined,
  boundary: ResourcePostureRetentionBoundary,
): { value: ResourcePostureRetention; scope: 'provider' | 'project' } | undefined {
  const provider = entry?.retention?.[boundary];
  if (provider) return { value: provider, scope: 'provider' };
  const project = projectPosture?.defaults?.[boundary];
  if (project) return { value: project, scope: 'project' };
  return undefined;
}

function retentionToDisposition(
  retention: ResourcePostureRetention,
  entry: RuntimeCapabilityCatalogEntry | undefined,
): { desired: ResourcePostureDesiredDisposition; degraded: boolean } {
  if (retention === 'retain') return { desired: 'acquired', degraded: false };
  if (retention === 'stop') return { desired: 'stopped', degraded: false };
  // `warm` needs a declared keep-warm window; without one the provider stops the
  // moment the lease is released, so report the truth instead of a warm claim.
  return entry?.keepWarmMs
    ? { desired: 'warm', degraded: false }
    : { desired: 'stopped', degraded: true };
}

function frameworkWaitDisposition(entry: RuntimeCapabilityCatalogEntry | undefined): {
  desired: ResourcePostureDesiredDisposition;
  reason: string;
} {
  // "Expensive" is the project-declared cost class, not a process name.
  if (entry?.cost.class !== 'high') {
    return { desired: 'acquired', reason: 'kept so the next operator action stays usable' };
  }
  return entry.keepWarmMs
    ? { desired: 'warm', reason: 'high-cost provider warmed for the duration of the wait' }
    : { desired: 'stopped', reason: 'high-cost provider released while the run waits' };
}

/**
 * Precedence (ADR-054): gate choice, run dispatch `waitPolicy`, project posture
 * defaults and per-provider retention, framework defaults. Gate choices govern
 * durable operator waits only — `active`, `terminal`, and an explicit `parked`
 * are facts about the boundary the engine reached, not operator preferences.
 */
export function resolveEffectivePosturePolicy(
  input: EffectivePosturePolicyInput,
): EffectivePosturePolicy {
  const explicitChoice =
    input.gateChoice && input.gateChoice !== 'project-default' ? input.gateChoice : undefined;
  const resolvedWait =
    input.posture === 'operator-wait'
      ? resolveEffectiveWaitPolicy({
          gateChoice: input.gateChoice,
          runWaitPolicy: input.waitPolicy,
          projectPosture: input.projectPosture,
          projectActiveSlotCountOnMachine: input.projectActiveSlotCountOnMachine,
          suppressAutoFreeSlot: input.suppressAutoFreeSlot,
        })
      : undefined;
  const preset = resolvedWait?.waitPolicy;
  const honorsChoice = input.posture === 'operator-wait' && preset !== undefined;
  const posture = honorsChoice ? postureForGateChoice(preset) : input.posture;
  const postureSource: ResourcePosturePolicySource = honorsChoice
    ? resolvedWait!.source
    : 'framework-default';

  const byId = new Map(input.catalog.map((entry) => [entry.id, entry]));
  const required = new Set(input.proofRequirements.map((requirement) => requirement.capabilityId));
  const ids = [...new Set([...input.capabilityIds, ...(posture === 'active' ? required : [])])];
  const perCapability = new Map<string, PostureCapabilityDecision>();

  for (const capabilityId of ids.sort()) {
    const entry = byId.get(capabilityId);
    if (posture === 'active') {
      perCapability.set(
        capabilityId,
        required.has(capabilityId)
          ? {
              desired: 'acquired',
              source: 'framework-default',
              reason: 'required by the current proof plan',
            }
          : {
              desired: 'stopped',
              source: 'framework-default',
              reason: 'not required by the current proof plan',
            },
      );
      continue;
    }
    if (posture === 'parked') {
      const keepWarmForSameProject =
        input.retainWarmInfraForSameProject === true && Boolean(entry?.keepWarmMs);
      perCapability.set(
        capabilityId,
        keepWarmForSameProject
          ? {
              desired: 'warm',
              source: postureSource,
              reason:
                'same-project queued work is waiting under normal pressure; keeping reusable provider warm',
            }
          : {
              desired: 'stopped',
              source: postureSource,
              reason: 'machine parking stops the worker and its manifest resources',
            },
      );
      continue;
    }
    if (posture === 'terminal') {
      // Terminal is not negotiable: ADR-054 stops every run- and family-owned
      // provider in dependency order, bypassing keep-warm. Config validation
      // rejects `retain` and `warm` here, so there is nothing left to honour.
      const override = retentionOverride(entry, input.projectPosture, 'terminal');
      perCapability.set(capabilityId, {
        desired: 'stopped',
        source: override ? 'project-default' : 'framework-default',
        reason: override
          ? `${override.scope} retention 'stop' at terminal`
          : 'terminal cleanup stops every run- and family-owned provider',
      });
      continue;
    }
    // operator-wait
    if (honorsChoice && preset === 'minimize') {
      const framework = frameworkWaitDisposition(entry);
      perCapability.set(capabilityId, {
        desired: framework.desired,
        source: postureSource,
        reason: `operator chose minimize: ${framework.reason}`,
      });
      continue;
    }
    const override = retentionOverride(entry, input.projectPosture, 'operator-wait');
    if (override) {
      const { desired, degraded } = retentionToDisposition(override.value, entry);
      perCapability.set(capabilityId, {
        desired,
        source: 'project-default',
        reason: degraded
          ? `${override.scope} retention 'warm' at operator-wait has no keep_warm_ms; stopping`
          : `${override.scope} retention '${override.value}' at operator-wait`,
      });
      continue;
    }
    const framework = frameworkWaitDisposition(entry);
    perCapability.set(capabilityId, {
      desired: framework.desired,
      source: 'framework-default',
      reason: framework.reason,
    });
  }

  // A dependency cannot be shed out from under something this posture keeps.
  // Propagate to a fixpoint so a chain (app -> simulator -> metro) inherits the
  // whole way down, and record where the disposition came from.
  const RETENTION_RANK: Record<ResourcePostureDesiredDisposition, number> = {
    stopped: 0,
    warm: 1,
    acquired: 2,
  };
  for (let changed = true; changed; ) {
    changed = false;
    for (const [capabilityId, decision] of perCapability) {
      for (const dependencyId of byId.get(capabilityId)?.dependencies ?? []) {
        const dependency = perCapability.get(dependencyId);
        // A dependency this run does not own is the registry's to protect.
        if (!dependency) continue;
        if (RETENTION_RANK[dependency.desired] >= RETENTION_RANK[decision.desired]) continue;
        // `warm` means "released, but the provider stays up until a deadline".
        // A provider with no keep-warm window has no such state: releasing it
        // stops it outright. Inheriting `warm` there would shed the floor from
        // under a dependent that is still warm, so it is retained instead.
        const inherited: ResourcePostureDesiredDisposition =
          decision.desired === 'warm' && !byId.get(dependencyId)?.keepWarmMs
            ? 'acquired'
            : decision.desired;
        perCapability.set(dependencyId, {
          desired: inherited,
          source: decision.source,
          reason:
            inherited === decision.desired
              ? `kept ${inherited} because '${capabilityId}' depends on it and this posture keeps that ${inherited}`
              : `kept acquired because '${capabilityId}' depends on it and stays warm, and this provider declares no keep_warm_ms`,
        });
        changed = true;
      }
    }
  }

  const policySource = strongestSource([
    postureSource,
    ...[...perCapability.values()].map((decision) => decision.source),
  ]);
  return {
    posture,
    policySource,
    reason: honorsChoice
      ? `posture '${posture}' from ${resolvedWait!.reason}`
      : `posture '${posture}' from the lifecycle boundary`,
    ...(explicitChoice ? { gateChoice: explicitChoice } : {}),
    perCapability,
  };
}

/** Transitions a run has retained, newest first, including the latest. */
/**
 * The run's resource wait, derived from its own LEASE state.
 *
 * Read from the live capability status on every posture read and every write,
 * never carried over from the transition that first reported it. A transition
 * records a moment; the lease records the truth. Deriving from the transition
 * left a granted run still advertising a wait — nothing writes a transition
 * when the queue drains, so the work-graph kept the node pinned to `waiting`
 * and never dispatched it.
 *
 * TWO lease states carry a wait, and both have to be reported. A `queued` lease
 * is waiting its turn. An `acquiring` lease that still has its wait record is
 * the RESERVATION the drain handed the head waiter: the claim is held for this
 * run and no provider is behind it yet. Reporting only the first left a
 * reservation whose completion never arrived showing no wait at all — an
 * ordinary-looking run silently holding a fleet claim every other slot is
 * queued behind. The wait ends when the lease stops carrying the record, which
 * is what the completing acquire does the moment it takes the lease over.
 */
function resourceWaitFromStatus(
  status: RuntimeCapabilityStatusResult,
  runId: string,
): RunResourceWait | undefined {
  const waiting = status.leases.find(
    (lease) =>
      lease.owner.runId === runId &&
      (lease.state === 'queued' || lease.state === 'acquiring') &&
      lease.wait?.kind === 'scoped-claim',
  );
  const wait = waiting?.wait;
  if (!waiting || wait?.kind !== 'scoped-claim') return undefined;
  const granted = waiting.state === 'acquiring';
  const waiters = status.claimWaiters ?? [];
  const mine = waiters.find((waiter) => waiter.leaseId === waiting.id);
  return {
    capabilityId: waiting.capabilityId,
    claimId: wait.claimId,
    scope: wait.scope,
    phase: granted ? 'granted' : 'queued',
    blockingOwner: structuredClone(wait.blockingOwner),
    queuedLeaseId: waiting.id,
    // A reservation is out of the queue: it holds the claim, so no position
    // describes it. Otherwise the Gateway's own derived queue is the authority.
    // If a queued lease is somehow absent from it, report the back of the line
    // rather than the front: telling a run it is next when it is not is the
    // worse error.
    position: granted
      ? 0
      : (mine?.position ?? waiters.filter((w) => w.claimId === wait.claimId).length + 1),
    since: wait.enqueuedAt,
    reason: granted
      ? `Resource '${wait.claimId}' is reserved for this run at ${wait.scope} scope; its provider has not started yet`
      : `Resource '${wait.claimId}' is held at ${wait.scope} scope by ${wait.blockingOwner.runId}`,
  };
}

function historyOf(state: RunResourcePostureState | undefined): ResourcePostureTransition[] {
  if (!state) return [];
  const history = state.recentTransitions ?? [];
  if (state.lastTransition && !history.some((entry) => entry.id === state.lastTransition!.id)) {
    return [state.lastTransition, ...history];
  }
  return history;
}

/** Newest first, de-duplicated by operation id, bounded. */
function withTransition(
  state: RunResourcePostureState | undefined,
  transition: ResourcePostureTransition,
): ResourcePostureTransition[] {
  const previous = historyOf(state).filter((entry) => entry.id !== transition.id);
  return [transition, ...previous].slice(0, RESOURCE_POSTURE_TRANSITION_HISTORY);
}

function dispositionSatisfied(
  desired: ResourcePostureDesiredDisposition,
  state: ResourcePostureCapabilityState,
): boolean {
  if (state.cleanupFailure) return false;
  if (desired === 'acquired') return state.observedState === 'running' && Boolean(state.leaseId);
  if (desired === 'stopped') return state.observedState === 'stopped';
  // `warm` wants a provider that is still up. A stopped one is a failure of the
  // desire, not a cheaper way to satisfy it; `unknown` is an elapsed window
  // whose real outcome cleanup has yet to determine.
  return state.observedState === 'running' || state.observedState === 'unknown';
}

export interface ResourcePostureRequest {
  runId: string;
  /** Internal run completion cannot terminate live sibling ownership. */
  ownerOnly?: boolean;
  /** Omit to re-apply the run's persisted posture. */
  posture?: ResourcePosture;
  gateChoice?: ResourcePostureGateChoice;
  proofRequirements?: RuntimeCapabilityProofRequirement[];
  operationId?: string;
  /**
   * Resolves the gate choice this request inherits, called INSIDE the per-run
   * serialization. Reading and clearing a one-shot suppression is a
   * read-modify-write on the run's posture, and this queue is the only thing
   * that serializes those writes.
   */
  resolveInheritedGateChoice?: (runId: string) => ResourcePostureGateChoice | undefined;
  /** Suppress automatic `free-slot` parking once right after a restore (internal). */
  suppressAutoFreeSlot?: boolean;
  /**
   * Admission check re-run INSIDE the per-run serialization, immediately before
   * the request executes. A caller that validated at the RPC boundary only
   * proved the run was admissible when the request arrived; a request queued
   * behind another one executes later, by which time a park may have landed.
   * Throw from here to refuse. Engine-internal boundaries omit it.
   */
  assertAdmissible?: () => void | Promise<void>;
}

/**
 * A claim wait as queue time on the step it holds up: the running step when the
 * wait starts, kept as `heldStep` for the wait's life. A wait opens
 * `queuedSince` on that step (again after a restart's re-entry cleared it) and
 * closes into its `queuedMs` when it ends, if the step still runs; a step that
 * stopped closed its own wait. Returns the steps when they changed.
 *
 * The wait counts from `queued` until the claim is granted or the wait clears:
 * a granted reservation is this run's own provider starting, which is work. It
 * is clamped to the step's `startedAt` so it stays inside the step's duration
 * when the step was re-entered while queued.
 */
function claimWaitTiming(
  run: Run,
  next: RunResourceWait | undefined,
  nowMs: number,
): { steps?: RunStep[]; heldStep?: string } {
  const previous = run.resourcePosture?.resourceWait;
  const wasQueued = previous?.phase === 'queued';
  const isQueued = next?.phase === 'queued';
  const sameWait = wasQueued && isQueued && next.queuedLeaseId === previous.queuedLeaseId;
  const running = run.steps.find((candidate) => candidate.status === 'running')?.name;
  // A wait recorded before `heldStep` existed belongs to the running step.
  const heldStep = !isQueued ? undefined : sameWait ? (previous.heldStep ?? running) : running;
  let steps = run.steps;
  const runningStep = (name: string | undefined) =>
    steps.find((candidate) => candidate.name === name && candidate.status === 'running');
  const replace = (step: RunStep, updated: RunStep) => {
    steps = steps.map((candidate) => (candidate === step ? updated : candidate));
  };
  const ended = wasQueued && !sameWait ? runningStep(previous.heldStep ?? running) : undefined;
  if (ended?.queuedSince) replace(ended, closeStepWait(ended, nowMs));
  const held = isQueued ? runningStep(heldStep) : undefined;
  const startedMs = held?.startedAt ? Date.parse(held.startedAt) : NaN;
  if (held && !held.queuedSince && Number.isFinite(startedMs)) {
    const sinceMs = Math.max(Date.parse(next!.since), startedMs);
    const queuedSince = new Date(Number.isFinite(sinceMs) ? sinceMs : nowMs).toISOString();
    replace(held, { ...held, queuedSince });
  }
  return { ...(steps === run.steps ? {} : { steps }), ...(heldStep ? { heldStep } : {}) };
}

export interface RunResourcePostureDeps {
  getRun: (runId: string) => Run | undefined;
  updateRun: (runId: string, partial: Partial<Run>) => Run;
  capabilityStatus: (slotId: string) => Promise<RuntimeCapabilityStatusResult>;
  acquireCapabilities: (
    params: readonly RuntimeCapabilityAcquireParams[],
  ) => Promise<RuntimeCapabilityBatchAcquireResult>;
  releaseForPosture: (
    slotId: string,
    dispositions: Array<{ leaseId: string; keepWarm: boolean }>,
  ) => Promise<RuntimeCapabilityReleaseResult>;
  /**
   * Take a place in a scoped claim's queue WITHOUT acquiring anything, and say
   * whether one was needed.
   *
   * Exists for the one ordering a re-target cannot get right on its own: the
   * release of the device it holds happens before the acquire that discovers
   * the new device is claimed elsewhere. Asking first means the run keeps what
   * it has and simply waits. Returns null when the acquire would not queue, so
   * the ordinary path runs unchanged. Left unwired by callers with no registry.
   */
  enqueueScopedClaimWaiter?: (
    params: RuntimeCapabilityAcquireParams,
  ) => Promise<RuntimeCapabilityScopedWaitConflict | null>;
  /**
   * Whether the slot's machine actually has the device a re-target names
   * (MANUAL-000124).
   *
   * Consulted BEFORE the release below, for the same reason the queue place is
   * taken there: a re-target must not give up the device it holds until it
   * knows the new one can be had. Fails OPEN — it returns null both when the
   * device is there and when the inventory could not be read — so the provider's
   * own boot remains the closed door. Left unwired by callers with no machine.
   */
  assertTargetInInventory?: (
    slotId: string,
    parameters: Record<string, unknown>,
  ) => Promise<DeviceInventoryRefusal | null>;
  /** Owner-scoped terminal cleanup, resolved inside the registry's own lock. */
  releaseRunTerminal: (
    slotId: string,
    ownerRunId: string,
    familyId?: string,
  ) => Promise<RuntimeCapabilityReleaseResult>;
  /** Stop providers a released lease is still keeping warm (ADR-054 terminal). */
  stopWarmProviders: (
    slotId: string,
    capabilityIds: string[],
    ownerRunId?: string,
  ) => Promise<PostureWarmSweepResult>;
  machineForSlot: (slotId: string) => Promise<string | null>;
  /** Enabled/active slot count for `(project, slot's machine)` to drive ADR-075 constrained-machine defaults. */
  projectActiveSlotCountForSlot?: (slotId: string, project: string) => Promise<number | undefined>;
  /** True when eligible queued work for `(project, machine)` waits under normal pressure (ADR-075 Phase 2). */
  hasQueuedSameProjectWork?: (
    project: string,
    machine: string,
    excludeRunId?: string,
  ) => boolean | Promise<boolean>;
  /** Optional host pressure check for warm-infra affinity (ADR-075 Phase 2). */
  pressureForMachine?: (
    machine: string,
  ) => Promise<Pick<ResourcePressureMachine, 'severity' | 'headroom'> | undefined>;
  parkPreview: (params: MachinePausePreviewParams) => Promise<MachinePausePreviewResult>;
  parkExecute: (params: MachinePauseExecuteParams) => Promise<MachinePauseExecuteResult>;
  onRunUpdated?: (run: Run) => void;
  now?: () => Date;
  newOperationId?: () => string;
}

/** What a keep-warm sweep did, in the shape the reconciler needs to report it. */
export interface PostureWarmSweepResult {
  released: Array<{ capabilityId: string }>;
  deferred: Array<{ capabilityId: string }>;
  failures: Array<{ capabilityId: string; leaseId?: string; reason: string }>;
  effects: string[];
}

interface ParkTarget {
  machine: string;
  previewId: string;
  generation: number;
}

interface ResolvedContext {
  run: Run;
  ownerOnly?: boolean;
  slotId: string;
  status: RuntimeCapabilityStatusResult;
  policy: EffectivePosturePolicy;
  states: ResourcePostureCapabilityState[];
  leases: Map<string, RuntimeCapabilityLease[]>;
  proofRequirements: RuntimeCapabilityProofRequirement[];
}

export class RunResourcePostureReconciler {
  private readonly now: () => Date;
  private readonly newOperationId: () => string;
  private tails = new Map<string, Promise<unknown>>();

  constructor(private readonly deps: RunResourcePostureDeps) {
    this.now = deps.now ?? (() => new Date());
    this.newOperationId = deps.newOperationId ?? (() => `posture-${randomUUID()}`);
  }

  /** Serialize per run: two boundaries can fire concurrently (cancel during a gate). */
  private async serialize<T>(runId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(runId) ?? Promise.resolve();
    const next = previous.then(operation, operation);
    // The map holds a settled-either-way tail so the next caller chains onto it
    // rather than inheriting a rejection. Track that exact promise so the
    // cleanup below can recognise and drop it instead of leaking one entry per
    // run id for the process lifetime.
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(runId, tail);
    try {
      return await next;
    } finally {
      if (this.tails.get(runId) === tail) this.tails.delete(runId);
    }
  }

  async status(runId: string): Promise<RuntimePostureStatusResult> {
    const run = this.deps.getRun(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    const persisted = run.resourcePosture;
    if (!run.slotId) {
      return {
        runId,
        slotId: null,
        state: persisted ?? this.emptyState(run),
      };
    }
    const status = await this.deps.capabilityStatus(run.slotId);
    const leases = this.leasesForRun(run, status, persisted?.posture ?? 'active');
    const nowMs = this.now().getTime();
    const byId = new Map(status.catalog.map((entry) => [entry.id, entry]));
    // Re-merge the persisted desired policy with what the providers are doing now.
    const capabilities = (persisted?.capabilities ?? []).map((state) => {
      const lease = leases.get(state.capabilityId);
      return this.capabilityState(
        state.capabilityId,
        state.desiredDisposition,
        state.policySource,
        state.reason,
        lease,
        byId.get(state.capabilityId),
        nowMs,
      );
    });
    const known = new Set(capabilities.map((state) => state.capabilityId));
    for (const [capabilityId, group] of leases) {
      if (known.has(capabilityId)) continue;
      capabilities.push(
        this.capabilityState(
          capabilityId,
          'acquired',
          'framework-default',
          'held by this run without a recorded posture decision',
          group,
          byId.get(capabilityId),
          nowMs,
        ),
      );
    }
    capabilities.sort((a, b) => a.capabilityId.localeCompare(b.capabilityId));
    // Re-derived on every read, and explicitly deleted when the lease says the
    // wait is over: a persisted state written before the queue drained would
    // otherwise keep reporting a place in line the run no longer holds.
    const resourceWait = resourceWaitFromStatus(status, runId);
    const state: RunResourcePostureState = {
      ...(persisted ?? this.emptyState(run)),
      capabilities,
      ...(resourceWait ? { resourceWait } : {}),
    };
    if (!resourceWait) delete state.resourceWait;
    return { runId, slotId: run.slotId, state };
  }

  async preview(request: ResourcePostureRequest): Promise<ResourcePosturePlan> {
    const resolved = await this.resolve(request);
    if ('rejection' in resolved) return resolved.plan;
    const context = resolved.context;
    const plan = this.planFrom(context);
    if (context.policy.posture !== 'parked') return plan;
    // Mirror apply's ordering exactly. Apply checks idempotency before it asks
    // machine parking anything, so an already-parked run returns `idempotent`
    // and never sees ALREADY_PARKED. A preview that asked first would report a
    // rejection for the one case apply treats as a success.
    if (this.isIdempotent(context)) {
      return {
        ...plan,
        reason: 'run is already parked; applying this again would do nothing',
        acquire: [],
        retain: [],
        warm: [],
        stop: [],
        effects: [],
      };
    }
    // Preview has to ask machine parking the same question apply does. Without
    // it, `free-slot` on a run parking will refuse previews as a normal plan —
    // the operator reads "Parked, 1 stopped" for a choice that cannot succeed.
    // Read-only: this resolves eligibility and touches no lease, process, or run.
    const eligibility = await this.parkTarget(context);
    if (!('rejection' in eligibility)) return plan;
    return {
      ...plan,
      acquire: [],
      retain: [],
      warm: [],
      stop: [],
      effects: [],
      rejection: eligibility.rejection,
    };
  }

  async apply(request: ResourcePostureRequest): Promise<RuntimePostureApplyResult> {
    return this.serialize(request.runId, async () => {
      // Inside the queue, not before it. This is the only point where the check
      // and the effect are not separated by another request's execution.
      await request.assertAdmissible?.();
      // Always called so the one-shot suppression is consumed even when an
      // explicit choice is present; that explicit choice then wins over what it
      // returns. Capture suppression state BEFORE consuming it so automatic
      // `free-slot` (via run.waitPolicy or constrained-machine default) is also
      // suppressed once right after a restore.
      const beforeRun = this.deps.getRun(request.runId);
      const suppressedFor = beforeRun?.resourcePosture?.gateChoiceSuppressedForGeneration;
      const generation = beforeRun?.engineState?.generation ?? 0;
      const suppressAutoFreeSlot =
        request.suppressAutoFreeSlot === true ||
        (request.gateChoice === undefined &&
          suppressedFor !== undefined &&
          suppressedFor === generation);
      const inherited = request.resolveInheritedGateChoice?.(request.runId);
      return this.applyInternal({
        ...request,
        ...(request.gateChoice === undefined && inherited ? { gateChoice: inherited } : {}),
        ...(suppressAutoFreeSlot ? { suppressAutoFreeSlot: true } : {}),
      });
    });
  }

  private async applyInternal(request: ResourcePostureRequest): Promise<RuntimePostureApplyResult> {
    const run = this.deps.getRun(request.runId);
    if (run && request.operationId) {
      // Search the whole retained history, not just the last transition: after a
      // later operation lands, retrying an earlier id must still return that
      // earlier result rather than executing again and undoing the later one.
      const previous = historyOf(run.resourcePosture).find(
        (transition) =>
          transition.id === request.operationId && transition.outcome !== 'in-progress',
      );
      if (previous) {
        return {
          ok: previous.outcome === 'applied' || previous.outcome === 'idempotent',
          status: run.resourcePosture!,
          transition: previous,
        };
      }
    }
    const resolved = await this.resolve(request);
    if ('rejection' in resolved) {
      return this.rejectionResult(request, resolved.plan, resolved.rejection);
    }
    const context = resolved.context;
    const requestedAt = this.now().toISOString();
    const operationId = request.operationId ?? this.newOperationId();

    if (this.isIdempotent(context)) {
      const transition: ResourcePostureTransition = {
        id: operationId,
        posture: context.policy.posture,
        policySource: context.policy.policySource,
        ...(context.policy.gateChoice ? { gateChoice: context.policy.gateChoice } : {}),
        requestedAt,
        completedAt: this.now().toISOString(),
        outcome: 'idempotent',
        effects: [],
        progress: { total: context.states.length, completed: context.states.length },
        failures: [],
      };
      const state = this.persist(context, transition);
      return { ok: true, status: state, transition };
    }

    // Eligibility before write-ahead: an ineligible park must change no lease,
    // no process, and no persisted posture.
    let park: ParkTarget | null = null;
    if (context.policy.posture === 'parked') {
      const eligibility = await this.parkTarget(context);
      if ('rejection' in eligibility) {
        return this.rejectionResult(
          { runId: context.run.id, operationId },
          this.planFrom(context),
          eligibility.rejection,
        );
      }
      park = eligibility;
    }

    // The posture in force before the write-ahead. A park that machine parking
    // then refuses changed nothing, so status must roll back to this rather than
    // keep advertising `parked` with the worker reported as stopped.
    const priorState = context.run.resourcePosture;

    // Write-ahead: a crash between here and the provider actions must leave the
    // intent visible rather than a silently half-applied posture.
    const inProgress: ResourcePostureTransition = {
      id: operationId,
      posture: context.policy.posture,
      policySource: context.policy.policySource,
      ...(context.policy.gateChoice ? { gateChoice: context.policy.gateChoice } : {}),
      requestedAt,
      outcome: 'in-progress',
      effects: [],
      progress: { total: context.states.length, completed: 0 },
      failures: [],
    };
    this.persist(context, inProgress, park ? (priorState?.posture ?? 'active') : undefined);

    if (park) return this.applyParked(context, inProgress, park, priorState);

    const failures: ResourcePostureTransitionFailure[] = [];
    const effects = new Set<string>();
    let completed = 0;

    // Release first, then acquire. Two capabilities can claim the same exclusive
    // resource, so acquiring the new one while this run still holds the old lease
    // would conflict the run against itself.
    // Every sibling lease, not just the representative one: a family terminal
    // that released only one holder would leave the provider running.
    const dispositions = context.states
      .filter((state) => state.desiredDisposition !== 'acquired')
      .flatMap((state) =>
        (context.leases.get(state.capabilityId) ?? []).map((lease) => ({
          leaseId: lease.id,
          keepWarm: state.desiredDisposition === 'warm',
        })),
      );
    // A provider kept alive by an already-released lease is invisible to the
    // release path, so a posture that wants it stopped has to end the warm
    // window explicitly. Terminal bypasses keep-warm by definition.
    const warmToStop = context.states
      .filter(
        (state) =>
          state.desiredDisposition === 'stopped' &&
          (context.leases.get(state.capabilityId) ?? []).some(
            (lease) =>
              lease.state === 'released' &&
              (lease.keepWarmUntil !== undefined || lease.providerCleanupDeferred !== undefined),
          ),
      )
      .map((state) => state.capabilityId);
    // A warm cleanup that failed or was deferred is not a success. Folding its
    // outcome into this transition is what stops the reconciler reporting
    // `applied` while a provider it asked to stop is still running.
    const warmDeferred = new Set<string>();
    if (warmToStop.length > 0) {
      const swept = await this.deps.stopWarmProviders(
        context.slotId,
        warmToStop,
        context.ownerOnly ? context.run.id : undefined,
      );
      for (const effect of swept.effects) effects.add(effect);
      for (const failure of swept.failures) {
        failures.push({
          capabilityId: failure.capabilityId,
          ...(failure.leaseId ? { leaseId: failure.leaseId } : {}),
          reason: failure.reason,
        });
      }
      for (const lease of swept.deferred) warmDeferred.add(lease.capabilityId);
    }
    // At terminal the selection must be by owner and resolved inside the
    // registry's lock, not from the lease ids read a moment ago: an acquire
    // still in flight would otherwise finish afterwards and leave the run
    // holding providers nothing will ever release.
    const released =
      context.policy.posture === 'terminal'
        ? await this.deps.releaseRunTerminal(
            context.slotId,
            context.run.id,
            context.ownerOnly ? undefined : context.run.familyId,
          )
        : dispositions.length > 0
          ? await this.deps.releaseForPosture(context.slotId, dispositions)
          : null;
    if (released) {
      for (const effect of released.effects) effects.add(effect);
      for (const failure of released.failures) {
        failures.push({
          capabilityId: failure.capabilityId,
          leaseId: failure.leaseId,
          reason: failure.reason,
        });
      }
      // The registry refuses to release a lease something else still depends on.
      // That is correct, but it means the plan did not happen: reporting
      // `applied` here would pair a desired `stopped` with a running provider.
      const wantedStopped = new Set(
        context.states
          .filter((state) => state.desiredDisposition !== 'acquired')
          .map((state) => state.capabilityId),
      );
      const blocked = released.retained.filter((lease) => wantedStopped.has(lease.capabilityId));
      for (const lease of blocked) {
        const dependents = context.status.leases
          .filter((candidate) => candidate.dependencyLeaseIds.includes(lease.id))
          .map((candidate) => `${candidate.capabilityId} (${candidate.owner.runId})`);
        failures.push({
          capabilityId: lease.capabilityId,
          leaseId: lease.id,
          reason: dependents.length
            ? `retained: still required by ${dependents.join(', ')}`
            : 'retained: still required by another active lease',
        });
      }
      completed +=
        Math.max(dispositions.length, released.released.length) -
        released.failures.length -
        blocked.length;
    }

    // ADR-054 item 3 — re-target, as ONE release before any acquire.
    //
    // Every lease whose parameters disagree with what the plan now asks for goes
    // first, together. Doing it lazily per capability was order-dependent: a
    // capability reached earlier pulls a device in as its dependency and
    // revalidates it against the device still held, so the requirement that
    // actually named the new device was refused by a lease its own sibling had
    // just re-pinned. Releasing up front also matches what this module already
    // does for every other disposition, and acquiring first would conflict the
    // run against itself on an exclusive device claim.
    //
    // `keepWarm: true` keeps this on the one release path every other posture
    // release uses. It does not mean the old provider survives: the acquire that
    // follows finds a warm provider held for a DIFFERENT device and stops it
    // under its own identity before booting the requested one.
    const staleByParameters = context.states
      .filter((state) => state.desiredDisposition === 'acquired')
      .flatMap((state) => {
        const requirement = context.proofRequirements.find(
          (candidate) => candidate.capabilityId === state.capabilityId,
        );
        if (!requirement) return [];
        const wanted = requirement.parameters ?? {};
        return (context.leases.get(state.capabilityId) ?? []).filter(
          (lease) =>
            lease.state !== 'released' && !sameCapabilityParameters(lease.parameters, wanted),
        );
      });
    // A dependent pins its dependency: the registry refuses to release a lease
    // something else still needs, so releasing the device alone is retained and
    // the re-target silently does nothing. The dependent goes with it and is
    // reacquired by the loop below, which pulls the dependency in again on the
    // device the plan now names.
    // A worklist, not one pass: `dependencyLeaseIds` holds DIRECT dependencies
    // only, so a grandparent is reached solely through its parent. A single pass
    // would find it or not depending on map iteration order.
    const staleIds = new Set(staleByParameters.map((lease) => lease.id));
    const staleTargets = [...staleByParameters];
    const allLeases = [...context.leases.values()].flat();
    for (let index = 0; index < staleTargets.length; index += 1) {
      const stale = staleTargets[index]!;
      for (const lease of allLeases) {
        if (staleIds.has(lease.id) || lease.state === 'released') continue;
        if (!lease.dependencyLeaseIds.includes(stale.id)) continue;
        staleIds.add(lease.id);
        staleTargets.push(lease);
      }
    }
    // A re-target must not give up the device it holds until it knows it can
    // have the new one.
    //
    // The release below is unconditional and the acquire that follows it can be
    // refused with a scoped wait, because another slot holds the claim the plan
    // now names. That left the run with NEITHER device: it had released the one
    // it had in order to take a place in a queue. So the queue place is taken
    // here instead, off the registry's own conflict check, and a wait stops this
    // pass before anything is released. The drain's later reservation brings
    // preparation back through here, and by then the check passes — the claim is
    // held for this run, so there is nothing to queue behind.
    // Before the queue place and before the release: a device the machine does
    // not have can never be acquired, so taking a place in its queue or giving
    // up the held device for it are both wasted (MANUAL-000124).
    //
    // Scoped to the capabilities whose parameters this plan actually CHANGES —
    // `staleByParameters`, not every acquired state. A plan holding an iOS
    // simulator and an Android device, re-targeted only on the simulator, was
    // otherwise rejected outright naming the ANDROID capability whenever its
    // configured serial happened to be absent. The run's re-target died on a
    // device nobody touched. A capability the plan is not moving keeps whatever
    // it already holds, and its device is the acquire's problem, not this
    // guard's. (The sibling wait loop below is deliberately left broad:
    // enqueueing a claim the run already holds is a no-op, while a rejection is
    // not.)
    const retargetedCapabilities = new Set(staleByParameters.map((lease) => lease.capabilityId));
    if (retargetedCapabilities.size > 0 && this.deps.assertTargetInInventory) {
      for (const capabilityId of retargetedCapabilities) {
        const requirement = context.proofRequirements.find(
          (candidate) => candidate.capabilityId === capabilityId,
        );
        if (!requirement?.parameters) continue;
        const refusal = await this.deps.assertTargetInInventory(
          context.slotId,
          requirement.parameters,
        );
        if (!refusal) continue;
        return this.rejectedTransition(context, inProgress, {
          effects,
          failures,
          completed,
          rejection: {
            kind: 'device-unknown',
            capabilityId,
            machine: refusal.machine,
            key: refusal.key,
            identity: refusal.identity,
            nearest: refusal.nearest,
            reason: refusal.reason,
          },
        });
      }
    }
    if (staleTargets.length > 0 && this.deps.enqueueScopedClaimWaiter) {
      for (const state of context.states) {
        if (state.desiredDisposition !== 'acquired') continue;
        const requirement = context.proofRequirements.find(
          (candidate) => candidate.capabilityId === state.capabilityId,
        );
        if (!requirement) continue;
        const wait = await this.deps.enqueueScopedClaimWaiter({
          slotId: context.slotId,
          capabilityId: state.capabilityId,
          ownerRunId: context.run.id,
          ...(context.run.familyId ? { ownerFamilyId: context.run.familyId } : {}),
          proofRequirement: requirement,
          ...(requirement.parameters ? { parameters: requirement.parameters } : {}),
        });
        if (!wait) continue;
        return this.rejectedTransition(context, inProgress, {
          effects,
          failures,
          completed,
          rejection: {
            kind: 'capability-unavailable',
            capabilityId: state.capabilityId,
            reason: wait.reason,
            conflict: wait,
          },
        });
      }
    }
    if (staleTargets.length > 0) {
      const retargeted = await this.deps.releaseForPosture(
        context.slotId,
        staleTargets.map((lease) => ({ leaseId: lease.id, keepWarm: true })),
      );
      for (const effect of retargeted.effects) effects.add(effect);
      // A release that failed leaves the old device's state unknown. It is
      // recorded so the transition reports it; the acquires below then refuse on
      // their own, because the registry treats a lease with an unresolved
      // cleanup failure as still holding the provider.
      for (const failure of retargeted.failures) {
        failures.push({
          capabilityId: failure.capabilityId,
          leaseId: failure.leaseId,
          reason: `re-target release failed: ${failure.reason}`,
        });
      }
    }

    // Every requirement's parameters, keyed by capability, so a dependency
    // acquire resolves to the same device the plan names for it whatever order
    // this loop reaches things in.
    const dependencyParameters = context.proofRequirements.reduce<
      Record<string, Record<string, unknown>> | undefined
    >((accumulator, requirement) => {
      if (!requirement.parameters || Object.keys(requirement.parameters).length === 0) {
        return accumulator;
      }
      const next = accumulator ?? {};
      next[requirement.capabilityId] = requirement.parameters;
      return next;
    }, undefined);

    // A reserved claim is completed FIRST, before any other capability.
    //
    // The drain reserves one claim and hands the run back here to finish it. If
    // some other capability in the same plan hit its own scoped wait on the way,
    // this pass returned before ever reaching the reservation — which then sat
    // `acquiring`, holding a fleet claim for a run that was queued on something
    // else entirely, with nothing left to complete it. The reservation is this
    // pass's whole reason for existing, so it goes first and the rest of the
    // plan follows.
    const reservedCapabilityIds = new Set(
      context.status.leases
        .filter(
          (lease) =>
            lease.owner.runId === context.run.id &&
            lease.state === 'acquiring' &&
            lease.wait?.kind === 'scoped-claim',
        )
        .map((lease) => lease.capabilityId),
    );
    const acquireOrder =
      reservedCapabilityIds.size > 0
        ? [
            ...context.states.filter((state) => reservedCapabilityIds.has(state.capabilityId)),
            ...context.states.filter((state) => !reservedCapabilityIds.has(state.capabilityId)),
          ]
        : context.states;
    const acquireRequests: RuntimeCapabilityAcquireParams[] = [];
    for (const state of acquireOrder) {
      if (state.desiredDisposition !== 'acquired') continue;
      const requirement = context.proofRequirements.find(
        (candidate) => candidate.capabilityId === state.capabilityId,
      );
      if (!requirement) {
        // Already held and not part of a proof plan: nothing to acquire.
        completed += 1;
        continue;
      }
      acquireRequests.push({
        slotId: context.slotId,
        capabilityId: state.capabilityId,
        ownerRunId: context.run.id,
        ...(context.run.familyId ? { ownerFamilyId: context.run.familyId } : {}),
        proofRequirement: requirement,
        ...(requirement.parameters ? { parameters: requirement.parameters } : {}),
        // The WHOLE plan, so a capability reached as this one's dependency is
        // acquired with the device the plan names for it. This loop walks
        // capabilities in id order, and without it whichever capability came
        // first would pin its dependency to the slot's configured device and
        // the requirement that actually named a target would be refused.
        ...(dependencyParameters ? { dependencyParameters } : {}),
        // ADR-054: preparation must prove a retained provider is still alive.
        revalidateHealth: true,
        // A scoped claim held by another slot is contention, not a dead end:
        // the run takes a durable place in line and the work-graph reports it
        // as waiting on a resource until the holder releases.
        queueOnConflict: true,
      });
    }
    // Registry serialization makes the rollback set authoritative even when an
    // SDK recording admission acquires concurrently for the same run.
    const acquired = await this.deps.acquireCapabilities(acquireRequests);
    completed += acquired.completed;
    if (!acquired.ok) {
      failures.push(...acquired.cleanupFailures);
      return this.rejectedTransition(context, inProgress, {
        effects,
        failures,
        completed,
        rejection: {
          kind: 'capability-unavailable',
          capabilityId: acquired.capabilityId,
          reason: acquired.conflict.reason,
          conflict: acquired.conflict,
        },
      });
    }

    const refreshed = await this.refresh(context);
    if (warmDeferred.size > 0) {
      // The sweep declined to stop these because something still needs them, so
      // they are demonstrably up whatever the lease rows say.
      refreshed.states = refreshed.states.map((state) =>
        warmDeferred.has(state.capabilityId)
          ? {
              ...state,
              observedState: 'running' as const,
              reason: `${state.reason}; kept running because an active or warm dependent still needs it`,
            }
          : state,
      );
    }
    // A deferral is not a failure of the provider, but it is a failure of the
    // plan: desired `stopped` while the thing is demonstrably running is never
    // `applied`. It is reported as `partial` with the reason, like any other
    // stop that did not happen.
    for (const capabilityId of warmDeferred) {
      if (failures.some((failure) => failure.capabilityId === capabilityId)) continue;
      failures.push({
        capabilityId,
        reason: `kept running because an active or warm dependent still needs it`,
      });
    }
    const transition: ResourcePostureTransition = {
      ...inProgress,
      completedAt: this.now().toISOString(),
      // A cleanup failure never reports success, and the capability keeps its
      // unhealthy/unknown observed state with the provider's reason.
      outcome: failures.length > 0 ? 'partial' : 'applied',
      effects: [...effects],
      progress: { total: context.states.length, completed },
      failures,
    };
    const persisted = this.persist(refreshed, transition);
    return { ok: failures.length === 0, status: persisted, transition };
  }

  /**
   * Ask machine parking whether this one run may be released. Its verdict is the
   * only eligibility policy; nothing here reimplements it.
   */
  private async parkTarget(
    context: ResolvedContext,
  ): Promise<ParkTarget | { rejection: ResourcePostureRejection }> {
    const machine = await this.deps.machineForSlot(context.slotId);
    if (!machine) {
      return {
        rejection: {
          kind: 'invalid-request',
          reason: `slot '${context.slotId}' is not owned by a known machine`,
        },
      };
    }
    const preview = await this.deps.parkPreview({
      machine,
      mode: 'release',
      selector: { kind: 'include', runIds: [context.run.id] },
    });
    const entry = preview.runs.find((candidate) => candidate.runId === context.run.id);
    if (!entry || !entry.eligibility.eligible) {
      return {
        rejection: {
          kind: 'park-ineligible',
          code: entry?.eligibility.code ?? 'RUN_NOT_IN_PREVIEW',
          reason:
            entry?.eligibility.reason ??
            `run ${context.run.id} was not returned by the machine pause preview`,
          // Passed through, never re-derived: the gateway already knows the
          // probe budget and clients must not parse it back out of the reason.
          ...(entry?.eligibility.details ? { details: entry.eligibility.details } : {}),
        },
      };
    }
    return { machine, previewId: preview.previewId, generation: entry.generation };
  }

  private async applyParked(
    context: ResolvedContext,
    inProgress: ResourcePostureTransition,
    park: ParkTarget,
    priorState: RunResourcePostureState | undefined,
  ): Promise<RuntimePostureApplyResult> {
    const machine = park.machine;
    let execution: MachinePauseExecuteResult;
    try {
      execution = await this.deps.parkExecute({
        machine,
        mode: 'release',
        previewId: park.previewId,
        reviewedTargets: [{ runId: context.run.id, generation: park.generation }],
        operationId: inProgress.id,
      });
    } catch (error) {
      // Machine parking throws on a stale preview or a rejected batch. Both are
      // typed rejections the clients already render — not unhandled errors — but
      // they are different things: a rejected batch is a verdict about this run,
      // while a stale digest is a race with whatever touched the batch in
      // between, and the operator answers it by choosing `free-slot` again. They
      // carried the same code, so telling them apart meant matching the message.
      return this.rejectionResult(
        { runId: context.run.id, operationId: inProgress.id },
        this.planFrom(context),
        {
          kind: 'park-ineligible',
          code:
            error instanceof MachinePausePreviewStaleError
              ? MachineParkEligibilityCodes.machinePausePreviewStale
              : 'PARK_EXECUTE_REFUSED',
          reason: error instanceof Error ? error.message : String(error),
        },
        priorState,
      );
    }
    if (execution.outcome === 'failed') {
      // Parking ran and refused: nothing was stopped, so this is the same
      // situation as a thrown refusal and must not leave the run advertising
      // itself as parked with its worker reported stopped.
      return this.rejectionResult(
        { runId: context.run.id, operationId: inProgress.id },
        this.planFrom(context),
        {
          kind: 'park-ineligible',
          code: 'PARK_EXECUTE_FAILED',
          reason: `machine pause reported outcome 'failed' on ${machine}`,
        },
        priorState,
      );
    }
    const refreshed = await this.refresh(context);
    const transition: ResourcePostureTransition = {
      ...inProgress,
      completedAt: this.now().toISOString(),
      outcome: execution.outcome === 'complete' ? 'applied' : 'partial',
      effects: [`machine parking ${execution.outcome} on ${machine}`],
      progress: {
        total: context.states.length,
        completed: execution.outcome === 'complete' ? context.states.length : 0,
      },
      failures:
        execution.outcome === 'complete'
          ? []
          : [
              {
                capabilityId: 'machine-parking',
                reason: `machine pause outcome '${execution.outcome}'`,
              },
            ],
    };
    const persisted = this.persist(refreshed, transition);
    return { ok: execution.ok, status: persisted, transition };
  }

  private rejectionResult(
    request: Pick<ResourcePostureRequest, 'runId' | 'operationId'>,
    plan: ResourcePosturePlan,
    rejection: ResourcePostureRejection,
    /** Posture to restore when a write-ahead already advertised the attempt. */
    rollbackTo?: RunResourcePostureState,
  ): RuntimePostureApplyResult {
    const at = this.now().toISOString();
    const transition: ResourcePostureTransition = {
      id: request.operationId ?? this.newOperationId(),
      posture: plan.posture,
      policySource: plan.policySource,
      requestedAt: at,
      completedAt: at,
      outcome: 'rejected',
      effects: [],
      progress: { total: 0, completed: 0 },
      failures: [],
      rejection,
    };
    const run = this.deps.getRun(request.runId);
    if (!run) {
      return {
        ok: false,
        status: {
          posture: plan.posture,
          policySource: plan.policySource,
          capabilities: [],
          workerRetained: true,
          lastTransition: transition,
          recentTransitions: withTransition(undefined, transition),
          updatedAt: at,
        },
        transition,
      };
    }
    // A rejection changes no posture, but it must still be persisted: replay
    // looks up an operation id in the retained history, and an unrecorded
    // rejection would let a retry of that id execute for real later.
    const previous = rollbackTo ?? run.resourcePosture;
    const state: RunResourcePostureState = {
      ...(previous ?? this.emptyState(run)),
      lastTransition: transition,
      recentTransitions: withTransition(previous, transition),
      updatedAt: at,
    };
    const updated = this.deps.updateRun(run.id, { resourcePosture: state });
    this.deps.onRunUpdated?.(updated);
    return { ok: false, status: state, transition };
  }

  /**
   * Record that reconciliation could not run at all. Boundary callers must not
   * lose an unreachable catalog or provider to a log line: the failure lands on
   * the run's posture as a `failed` transition that status and reconnecting
   * clients render.
   */
  async recordFailure(
    runId: string,
    posture: ResourcePosture,
    reason: string,
    operationId?: string,
  ): Promise<RunResourcePostureState | null> {
    const run = this.deps.getRun(runId);
    if (!run) return null;
    const at = this.now().toISOString();
    const previous = run.resourcePosture;
    const transition: ResourcePostureTransition = {
      id: operationId ?? this.newOperationId(),
      posture,
      policySource: previous?.policySource ?? 'framework-default',
      ...(previous?.gateChoice ? { gateChoice: previous.gateChoice } : {}),
      requestedAt: at,
      completedAt: at,
      outcome: 'failed',
      effects: [],
      progress: { total: 0, completed: 0 },
      failures: [{ capabilityId: 'reconciler', reason }],
    };
    // The requested posture was never applied, so the run keeps whatever posture
    // it actually had; only the failed attempt is new information.
    const state: RunResourcePostureState = {
      ...(previous ?? this.emptyState(run)),
      lastTransition: transition,
      recentTransitions: withTransition(previous, transition),
      updatedAt: at,
    };
    const updated = this.deps.updateRun(runId, { resourcePosture: state });
    this.deps.onRunUpdated?.(updated);
    return state;
  }

  /**
   * Record that the park this run's `parked` posture described is over.
   *
   * Not a reconcile, deliberately: nothing is acquired, released, or warmed.
   * `machine.pause.restore` has already put the run back where the park found
   * it — at its operator wait with its worker live and the manifest's
   * capabilities reacquired — and all that is left is for the persisted posture
   * to stop saying `parked` with the worker stopped. Without this, every client
   * reads a restored run as parked with a dead worker.
   *
   * Not a wait-boundary reconcile either, for a reason that matters: a wait
   * boundary resolves the run's INHERITED gate choice, and the choice this run
   * carries is the `free-slot` that parked it. Reconciling here would park it
   * again the instant it came back.
   */
  async recordParkRestored(runId: string): Promise<RunResourcePostureState | null> {
    const run = this.deps.getRun(runId);
    if (!run) return null;
    const previous = run.resourcePosture;
    if (previous?.posture !== 'parked') return previous ?? null;
    const at = this.now().toISOString();
    const transition: ResourcePostureTransition = {
      id: this.newOperationId(),
      posture: 'operator-wait',
      policySource: 'framework-default',
      requestedAt: at,
      completedAt: at,
      outcome: 'applied',
      effects: ['machine park restored; the run is back at its operator wait'],
      progress: { total: 0, completed: 0 },
      failures: [],
    };
    const state: RunResourcePostureState = {
      ...previous,
      posture: 'operator-wait',
      policySource: 'framework-default',
      // The park stopped the worker; the restore reloaded it. Leaving this false
      // is the same lie as leaving the posture `parked`.
      workerRetained: true,
      lastTransition: transition,
      recentTransitions: withTransition(previous, transition),
      updatedAt: at,
    };
    const updated = this.deps.updateRun(runId, { resourcePosture: state });
    this.deps.onRunUpdated?.(updated);
    return state;
  }

  private emptyState(run: Run): RunResourcePostureState {
    return {
      posture: 'active',
      policySource: 'framework-default',
      ...(run.waitPolicy ? { waitPolicy: run.waitPolicy } : {}),
      capabilities: [],
      workerRetained: true,
      updatedAt: run.updatedAt,
    };
  }

  /**
   * End this pass with a rejection, from the live lease state.
   *
   * Always re-reads the status before persisting: a rejection is exactly when
   * the run's resource wait changed, and persisting the stale context would
   * report the queue place the pass started with rather than the one it now
   * holds.
   */
  private async rejectedTransition(
    context: ResolvedContext,
    inProgress: ResourcePostureTransition,
    detail: {
      effects: ReadonlySet<string>;
      failures: ResourcePostureTransitionFailure[];
      completed: number;
      rejection: ResourcePostureRejection;
    },
  ): Promise<RuntimePostureApplyResult> {
    const transition: ResourcePostureTransition = {
      ...inProgress,
      completedAt: this.now().toISOString(),
      outcome: 'rejected',
      effects: [...detail.effects],
      progress: { total: context.states.length, completed: detail.completed },
      failures: detail.failures,
      rejection: detail.rejection,
    };
    const refreshed = await this.refresh(context);
    const persisted = this.persist(refreshed, transition);
    return { ok: false, status: persisted, transition };
  }

  private persist(
    context: ResolvedContext,
    transition: ResourcePostureTransition,
    /**
     * Posture to record on the run instead of the requested one. The `parked`
     * write-ahead uses this to advertise the attempt through `lastTransition`
     * without claiming the run is already parked; machine parking may still
     * refuse it, and a refusal changes nothing.
     */
    posture: ResourcePosture = context.policy.posture,
  ): RunResourcePostureState {
    const resourceWait = resourceWaitFromStatus(context.status, context.run.id);
    // The operator's recorded choice survives a boundary that does not carry
    // one. Only a wait boundary resolves a gate choice, so every other pass —
    // validation preparation, and now the Gateway's own completion of a granted
    // claim — arrived with `policy.gateChoice` unset and erased the answer the
    // operator had already given. Nothing else re-derives it, so the next wait
    // that would have inherited it fell back to the framework default.
    const gateChoice = context.policy.gateChoice ?? context.run.resourcePosture?.gateChoice;
    const state: RunResourcePostureState = {
      posture,
      policySource: context.policy.policySource,
      ...(gateChoice ? { gateChoice } : {}),
      ...(context.run.waitPolicy ? { waitPolicy: context.run.waitPolicy } : {}),
      capabilities: context.states,
      // Derived from the lease, never carried forward. A wait that is over must
      // not survive on the run: the work-graph reads this field to decide the
      // node is blocked on a resource, and a stale copy would keep a granted
      // run reported as waiting forever.
      ...(resourceWait ? { resourceWait } : {}),
      // Nothing in this module can stop a worker; `parked` delegates that to
      // machine parking, which refuses gate-held runs.
      workerRetained: posture !== 'parked',
      lastTransition: transition,
      recentTransitions: withTransition(context.run.resourcePosture, transition),
      updatedAt: this.now().toISOString(),
    };
    if (!resourceWait) delete state.resourceWait;
    // Read and write with no await between: the steps array is replaced whole.
    const current = this.deps.getRun(context.run.id) ?? context.run;
    const { steps, heldStep } = claimWaitTiming(current, resourceWait, this.now().getTime());
    if (resourceWait && heldStep) resourceWait.heldStep = heldStep;
    const updated = this.deps.updateRun(context.run.id, {
      resourcePosture: state,
      ...(steps ? { steps } : {}),
    });
    this.deps.onRunUpdated?.(updated);
    return state;
  }

  /**
   * Preparation for a validation or recipe rerun has to prove its proof plan is
   * alive, and lease state is not that proof: a provider can die while the run
   * waits and the lease still reads `acquired`. So `active` with requirements
   * never takes the idempotent short-circuit — the acquire pass runs and
   * re-checks provider health.
   */
  private requiresFreshHealth(context: ResolvedContext): boolean {
    return context.policy.posture === 'active' && context.proofRequirements.length > 0;
  }

  private isIdempotent(context: ResolvedContext): boolean {
    if (this.requiresFreshHealth(context)) return false;
    const persisted = context.run.resourcePosture;
    if (persisted?.posture !== context.policy.posture) return false;
    // `parked` is the one posture this module does not own — machine parking
    // does, and its record is the authority. A run whose park was restored or
    // cancelled is NOT parked however the persisted posture still reads, and
    // short-circuiting there refuses to park it ever again: the operator picks
    // `free-slot` at the next gate and gets a silent no-op.
    if (context.policy.posture === 'parked' && !hasLiveParkRecord(context.run)) return false;
    return context.states.every((state) => dispositionSatisfied(state.desiredDisposition, state));
  }

  /**
   * Every lease this posture owns, grouped by capability and never collapsed:
   * two sibling family runs can each hold a lease on the same capability, and a
   * family terminal has to release both. Collapsing them would leave one
   * acquired while status claimed the capability was stopped.
   */
  private leasesForRun(
    run: Run,
    status: RuntimeCapabilityStatusResult,
    posture: ResourcePosture,
    ownerOnly = false,
  ): Map<string, RuntimeCapabilityLease[]> {
    const includeFamily = !ownerOnly && posture === 'terminal' && Boolean(run.familyId);
    const owned = status.leases.filter(
      (lease) =>
        lease.owner.runId === run.id || (includeFamily && lease.owner.familyId === run.familyId),
    );
    const byCapability = new Map<string, RuntimeCapabilityLease[]>();
    for (const lease of owned) {
      const group = byCapability.get(lease.capabilityId) ?? [];
      group.push(lease);
      byCapability.set(lease.capabilityId, group);
    }
    for (const group of byCapability.values()) {
      group.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    }
    return byCapability;
  }

  private capabilityState(
    capabilityId: string,
    desired: ResourcePostureDesiredDisposition,
    source: ResourcePosturePolicySource,
    reason: string,
    group: RuntimeCapabilityLease[] | undefined,
    entry: RuntimeCapabilityCatalogEntry | undefined,
    nowMs: number,
  ): ResourcePostureCapabilityState {
    const leases = group ?? [];
    const observed = leases.map((lease) => observedStateForLease(lease, nowMs));
    // A capability is only stopped when no sibling lease still holds it, and a
    // cleanup failure always outranks a sibling that looks healthy.
    const failed = leases.find((lease) => lease.cleanupFailure);
    const observedState: ResourcePostureObservedState = failed
      ? 'unhealthy'
      : observed.includes('unhealthy')
        ? 'unhealthy'
        : observed.includes('transitioning')
          ? 'transitioning'
          : observed.includes('running')
            ? 'running'
            : observed.includes('unknown')
              ? 'unknown'
              : 'stopped';
    // Report the lease that still holds the provider, not merely the newest.
    const holder =
      leases.find((lease, index) => observed[index] === 'running') ?? failed ?? leases[0];
    const warmUntil = leases
      .map((lease) => lease.keepWarmUntil)
      .filter((value): value is string => Boolean(value && Date.parse(value) > nowMs))
      .sort()
      .at(-1);
    const lastCheckedAt = [holder?.health.checkedAt, failed?.health.checkedAt]
      .filter((value): value is string => Boolean(value))
      .sort((left, right) => Date.parse(right) - Date.parse(left))[0];
    return {
      capabilityId,
      desiredDisposition: desired,
      observedState,
      policySource: source,
      reason,
      ...(holder?.id ? { leaseId: holder.id } : {}),
      ...(holder?.owner ? { owner: holder.owner } : {}),
      // The device this lease actually resolved to, which is the slot's
      // configured one until something re-targets it (ADR-054 item 3).
      ...(runtimeCapabilityTargetFromParameters(holder?.parameters)
        ? { target: runtimeCapabilityTargetFromParameters(holder?.parameters) }
        : {}),
      ...(warmUntil ? { warmUntil } : {}),
      ...(holder?.updatedAt ? { lastTransitionAt: holder.updatedAt } : {}),
      ...(lastCheckedAt ? { lastCheckedAt } : {}),
      releaseEffects: entry ? [...entry.releaseEffects] : [],
      ...(failed?.cleanupFailure ? { cleanupFailure: failed.cleanupFailure } : {}),
    };
  }

  private async resolve(
    request: ResourcePostureRequest,
  ): Promise<
    | { context: ResolvedContext }
    | { rejection: ResourcePostureRejection; plan: ResourcePosturePlan }
  > {
    const run = this.deps.getRun(request.runId);
    if (!run) {
      const rejection: ResourcePostureRejection = {
        kind: 'invalid-request',
        reason: `Run not found: ${request.runId}`,
      };
      return { rejection, plan: this.emptyPlan(request.runId, null, request.posture, rejection) };
    }
    if (!run.slotId) {
      const rejection: ResourcePostureRejection = {
        kind: 'invalid-request',
        reason: `run ${run.id} has no assigned slot`,
      };
      return { rejection, plan: this.emptyPlan(run.id, null, request.posture, rejection) };
    }
    const posture = request.posture ?? run.resourcePosture?.posture ?? 'active';
    const status = await this.deps.capabilityStatus(run.slotId);
    const leases = this.leasesForRun(run, status, posture, request.ownerOnly);
    const proofRequirements =
      request.proofRequirements ?? status.proofPlans[run.id]?.requirements ?? [];
    const projectActiveSlotCountOnMachine =
      posture === 'operator-wait' && this.deps.projectActiveSlotCountForSlot
        ? await this.deps.projectActiveSlotCountForSlot(run.slotId, run.project)
        : undefined;
    let retainWarmInfraForSameProject = false;
    if (
      (posture === 'operator-wait' || posture === 'parked') &&
      this.deps.hasQueuedSameProjectWork
    ) {
      const machine = await this.deps.machineForSlot(run.slotId);
      if (machine) {
        const queuedSameProject = await this.deps.hasQueuedSameProjectWork(
          run.project,
          machine,
          run.id,
        );
        if (queuedSameProject) {
          const pressure = await this.deps.pressureForMachine?.(machine);
          retainWarmInfraForSameProject = shouldRetainWarmInfraForSameProject({
            queuedSameProject,
            pressure,
          });
        }
      }
    }
    const policy = resolveEffectivePosturePolicy({
      posture,
      ...(request.gateChoice ? { gateChoice: request.gateChoice } : {}),
      ...(run.waitPolicy ? { waitPolicy: run.waitPolicy } : {}),
      ...(status.posture ? { projectPosture: status.posture } : {}),
      ...(projectActiveSlotCountOnMachine !== undefined ? { projectActiveSlotCountOnMachine } : {}),
      ...(request.suppressAutoFreeSlot ? { suppressAutoFreeSlot: true } : {}),
      ...(retainWarmInfraForSameProject ? { retainWarmInfraForSameProject: true } : {}),
      catalog: status.catalog,
      proofRequirements,
      capabilityIds: [...leases.keys()],
    });
    const nowMs = this.now().getTime();
    const byId = new Map(status.catalog.map((entry) => [entry.id, entry]));
    const states = [...policy.perCapability.entries()].map(([capabilityId, decision]) =>
      this.capabilityState(
        capabilityId,
        decision.desired,
        decision.source,
        decision.reason,
        leases.get(capabilityId),
        byId.get(capabilityId),
        nowMs,
      ),
    );
    return {
      context: {
        run,
        ownerOnly: request.ownerOnly,
        slotId: run.slotId,
        status,
        policy,
        states,
        leases,
        proofRequirements,
      },
    };
  }

  /** Re-read provider state so a reported disposition never outruns reality. */
  private async refresh(context: ResolvedContext): Promise<ResolvedContext> {
    const run = this.deps.getRun(context.run.id) ?? context.run;
    const status = await this.deps.capabilityStatus(context.slotId);
    const leases = this.leasesForRun(run, status, context.policy.posture, context.ownerOnly);
    const nowMs = this.now().getTime();
    const byId = new Map(status.catalog.map((entry) => [entry.id, entry]));
    const states = context.states.map((state) =>
      this.capabilityState(
        state.capabilityId,
        state.desiredDisposition,
        state.policySource,
        state.reason,
        leases.get(state.capabilityId),
        byId.get(state.capabilityId),
        nowMs,
      ),
    );
    return { ...context, run, status, leases, states };
  }

  private planFrom(context: ResolvedContext): ResourcePosturePlan {
    const effects = new Set<string>();
    for (const state of context.states) {
      if (state.desiredDisposition === 'stopped') {
        for (const effect of state.releaseEffects) effects.add(effect);
      }
    }
    const held = (state: ResourcePostureCapabilityState) => Boolean(state.leaseId);
    return {
      runId: context.run.id,
      slotId: context.slotId,
      posture: context.policy.posture,
      policySource: context.policy.policySource,
      reason: context.policy.reason,
      acquire: context.states.filter(
        (state) =>
          state.desiredDisposition === 'acquired' && !dispositionSatisfied('acquired', state),
      ),
      retain: context.states.filter(
        (state) =>
          state.desiredDisposition === 'acquired' && dispositionSatisfied('acquired', state),
      ),
      warm: context.states.filter((state) => state.desiredDisposition === 'warm'),
      stop: context.states.filter((state) => state.desiredDisposition === 'stopped' && held(state)),
      effects: [...effects],
    };
  }

  private emptyPlan(
    runId: string,
    slotId: string | null,
    posture: ResourcePosture | undefined,
    rejection: ResourcePostureRejection,
  ): ResourcePosturePlan {
    return {
      runId,
      slotId,
      posture: posture ?? 'active',
      policySource: 'framework-default',
      reason: rejection.reason,
      acquire: [],
      retain: [],
      warm: [],
      stop: [],
      effects: [],
      rejection,
    };
  }
}
