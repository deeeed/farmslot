import type { DispatchPreviewParams, PriorQaReference, SlotStatus } from '@farmslot/protocol';

import { registeredSlotRefusal } from '../../fleet/registered-machines.js';
import {
  slotCapabilityBlocker,
  type SlotCapabilityCatalogs,
} from '../../run-engine/slot-capability-requirements.js';
import type { AutomaticSlotLoad } from '../pressure-admission.js';

import {
  companionResourceBlocker,
  isFreeSlot,
  type ParkPreservedWorkspace,
  physicalDevicePolicyBlocker,
  projectFlowDefault,
  type SlotScoringProjectConfig,
  unattachedDeviceBlocker,
} from './state.js';

export interface SlotSelectionPlan {
  priorQa?: PriorQaReference;
  params: DispatchPreviewParams;
  projectConfigs?: Readonly<Record<string, SlotScoringProjectConfig>>;
}

export interface SlotSelectionRefusal {
  refusal: string;
}

export type SlotSelectionPlans = ReadonlyMap<string, SlotSelectionPlan | SlotSelectionRefusal>;

export interface SlotSelectionOptions {
  priorQa?: PriorQaReference;
  requiredCapabilities?: readonly string[];
  capabilityCatalogs?: SlotCapabilityCatalogs;
  allowedSlots?: string[] | null;
  targetBranch?: string | null;
  /** Requested base commit SHA (or startRef) for warm-build slot affinity. */
  baseSha?: string | null;
  startRef?: string | null;
  releasableBranchHolderIds?: ReadonlySet<string>;
  familyId?: string | null;
  lane?: string | null;
  variant?: string | null;
  requiredPrepareProfile?: string | null;
  projectConfigs?: Readonly<Record<string, SlotScoringProjectConfig>>;
  pressureRejectedMachines?: ReadonlySet<string>;
  automaticLoads?: ReadonlyMap<string, AutomaticSlotLoad>;
  /**
   * Caller intent before internal narrowing: an explicit slot or a one-slot operator
   * allowlist (ADR-054 `isPinnedSlotSelection`). Exempts the physical device policy.
   */
  pinnedSlotSelection?: boolean;
  parkPreservedSlotIds?: ReadonlyMap<string, ParkPreservedWorkspace[]>;
  skipPrepare?: boolean;
  plans?: SlotSelectionPlans;
  /** Selects the candidate project's `defaults` entry when neither run nor slot names a runner. */
  flowType?: string | null;
  /** The run's runner override and model, checked against the slot's node by `modelNodeBlocker`. */
  runner?: string | null;
  model?: string | null;
  /** Per-node runner catalog check (`runnerModelNodeBlocker`); absent skips it. */
  modelNodeBlocker?: (runner: string, model: string, machine: string) => string | null;
  /** Prefer a node that last listed the model; never refuses a candidate. */
  modelNodePreference?: (runner: string, model: string, machine: string) => boolean;
}

/** Fresh catalog evidence may refuse a model on a node. */
export function slotModelNodeBlocker(
  slot: Pick<SlotStatus, 'machine' | 'runner'>,
  options?: Pick<SlotSelectionOptions, 'runner' | 'model' | 'modelNodeBlocker'>,
): string | null {
  if (!options?.model || !options.modelNodeBlocker) return null;
  return options.modelNodeBlocker(options.runner || slot.runner || '', options.model, slot.machine);
}

/** One candidate context supplies eligibility and score; a missing scoped plan refuses. */
export function slotSelectionOptionsFor(
  slot: Pick<SlotStatus, 'slot' | 'runner' | 'project'>,
  fallback: SlotSelectionOptions = {},
): SlotSelectionOptions | undefined {
  if (!fallback.plans) return withProjectFlowDefault(slot, fallback);
  const plan = fallback.plans.get(slot.slot);
  if (!plan || 'refusal' in plan) return undefined;
  return withProjectFlowDefault(slot, {
    ...fallback,
    ...plan.params,
    priorQa: plan.priorQa ?? fallback.priorQa,
    targetBranch: plan.params.targetBranch ?? fallback.targetBranch,
    baseSha: plan.params.baseSha ?? fallback.baseSha,
    requiredPrepareProfile: plan.params.prepareProfile ?? null,
    skipPrepare: plan.params.skipPrepare,
    projectConfigs: plan.projectConfigs,
  });
}

