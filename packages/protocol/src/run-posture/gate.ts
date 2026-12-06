/**
 * Shared human-gate resource-posture domain models, copy, and guards (ADR-054).
 *
 * The operator picks one of the four gate choices; the Gateway answers with the
 * exact plan through `runtime.posture.preview`, and that plan is shown before
 * the decision is resolved. Nothing here resolves policy — every guard reads
 * the Gateway's own posture and plan so Command Center and Companion stay in
 * exact agreement.
 */
import { type GateParkView, liveGateParkView } from '../contracts/gate-park.js';
import {
  RESOURCE_POSTURE_GATE_CHOICES,
  type ResourcePosture,
  type ResourcePostureGateChoice,
  type ResourcePosturePlan,
  type ResourcePostureTransition,
  type ResourcePostureTransitionBaseline,
} from '../contracts/resource-posture.js';
import type { Run } from '../contracts/runs.js';

import { policySourceLabel, postureLabel, rejectionMessage } from './resource.js';

/** Operator-facing copy. The posture each choice resolves to comes from the Gateway. */
const GATE_CHOICE_COPY: Record<ResourcePostureGateChoice, { label: string; help: string }> = {
  'keep-for-validation': {
    label: 'Keep for validation',
    help: 'Keep the capabilities the validation proof plan needs acquired and healthy.',
  },
  minimize: {
    label: 'Minimize',
    help: 'Shed expensive providers for the wait and keep the worker session.',
  },
  'free-slot': {
    label: 'Free the slot',
    help: 'Park this run through machine parking and hand its slot back to dispatch. The gate stays answerable; answering restores the run into that slot first.',
  },
  'project-default': {
    label: 'Project default',
    help: 'Use whatever the dispatch config, project, and framework defaults resolve to.',
  },
};

export const RUN_POSTURE_GATE_CHOICES: readonly ResourcePostureGateChoice[] =
  RESOURCE_POSTURE_GATE_CHOICES;

/** Delay between status reads while observing a resolution's transition. */
export const POSTURE_TRANSITION_POLL_INTERVAL_MS = 1000;

export function gateChoiceLabel(choice: ResourcePostureGateChoice): string {
  return GATE_CHOICE_COPY[choice].label;
}

export function gateChoiceHelp(choice: ResourcePostureGateChoice): string {
  return GATE_CHOICE_COPY[choice].help;
}

/**
 * Identity of a single gate a preview belongs to. An empty run or decision id
 * yields an empty key, which never matches a real gate.
 */
export function postureGateKey(
  runId: string | null | undefined,
  decisionId: string | null | undefined,
): string {
  if (!runId || !decisionId) return '';
  return `${runId}:${decisionId}`;
}

/**
 * Identity of the decisions currently waiting on this run, independent of
 * ordering and excluding already-resolved decisions.
 */
export function pendingDecisionKey(run: Pick<Run, 'id' | 'decisions'> | null | undefined): string {
  if (!run) return '';
  const pending = run.decisions
    .filter((decision) => !decision.resolvedAt)
    .map((decision) => decision.id)
    .sort();
  return `${run.id}:${pending.join(',')}`;
}

/**
 * The gate park to render beside a decision, derived from the shared protocol
 * reading so callers cannot disagree with the run's park record.
 */
export function gateParkForDecision(
  run: Pick<Run, 'id' | 'park'> | null | undefined,
): GateParkView | null {
  return run ? liveGateParkView(run) : null;
}

/**
 * Whether the Gateway would honour a gate choice for this run right now.
 *
 * The Gateway only resolves a gate choice into a posture while the run's
 * persisted posture is `operator-wait`.
 */
export interface PostureChoiceAvailability {
  /**
   * Whether resolving this decision can carry the choice at all. Only
   * `run.resolveDecision` has the typed `resourcePosture` field; a decision
   * resolved through `decision.resolve` has nowhere to put it.
   */
  canForwardChoice: boolean;
  runPosture: ResourcePosture | undefined;
}

export function isOperatorWaitPosture(runPosture: ResourcePosture | undefined): boolean {
  return runPosture === 'operator-wait';
}

export function postureChoicesApply(input: PostureChoiceAvailability): boolean {
  return input.canForwardChoice && isOperatorWaitPosture(input.runPosture);
}

