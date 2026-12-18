import type { NodeFailurePolicy } from '../contracts/work-graph.js';
import {
  parseWorkGraphGoalCaps,
  WORK_GRAPH_GOAL_ACTIVATION_PHRASE,
  type WorkGraphExecutionPolicy,
  workGraphGoalDispatchHold,
  workGraphGoalPolicyDigest,
} from '../contracts/work-graph-goal.js';
import type { WorkGraphGoalConfigureParams } from '../rpc/work-graph.js';

/**
 * Shared AFK goal form and controls for `#plan` (Command Center) and `PlanScreen` (Companion),
 * so both clients validate, display and gate the same envelope the gateway enforces.
 */
export interface WorkGraphGoalFormInput {
  maxConcurrentSlots: string;
  onFailure: NodeFailurePolicy;
  graduateToLongTermPrMonitor: boolean;
  /** Empty clears the cap. */
  maxSpendUsd: string;
  /** Empty clears the cap. */
  maxDurationMin: string;
}

export interface WorkGraphGoalStatusView {
  state: WorkGraphExecutionPolicy['state'];
  slots: string;
  spend: string;
  duration: string;
  onFailure: NodeFailurePolicy;
  hold?: string;
  approvedAt?: string;
}

export function workGraphGoalFormFromPolicy(
  policy: WorkGraphExecutionPolicy | undefined,
): WorkGraphGoalFormInput {
  return {
    maxConcurrentSlots: String(policy?.maxConcurrentSlots ?? 1),
    onFailure: policy?.onFailure ?? 'isolate',
    graduateToLongTermPrMonitor: policy?.graduateToLongTermPrMonitor === true,
    maxSpendUsd: policy?.maxSpendUsd !== undefined ? String(policy.maxSpendUsd) : '',
    maxDurationMin: policy?.maxDurationMin !== undefined ? String(policy.maxDurationMin) : '',
  };
}

function optionalNumber(raw: string): number | null {
  const text = raw.trim();
  return text ? Number(text) : null;
}

/** Validates the form with the gateway's caps parser, so both UIs reject what it rejects. */
export function parseWorkGraphGoalForm(
  graphId: string,
  form: WorkGraphGoalFormInput,
): { ok: true; params: WorkGraphGoalConfigureParams } | { ok: false; error: string } {
  const params: WorkGraphGoalConfigureParams = {
    graphId,
    maxConcurrentSlots: Number(form.maxConcurrentSlots.trim()),
    waitPolicy: 'free-slot',
    onFailure: form.onFailure,
    graduateToLongTermPrMonitor: form.graduateToLongTermPrMonitor,
    maxSpendUsd: optionalNumber(form.maxSpendUsd),
    maxDurationMin: optionalNumber(form.maxDurationMin),
  };
  const caps = parseWorkGraphGoalCaps(params);
  return caps.ok ? { ok: true, params } : { ok: false, error: caps.error };
}

export function workGraphGoalStatusView(policy: WorkGraphExecutionPolicy): WorkGraphGoalStatusView {
  const usage = policy.usage;
  const inFlight = usage?.inFlightSlots ?? 0;
  const hold = workGraphGoalDispatchHold(policy, inFlight);
  const spent = `$${(usage?.spentUsd ?? 0).toFixed(2)}`;
  const minutes = Math.floor(usage?.elapsedMin ?? 0);
  return {
    state: policy.state,
    slots: `${inFlight}/${policy.maxConcurrentSlots} slots`,
    spend:
      policy.maxSpendUsd !== undefined
        ? `${spent} / $${policy.maxSpendUsd.toFixed(2)}`
        : `${spent} (no cap)`,
    duration:
      policy.maxDurationMin !== undefined
        ? `${minutes} / ${policy.maxDurationMin} min`
        : `${minutes} min (no cap)`,
    onFailure: policy.onFailure,
    ...(hold ? { hold } : {}),
    ...(policy.approval ? { approvedAt: policy.approval.approvedAt } : {}),
  };
}

/**
 * The digest the operator approves is always derived from the policy on screen, so a draft
 * edited elsewhere (for example by Co-Pilot) can never be approved under a stale digest.
 */
export function workGraphGoalActivationDigest(policy: WorkGraphExecutionPolicy): string {
  return workGraphGoalPolicyDigest(policy);
}

export interface WorkGraphGoalControls {
  /** Draft or paused goals can be (re)approved; exhausted goals need new caps first. */
  canActivate: boolean;
  canPause: boolean;
  /** True once the typed phrase matches exactly. */
  phraseMatches: boolean;
}

export function workGraphGoalControls(
  policy: WorkGraphExecutionPolicy | undefined,
  typedPhrase = '',
): WorkGraphGoalControls {
  const phraseMatches = typedPhrase.trim() === WORK_GRAPH_GOAL_ACTIVATION_PHRASE;
  return {
    canActivate: policy?.state === 'draft' || policy?.state === 'paused',
    canPause: policy?.state === 'active',
    phraseMatches,
  };
}