/**
 * A run and slot that name no runner launch with the candidate project's flow default, so
 * eligibility, ranking and the preview check the model that will actually run.
 */
function withProjectFlowDefault(
  slot: Pick<SlotStatus, 'runner' | 'project'>,
  options: SlotSelectionOptions,
): SlotSelectionOptions {
  if (options.runner || slot.runner) return options;
  const flowDefault = projectFlowDefault(
    options.projectConfigs?.[slot.project]?.defaults,
    options.flowType,
  );
  if (!flowDefault?.runner) return options;
  return { ...options, runner: flowDefault.runner, model: options.model || flowDefault.model };
}

export function automaticSlotLoadBlocker(
  slot: Pick<SlotStatus, 'machine'>,
  options?: Pick<SlotSelectionOptions, 'automaticLoads'>,
): string | null {
  const load = options?.automaticLoads?.get(slot.machine);
  return load?.skipped ? load.reason : null;
}

export interface SlotLoadWait {
  reason: string;
  slotId: string;
}

/** No slot in the requested scope can take the dispatch now; the message says why. */
export class NoDispatchableSlotError extends Error {}

export class AutomaticSlotLoadWaitError extends NoDispatchableSlotError {
  constructor(
    message: string,
    readonly wait: SlotLoadWait,
  ) {
    super(message);
  }
}

export function slotBranchCheckoutBlocker(
  slot: SlotStatus,
  slots: readonly SlotStatus[],
  targetBranch?: string | null,
  releasableBranchHolderIds?: ReadonlySet<string>,
): SlotStatus | null {
  if (!targetBranch || !slot.linkedWorktree || slot.branch === targetBranch) return null;
  return (
    slots.find(
      (other) =>
        other.slot !== slot.slot &&
        other.project === slot.project &&
        other.machine === slot.machine &&
        !releasableBranchHolderIds?.has(other.slot) &&
        other.linkedWorktree &&
        other.branch === targetBranch,
    ) ?? null
  );
}

export function validateSlotForTargetBranch(
  slot: SlotStatus,
  slots: readonly SlotStatus[],
  targetBranch?: string | null,
  options?: { allowWorking?: boolean; releasableBranchHolderIds?: ReadonlySet<string> },
): string | null {
  const baseError = validateSlot(slot, options);
  if (baseError) return baseError;
  const blocker = slotBranchCheckoutBlocker(
    slot,
    slots,
    targetBranch,
    options?.releasableBranchHolderIds,
  );
  if (!blocker) return null;
  return `Branch ${targetBranch} is already checked out by linked worktree slot ${blocker.slot}`;
}