/**
 * Whether the Gateway resolved the plan from the operator's choice.
 *
 * `project-default` asks the Gateway to defer to dispatch config, project, or
 * framework defaults. A plan sourced from one of those levels at `operator-wait`
 * (or any posture from `run-dispatch`) IS that choice being honoured.
 */
export function postureChoiceHonored(
  plan: ResourcePosturePlan,
  choice: ResourcePostureGateChoice,
): boolean {
  if (choice !== 'project-default') return plan.policySource === 'gate-choice';
  // Some other choice won, so this one was not what produced the plan.
  if (plan.policySource === 'gate-choice') return false;
  // The run's dispatch preset applied, which is precisely what deferring means.
  if (plan.policySource === 'run-dispatch') return true;
  return plan.posture === 'operator-wait';
}

export interface RunPostureGatePreviewLine {
  action: 'acquire' | 'retain' | 'warm' | 'stop';
  capabilityId: string;
  reason: string;
}

/**
 * Flatten the Gateway plan into ordered display lines: acquire, retain, warm,
 * stop — what starts, what stays, what loses ownership, what dies.
 */
export function postureGatePreviewLines(plan: ResourcePosturePlan): RunPostureGatePreviewLine[] {
  const groups: Array<[RunPostureGatePreviewLine['action'], ResourcePosturePlan['acquire']]> = [
    ['acquire', plan.acquire],
    ['retain', plan.retain],
    ['warm', plan.warm],
    ['stop', plan.stop],
  ];
  return groups.flatMap(([action, states]) =>
    states.map((state) => ({ action, capabilityId: state.capabilityId, reason: state.reason })),
  );
}

/**
 * One-line summary of what the plan does: posture, policy source, and effect.
 *
 * A rejected plan says "nothing applied" rather than "no capability changes" so
 * a refusal is never confused with a safe no-op.
 */
export function postureGatePreviewSummary(plan: ResourcePosturePlan): string {
  const parts: string[] = [];
  if (plan.acquire.length) parts.push(`${plan.acquire.length} to acquire`);
  if (plan.retain.length) parts.push(`${plan.retain.length} retained`);
  if (plan.warm.length) parts.push(`${plan.warm.length} left warm`);
  if (plan.stop.length) parts.push(`${plan.stop.length} stopped`);
  const body = plan.rejection
    ? 'nothing applied'
    : parts.length
      ? parts.join(' · ')
      : 'no capability changes';
  return `${postureLabel(plan.posture)} via ${policySourceLabel(plan.policySource)} — ${body}`;
}

/** Minimal selection & preview snapshot read by the shared resolve guards. */
export interface RunPostureGatePreviewSnapshot {
  choice: ResourcePostureGateChoice | null;
  status: 'idle' | 'loading' | 'ready' | 'error';
  plan?: ResourcePosturePlan;
  message?: string;
}

/**
 * Why resolving the gate with the current choice is blocked.
 *
 * `rejected` is kept distinct from `request-failed`: a rejection is the
 * Gateway's considered answer (pick another choice), whereas a failed request
 * is a broken round trip (retry it).
 */
export type RunPostureGateBlockKind = 'none' | 'pending' | 'request-failed' | 'rejected';

export interface RunPostureGateBlock {
  kind: RunPostureGateBlockKind;
  message: string;
}

export interface PostureResolveBlockOptions {
  /** Override the lead sentence for a Gateway rejection. */
  rejectionLead?: string;
}

const DEFAULT_REJECTION_LEAD = 'The Gateway will not apply this choice, so pick another.';

export function evaluatePostureResolveBlock(
  state: RunPostureGatePreviewSnapshot,
  availability: PostureChoiceAvailability,
  options?: PostureResolveBlockOptions,
): RunPostureGateBlock {
  // The block exists to stop an offered choice being sent unproven or refused.
  // Where the choices are not offered nothing will be forwarded, so a verdict
  // about one must not stand between the operator and the decision.
  if (!postureChoicesApply(availability)) return { kind: 'none', message: '' };
  if (!state.choice) return { kind: 'none', message: '' };
  if (state.status === 'idle' || state.status === 'loading') {
    return {
      kind: 'pending',
      message: 'Waiting for the Gateway to report what this choice would do.',
    };
  }
  if (state.status === 'error') {
    const detail = state.message ? ` ${state.message}` : '';
    return {
      kind: 'request-failed',
      message: `The posture preview request failed, so this choice is unproven. Retry it or clear the choice.${detail}`,
    };
  }
  if (!state.plan) {
    return {
      kind: 'request-failed',
      message: 'The Gateway returned no plan for this choice. Retry it or clear the choice.',
    };
  }
  if (state.plan.rejection) {
    const lead = options?.rejectionLead ?? DEFAULT_REJECTION_LEAD;
    return {
      kind: 'rejected',
      message: `${lead} ${rejectionMessage(state.plan.rejection)}`,
    };
  }
  return { kind: 'none', message: '' };
}

