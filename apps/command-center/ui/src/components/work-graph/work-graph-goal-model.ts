import type {
  NodeFailurePolicy,
  WorkGraphExecutionPolicy,
  WorkGraphGoalConfigureParams,
} from '@farmslot/protocol';
import {
  parseWorkGraphGoalCaps,
  WORK_GRAPH_GOAL_ACTIVATION_PHRASE,
  workGraphGoalDispatchHold,
  workGraphGoalPolicyDigest,
} from '@farmslot/protocol';

/** Raw operator input from the AFK goal form; empty cap fields clear the cap. */
export interface WorkGraphGoalFormInput {
  maxConcurrentSlots: string;
  onFailure: NodeFailurePolicy;
  graduateToLongTermPrMonitor: boolean;
  maxSpendUsd: string;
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

/** Validates the form with the shared caps parser so the UI rejects what the gateway rejects. */
export function parseWorkGraphGoalForm(
  graphId: string,
  form: WorkGraphGoalFormInput,
): { ok: true; params: WorkGraphGoalConfigureParams } | { ok: false; error: string } {
  const params: WorkGraphGoalConfigureParams = {
    graphId,
    maxConcurrentSlots: Number(form.maxConcurrentSlots.trim()),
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
  return {
    state: policy.state,
    slots: `${inFlight}/${policy.maxConcurrentSlots} slots`,
    spend:
      policy.maxSpendUsd !== undefined
        ? `$${(usage?.spentUsd ?? 0).toFixed(2)} / $${policy.maxSpendUsd.toFixed(2)}`
        : `$${(usage?.spentUsd ?? 0).toFixed(2)} (no cap)`,
    duration:
      policy.maxDurationMin !== undefined
        ? `${Math.floor(usage?.elapsedMin ?? 0)} / ${policy.maxDurationMin} min`
        : `${Math.floor(usage?.elapsedMin ?? 0)} min (no cap)`,
    onFailure: policy.onFailure,
    ...(hold ? { hold } : {}),
    ...(policy.approval ? { approvedAt: policy.approval.approvedAt } : {}),
  };
}

/** Digest the operator approves: the configure result when fresh, else the stored draft caps. */
export function workGraphGoalActivationDigest(
  policy: WorkGraphExecutionPolicy,
  configuredDigest?: string,
): string {
  return configuredDigest ?? workGraphGoalPolicyDigest(policy);
}

export function canActivateWorkGraphGoal(
  policy: WorkGraphExecutionPolicy | undefined,
  typedPhrase: string,
): boolean {
  return (
    Boolean(policy && (policy.state === 'draft' || policy.state === 'paused')) &&
    typedPhrase.trim() === WORK_GRAPH_GOAL_ACTIVATION_PHRASE
  );
}