export function validateSlotForDispatch(
  slot: SlotStatus,
  slots: readonly SlotStatus[],
  options?: {
    targetBranch?: string | null;
    /** Requested base commit SHA (or startRef) for warm-build slot affinity. */
    baseSha?: string | null;
    startRef?: string | null;
    releasableBranchHolderIds?: ReadonlySet<string>;
    requiredPrepareProfile?: string | null;
    allowWorking?: boolean;
    skipPrepare?: boolean;
    requiredCapabilities?: readonly string[];
    capabilityCatalogs?: SlotCapabilityCatalogs;
    automaticLoads?: ReadonlyMap<string, AutomaticSlotLoad>;
    /**
     * An operator-named slot (a pin or a pick). Fleet device health can be minutes
     * old, so a phone plugged back in is left to dispatch's own live check.
     */
    explicitSlot?: boolean;
    projectConfigs?: Readonly<Record<string, SlotScoringProjectConfig>>;
    pinnedSlotSelection?: boolean;
  } & Pick<SlotSelectionOptions, 'runner' | 'model' | 'modelNodeBlocker'>,
): string | null {
  return (
    automaticSlotLoadBlocker(slot, options) ??
    validateSlotForTargetBranch(slot, slots, options?.targetBranch, {
      allowWorking: options?.allowWorking,
      releasableBranchHolderIds: options?.releasableBranchHolderIds,
    }) ??
    companionResourceBlocker(slot, options?.requiredPrepareProfile) ??
    (options?.explicitSlot
      ? null
      : (unattachedDeviceBlocker(slot) ?? physicalDevicePolicyBlocker(slot, options))) ??
    slotCapabilityBlocker(slot.slot, options?.requiredCapabilities, options?.capabilityCatalogs) ??
    slotModelNodeBlocker(slot, options) ??
    slotRepoBlocker(slot, options)
  );
}

/** Only transient automatic load exclusion can use the engine's queue/reselection path. */
export function automaticSlotLoadWait(
  slot: SlotStatus,
  slots: SlotStatus[],
  options?: SlotSelectionOptions,
): SlotLoadWait | null {
  const reason = automaticSlotLoadBlocker(slot, options);
  if (
    !reason ||
    !isFreeSlot(slot) ||
    options?.pressureRejectedMachines?.has(slot.machine) ||
    validateSlotForDispatch(slot, slots, { ...options, automaticLoads: undefined })
  ) {
    return null;
  }
  return { slotId: slot.slot, reason: `Waiting for node load: ${reason}` };
}

/**
 * Why prepare cannot run in this slot's repo (fleet refresh's `repoBlocker`),
 * or null. A run that skips prepare keeps the slot's checkout, so the blocker
 * does not apply to it.
 */
export function slotRepoBlocker(
  slot: Pick<SlotStatus, 'repoBlocker'>,
  options?: { skipPrepare?: boolean },
): string | null {
  if (options?.skipPrepare || !slot.repoBlocker) return null;
  return `Slot repo cannot prepare: ${slot.repoBlocker}`;
}

export function validateSlot(
  slot: SlotStatus,
  options?: { allowWorking?: boolean },
): string | null {
  const ownerOnly = registeredSlotRefusal(slot.slot);
  if (ownerOnly) return ownerOnly;
  if (slot.lifecycle === 'disabled' || slot.enabled === false)
    return slot.repoBlocker ?? 'Slot is disabled';
  if (slot.manualReservation)
    return `Slot is reserved by manual session ${slot.manualReservation.sessionId}`;
  if (slot.lifecycle === 'manual') return 'Slot is in manual mode';
  if (slot.agent === 'working' && !options?.allowWorking) return 'Agent is working';
  if (slot.lifecycle === 'busy') return `Slot is busy (${slot.phase ?? 'unknown'})`;
  return null;
}

interface SlotIdentityFields {
  runId?: string | null;
  ticket?: string | null;
  flow?: string | null;
  familyId?: string | null;
  lane?: string | null;
  variant?: string | null;
}

function optionalFieldMatches(a?: string | null, b?: string | null): boolean {
  return !a || !b || a === b;
}

function strictFieldMatches(
  strict: boolean,
  existingVal?: string | null,
  requestedVal?: string | null,
  nullishEqual = false,
): boolean {
  if (!strict) return optionalFieldMatches(existingVal, requestedVal);
  return nullishEqual
    ? (existingVal ?? null) === (requestedVal ?? null)
    : existingVal === requestedVal;
}

