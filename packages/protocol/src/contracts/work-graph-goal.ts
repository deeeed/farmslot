import type { NodeFailurePolicy } from './work-graph.js';

/**
 * ADR-078 bounded AFK goal envelope persisted on a WorkGraph. Activation needs an explicit
 * operator approval bound to the exact policy digest, and any cap expansion drops the goal back
 * to `draft` (fail-closed, ADR-051) while the last approved envelope keeps holding dispatch.
 *
 * Caps are admission limits: they decide whether the next graph row may take a slot. Work
 * already running when a spend or duration cap is reached is left to finish; nothing is killed.
 */
export type WorkGraphGoalState = 'draft' | 'active' | 'paused' | 'exhausted';
export type WorkGraphGoalWaitPolicy = 'free-slot';

export const WORK_GRAPH_GOAL_ACTIVATION_PHRASE = 'ACTIVATE AFK GOAL';
export const WORK_GRAPH_GOAL_MAX_SLOTS = 8;
export const WORK_GRAPH_GOAL_MAX_SPEND_USD = 10_000;
export const WORK_GRAPH_GOAL_MAX_DURATION_MIN = 7 * 24 * 60;

export interface WorkGraphGoalApproval {
  approvedByPrincipalId: string;
  approvedByPrincipalGeneration?: number;
  approvedAt: string;
  /** Digest of the exact caps the operator approved. */
  policyDigest: string;
}

export interface WorkGraphGoalUsage {
  /** Goal runs currently holding a slot (parked/off-slot runs excluded) plus claimed queue rows. */
  inFlightSlots: number;
  spentUsd: number;
  elapsedMin: number;
  observedAt: string;
}

export interface WorkGraphGoalCaps {
  maxConcurrentSlots: number;
  waitPolicy: WorkGraphGoalWaitPolicy;
  onFailure: NodeFailurePolicy;
  graduateToLongTermPrMonitor?: boolean;
  maxSpendUsd?: number;
  maxDurationMin?: number;
}

/** The approved envelope that still binds dispatch while an expanded draft awaits approval. */
export interface WorkGraphGoalHeld {
  caps: WorkGraphGoalCaps;
  /** Goal state when the expansion was saved; `paused` and `exhausted` keep holding all rows. */
  state: Exclude<WorkGraphGoalState, 'draft'>;
  exhaustedReason?: string;
}

export interface WorkGraphExecutionPolicy extends WorkGraphGoalCaps {
  state: WorkGraphGoalState;
  /** Present on a `draft` that expanded an approved goal; cleared by the next activation. */
  held?: WorkGraphGoalHeld;
  approval?: WorkGraphGoalApproval;
  activatedAt?: string;
  exhaustedReason?: string;
  usage?: WorkGraphGoalUsage;
  updatedAt: string;
}

export interface WorkGraphGoalConfigureInput {
  graphId: string;
  maxConcurrentSlots: number;
  waitPolicy?: WorkGraphGoalWaitPolicy;
  onFailure?: NodeFailurePolicy;
  graduateToLongTermPrMonitor?: boolean;
  /** `null` clears the cap. Clearing or raising a cap is an expansion. */
  maxSpendUsd?: number | null;
  maxDurationMin?: number | null;
}

export interface WorkGraphGoalActivateInput {
  graphId: string;
  /** Digest shown to the operator; must equal the current draft's digest. */
  policyDigest: string;
  /** Must equal `WORK_GRAPH_GOAL_ACTIVATION_PHRASE`. */
  typedPhrase: string;
}

type Result<T> = { ok: true; value: T } | { ok: false; error: string };

const FAILURE_POLICIES: readonly NodeFailurePolicy[] = ['isolate', 'skip-dependents', 'halt'];

function boundedNumber(
  value: unknown,
  name: string,
  max: number,
  integer: boolean,
): Result<number | undefined> {
  if (value === undefined || value === null) return { ok: true, value: undefined };
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > max)
    return { ok: false, error: `${name} must be a number in (0, ${max}]` };
  if (integer && !Number.isInteger(value))
    return { ok: false, error: `${name} must be an integer` };
  return { ok: true, value };
}

/** Validates a configure request into caps; unknown policy values fail closed. */
export function parseWorkGraphGoalCaps(
  input: WorkGraphGoalConfigureInput,
): Result<WorkGraphGoalCaps> {
  const slots = boundedNumber(
    input.maxConcurrentSlots,
    'maxConcurrentSlots',
    WORK_GRAPH_GOAL_MAX_SLOTS,
    true,
  );
  if (!slots.ok) return slots;
  if (slots.value === undefined) return { ok: false, error: 'maxConcurrentSlots is required' };
  if (input.waitPolicy !== undefined && input.waitPolicy !== 'free-slot')
    return { ok: false, error: "waitPolicy must be 'free-slot'" };
  const onFailure = input.onFailure ?? 'isolate';
  if (!FAILURE_POLICIES.includes(onFailure))
    return { ok: false, error: 'onFailure must be isolate, skip-dependents, or halt' };
  if (
    input.graduateToLongTermPrMonitor !== undefined &&
    typeof input.graduateToLongTermPrMonitor !== 'boolean'
  )
    return { ok: false, error: 'graduateToLongTermPrMonitor must be a boolean' };
  const spend = boundedNumber(
    input.maxSpendUsd,
    'maxSpendUsd',
    WORK_GRAPH_GOAL_MAX_SPEND_USD,
    false,
  );
  if (!spend.ok) return spend;
  const duration = boundedNumber(
    input.maxDurationMin,
    'maxDurationMin',
    WORK_GRAPH_GOAL_MAX_DURATION_MIN,
    true,
  );
  if (!duration.ok) return duration;
  return {
    ok: true,
    value: {
      maxConcurrentSlots: slots.value,
      waitPolicy: 'free-slot',
      onFailure,
      ...(input.graduateToLongTermPrMonitor ? { graduateToLongTermPrMonitor: true } : {}),
      ...(spend.value !== undefined ? { maxSpendUsd: spend.value } : {}),
      ...(duration.value !== undefined ? { maxDurationMin: duration.value } : {}),
    },
  };
}