/**
 * Why a held choice is not being forwarded, for the operator to read, or null
 * when there is nothing withheld.
 */
export function evaluatePostureChoiceWithheldReason(
  choice: ResourcePostureGateChoice | null,
  availability: PostureChoiceAvailability,
): string | null {
  if (!choice) return null;
  if (postureChoicesApply(availability)) return null;
  const label = gateChoiceLabel(choice);
  const tail = `choice is withheld. Resolving now applies the run's own policy.`;
  if (!availability.canForwardChoice) {
    return `This decision cannot carry a posture choice, so the ${label} ${tail}`;
  }
  if (availability.runPosture === undefined) {
    return `Resource posture is unknown, so the ${label} ${tail}`;
  }
  return `This run is no longer at an operator wait, so the ${label} ${tail}`;
}

/**
 * The choice to send on `run.resolveDecision`, or undefined when none applies
 * or when the current choice is blocked.
 */
export function evaluatePostureChoiceForResolve(
  state: RunPostureGatePreviewSnapshot,
  availability: PostureChoiceAvailability,
): ResourcePostureGateChoice | undefined {
  if (!postureChoicesApply(availability)) return undefined;
  if (!state.choice) return undefined;
  if (evaluatePostureResolveBlock(state, availability).kind !== 'none') return undefined;
  return state.choice;
}

/**
 * Whether a held gate choice must be dropped because the Gateway has moved the
 * run out of an operator wait. An unread posture (`undefined`) never drops a
 * selection.
 */
export function postureChoiceBecameInapplicable(
  state: Pick<RunPostureGatePreviewSnapshot, 'choice' | 'status'> & {
    runPosture?: ResourcePosture;
  },
): boolean {
  if (!state.runPosture) return false;
  if (isOperatorWaitPosture(state.runPosture)) return false;
  return state.choice !== null || state.status !== 'idle';
}

/**
 * Whether the Gateway attributed this transition record to the choice that was
 * forwarded (as opposed to a positional match).
 */
export function postureTransitionAttributed(
  baseline: ResourcePostureTransitionBaseline,
  transition: ResourcePostureTransition,
): boolean {
  return Boolean(baseline.choice && transition.gateChoice === baseline.choice);
}

/**
 * Fields describing a resolution that already happened and must outlive gate
 * selection rebuilds.
 */
export interface RunPostureResolutionFields {
  appliedTransition?: ResourcePostureTransition;
  appliedTransitionAttributed?: boolean;
  reconciliationPending?: boolean;
}

export function postureResolutionFields(
  state: RunPostureResolutionFields,
): RunPostureResolutionFields {
  return {
    ...(state.appliedTransition ? { appliedTransition: state.appliedTransition } : {}),
    ...(state.appliedTransitionAttributed !== undefined
      ? { appliedTransitionAttributed: state.appliedTransitionAttributed }
      : {}),
    ...(state.reconciliationPending !== undefined
      ? { reconciliationPending: state.reconciliationPending }
      : {}),
  };
}

/**
 * Rebuild a gate state around a new selection while preserving recorded
 * resolution fields.
 */
export function postureGateWithResolutionPreserved<S extends object>(
  previous: RunPostureResolutionFields,
  selection: S,
): S & RunPostureResolutionFields {
  return { ...selection, ...postureResolutionFields(previous) };
}

/**
 * Adopt a terminal outcome for the resolution just made, always clearing
 * `reconciliationPending`.
 */
export function postureGateWithAdoptedTransition<T extends RunPostureResolutionFields>(
  previous: T,
  transition: ResourcePostureTransition,
  attributed: boolean,
): Omit<T, keyof RunPostureResolutionFields> & {
  appliedTransition: ResourcePostureTransition;
  appliedTransitionAttributed: boolean;
  reconciliationPending: false;
} {
  return {
    ...previous,
    appliedTransition: transition,
    appliedTransitionAttributed: attributed,
    reconciliationPending: false,
  };
}