function matchesSlotIdentity(
  existing: SlotIdentityFields,
  requested: SlotIdentityFields,
  strictComparison: boolean,
): boolean {
  const sameLane = strictFieldMatches(strictComparison, existing.lane, requested.lane);
  const sameVariant = strictFieldMatches(
    strictComparison,
    existing.variant,
    requested.variant,
    true,
  );
  const sameFamilyFollowUp = Boolean(
    existing.familyId &&
    requested.familyId &&
    existing.familyId === requested.familyId &&
    sameLane &&
    sameVariant,
  );
  if (sameFamilyFollowUp) return true;
  const sameTaskFamily = optionalFieldMatches(existing.ticket, requested.ticket);
  const sameFlow = optionalFieldMatches(existing.flow, requested.flow);
  const sameFamilyIdentity = strictFieldMatches(
    strictComparison,
    existing.familyId,
    requested.familyId,
  );
  return sameTaskFamily && sameFlow && sameFamilyIdentity && sameLane && sameVariant;
}

export function evaluateSlotIdentityPolicy(
  existing: SlotIdentityFields,
  requested: SlotIdentityFields & {
    /**
     * When set, the requested run was forked from a known sibling run
     * (collision-redirect or "Re-run alongside"). Allows landing on a fresh
     * (all-null) slot — the parent reference is the legitimacy signal that
     * stands in for the missing slot identity. Without this, the strict-comparison
     * branch below would block every forked comparison from claiming a freshly
     * prepared slot.
     */
    parentRunId?: string | null;
  },
  mode?: 'interactive' | 'autonomous' | 'validation',
): { action: 'allow' | 'warn' | 'scrub' | 'block'; strictComparison: boolean } {
  const strictComparison = requested.lane === 'comparison';
  const sameRun = strictComparison
    ? Boolean(existing.runId && requested.runId && existing.runId === requested.runId)
    : optionalFieldMatches(existing.runId, requested.runId);
  if (sameRun) return { action: 'allow', strictComparison };

  const slotIsFresh = !existing.runId && !existing.familyId && !existing.lane;
  if (strictComparison && slotIsFresh && (requested.parentRunId || requested.familyId)) {
    // Comparison run landing on a freshly-prepared slot. A `parentRunId`
    // proves a legitimate fork; a `familyId` proves a legitimate sibling
    // cluster (or the family root, where familyId == runId). A fully-null
    // slot has no residual identity to clash with, so allow the claim.
    return { action: 'allow', strictComparison };
  }
  const rejectAction = mode === 'validation' ? 'scrub' : 'block';
  if (strictComparison && (!existing.runId || !existing.familyId || !existing.lane)) {
    return { action: rejectAction, strictComparison };
  }
  if (matchesSlotIdentity(existing, requested, strictComparison)) {
    const legacyIdentity = !strictComparison && (!existing.familyId || !existing.lane);
    return { action: legacyIdentity ? 'warn' : 'allow', strictComparison };
  }
  return { action: rejectAction, strictComparison };
}

export function buildSlotClaimStatus(params: {
  runId?: string | null;
  taskId: string;
  flowSubdir: string;
  taskFolderId: string;
  flowType: string | null;
  mode?: 'interactive' | 'autonomous' | 'validation';
  runner: string;
  model: string;
  currentRun?: { familyId?: string | null; lane?: string | null; variant?: string | null } | null;
  fallbackLane?: string | null;
  fallbackVariant?: string | null;
}) {
  return {
    lifecycle: 'busy',
    phase: 'dispatching',
    task_id: params.taskId,
    task_file: `${params.flowSubdir}/${params.taskFolderId}`,
    current_run_id: params.runId ?? null,
    current_flow_type: params.flowType || null,
    current_ticket_or_pr: params.taskId,
    current_mode: params.mode ?? null,
    current_family_id: params.currentRun?.familyId ?? null,
    current_lane: params.currentRun?.lane ?? params.fallbackLane ?? null,
    current_variant: params.currentRun?.variant ?? params.fallbackVariant ?? null,
    dispatched_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    completed_at: null,
    runner: params.runner,
    model: params.model,
  };
}