/** Stable, isomorphic digest (FNV-1a, 2x32-bit) of the approval-relevant caps. */
export function workGraphGoalPolicyDigest(caps: WorkGraphGoalCaps): string {
  const canonical = JSON.stringify([
    caps.maxConcurrentSlots,
    caps.waitPolicy,
    caps.onFailure,
    caps.graduateToLongTermPrMonitor === true,
    caps.maxSpendUsd ?? null,
    caps.maxDurationMin ?? null,
  ]);
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ canonical.length;
  for (let index = 0; index < canonical.length; index += 1) {
    const code = canonical.charCodeAt(index);
    a = Math.imul(a ^ code, 0x01000193) >>> 0;
    b = Math.imul(b ^ code, 0x5bd1e995) >>> 0;
  }
  return `goal-${a.toString(16).padStart(8, '0')}${b.toString(16).padStart(8, '0')}`;
}

function raisesCap(previous: number | undefined, next: number | undefined): boolean {
  if (previous === undefined) return false;
  return next === undefined || next > previous;
}

/**
 * True when `next` grants more authority than `previous`: more slots, a higher or removed
 * spend/duration cap, a softer failure policy, or newly enabled PR graduation.
 */
export function isWorkGraphGoalExpansion(
  previous: WorkGraphGoalCaps,
  next: WorkGraphGoalCaps,
): boolean {
  const failureRank: Record<NodeFailurePolicy, number> = {
    halt: 0,
    'skip-dependents': 1,
    isolate: 2,
  };
  return (
    next.maxConcurrentSlots > previous.maxConcurrentSlots ||
    raisesCap(previous.maxSpendUsd, next.maxSpendUsd) ||
    raisesCap(previous.maxDurationMin, next.maxDurationMin) ||
    failureRank[next.onFailure] > failureRank[previous.onFailure] ||
    (next.graduateToLongTermPrMonitor === true && previous.graduateToLongTermPrMonitor !== true)
  );
}

/** Returns the stop reason once spend or duration reached its cap, else `undefined`. */
export function workGraphGoalExhaustedReason(
  caps: WorkGraphGoalCaps,
  usage: Pick<WorkGraphGoalUsage, 'spentUsd' | 'elapsedMin'>,
): string | undefined {
  if (caps.maxSpendUsd !== undefined && usage.spentUsd >= caps.maxSpendUsd)
    return `Spend cap reached ($${usage.spentUsd.toFixed(2)} of $${caps.maxSpendUsd.toFixed(2)})`;
  if (caps.maxDurationMin !== undefined && usage.elapsedMin >= caps.maxDurationMin)
    return `Duration cap reached (${Math.floor(usage.elapsedMin)} of ${caps.maxDurationMin} min)`;
  return undefined;
}

/**
 * Why a goal holds one more dispatch, or `undefined` when it may take a slot. A fresh `draft`
 * has no authority to constrain or expand. A draft that expanded an approved goal keeps that
 * approved envelope in force until the new digest is approved; `paused` and `exhausted` hold.
 */
export function workGraphGoalDispatchHold(
  policy: Pick<
    WorkGraphExecutionPolicy,
    'state' | 'maxConcurrentSlots' | 'exhaustedReason' | 'held'
  >,
  inFlightSlots: number,
): string | undefined {
  if (policy.state === 'draft') {
    if (!policy.held) return undefined;
    const held = workGraphGoalDispatchHold(
      {
        state: policy.held.state,
        maxConcurrentSlots: policy.held.caps.maxConcurrentSlots,
        exhaustedReason: policy.held.exhaustedReason,
      },
      inFlightSlots,
    );
    return held ? `${held} (expanded caps await approval)` : undefined;
  }
  if (policy.state === 'exhausted')
    return `AFK goal stopped: ${policy.exhaustedReason ?? 'budget exhausted'}`;
  if (policy.state === 'paused') return 'AFK goal paused by the operator';
  if (inFlightSlots >= policy.maxConcurrentSlots)
    return `AFK goal waiting for a free slot (${inFlightSlots}/${policy.maxConcurrentSlots} in flight)`;
  return undefined;
}

/** Caps that bind admission now: the approved envelope, or the held one behind a draft. */
export function workGraphGoalEnforcedCaps(
  policy: WorkGraphExecutionPolicy,
): WorkGraphGoalCaps | undefined {
  if (policy.state !== 'draft') return policy;
  return policy.held?.caps;
}
