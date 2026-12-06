/**
 * Shared run resource-posture presentation models and formatters (ADR-054).
 *
 * Everything here projects `runtime.posture.status` as returned by the Gateway.
 * The Gateway owns the policy: nothing here decides what should be retained,
 * warm, or stopped, and nothing infers a posture from run status or step names.
 */
import {
  type ResourcePosture,
  type ResourcePostureCapabilityState,
  type ResourcePostureCounts,
  resourcePostureCounts,
  type ResourcePostureDesiredDisposition,
  type ResourcePostureGateChoice,
  type ResourcePostureObservedState,
  type ResourcePosturePolicySource,
  type ResourcePostureRejection,
  type ResourcePostureRowStatus,
  resourcePostureRowStatus,
  type ResourcePostureTransition,
  type ResourcePostureTransitionFailure,
  resourcePostureTransitionFailuresToShow,
  type ResourcePostureTransitionOutcome,
  type ResourcePostureWaitPolicy,
  type RunResourcePostureState,
  type RunResourceWait,
} from '../contracts/resource-posture.js';
import { formatRuntimeCapabilityTarget } from '../contracts/runtime-capabilities.js';

/**
 * Fetch state for `runtime.posture.status`. `error` is a state of its own so an
 * unreadable status is never rendered as "this run holds nothing".
 */
export interface RunPostureStatusState {
  status: 'idle' | 'loading' | 'ready' | 'error';
  slotId?: string | null;
  state?: RunResourcePostureState;
  message?: string;
}

/**
 * What a just-resolved resolution produced, carried by the persistent summary
 * once the gate panel disappears.
 */
export interface RunPostureResolutionState {
  /** The transition correlated to the operator's resolution, once terminal. */
  appliedTransition?: ResourcePostureTransition;
  /**
   * The Gateway attributed that transition to the choice this client forwarded.
   * When false the match is positional — new, recent and unexcluded — which the
   * shared contract is explicit may belong to a concurrent reconciliation.
   */
  appliedTransitionAttributed?: boolean;
  /** The Gateway has not recorded a terminal outcome for it yet. */
  reconciliationPending?: boolean;
  /** A selection the operator made that will not be sent, and why. */
  withheldChoiceReason?: string | null;
}

export function postureLabel(posture: ResourcePosture): string {
  if (posture === 'operator-wait') return 'Operator wait';
  if (posture === 'terminal') return 'Terminal';
  if (posture === 'parked') return 'Parked';
  return 'Active';
}

/** The collapsed Resource posture header's one line, from the status already read. */
export function runPostureHeaderSummary(state: RunPostureStatusState): string {
  if (state.status === 'error') return 'unavailable';
  if (state.state) return postureLabel(state.state.posture);
  return state.status === 'idle' ? 'not read' : 'loading';
}

export function policySourceLabel(source: ResourcePosturePolicySource): string {
  if (source === 'gate-choice') return 'operator gate choice';
  if (source === 'run-dispatch') return 'run dispatch config';
  if (source === 'project-default') return 'project default';
  return 'framework default';
}

export function dispositionLabel(disposition: ResourcePostureDesiredDisposition): string {
  if (disposition === 'acquired') return 'retained';
  if (disposition === 'warm') return 'warm';
  return 'stopped';
}

export function transitionOutcomeLabel(outcome: ResourcePostureTransitionOutcome): string {
  if (outcome === 'in-progress') return 'in progress';
  if (outcome === 'idempotent') return 'no change needed';
  if (outcome === 'partial') return 'partially applied';
  return outcome;
}

export function rejectionMessage(rejection: ResourcePostureRejection): string {
  if (rejection.kind === 'park-ineligible') {
    return `Rejected — the run cannot be parked (${rejection.code}): ${rejection.reason}`;
  }
  if (rejection.kind === 'capability-unavailable') {
    return `Rejected — ${rejection.capabilityId} is unavailable: ${rejection.reason}`;
  }
  return `Rejected — ${rejection.reason}`;
}

export function postureRowStatusLabel(rowStatus: ResourcePostureRowStatus): string {
  if (rowStatus === 'matches') return 'as intended';
  if (rowStatus === 'mismatch') return 'does not match intent';
  if (rowStatus === 'pending') return 'transition in flight';
  return 'not observed';
}

export interface RunPostureCapabilityRow {
  capabilityId: string;
  desiredDisposition: ResourcePostureDesiredDisposition;
  desiredLabel: string;
  observedState: ResourcePostureObservedState;
  rowStatus: ResourcePostureRowStatus;
  rowStatusLabel: string;
  reason: string;
  policySource: ResourcePosturePolicySource;
  /** `simulator=…` for a provider that resolved to a device (ADR-054 item 3). */
  targetLabel?: string;
  warmUntil?: string;
  lastCheckedAt?: string;
  cleanupFailure?: string;
  releaseEffects: string[];
}

export function postureCapabilityRow(
  state: ResourcePostureCapabilityState,
): RunPostureCapabilityRow {
  const rowStatus = resourcePostureRowStatus(state.desiredDisposition, state.observedState);
  return {
    capabilityId: state.capabilityId,
    desiredDisposition: state.desiredDisposition,
    desiredLabel: dispositionLabel(state.desiredDisposition),
    observedState: state.observedState,
    rowStatus,
    rowStatusLabel: postureRowStatusLabel(rowStatus),
    reason: state.reason,
    policySource: state.policySource,
    // Resolved by the Gateway from the holding lease, never from the slot's
    // configured device: after a re-target the two differ.
    ...(state.target ? { targetLabel: formatRuntimeCapabilityTarget(state.target) } : {}),
    ...(state.warmUntil ? { warmUntil: state.warmUntil } : {}),
    ...(state.lastCheckedAt ? { lastCheckedAt: state.lastCheckedAt } : {}),
    ...(state.cleanupFailure ? { cleanupFailure: state.cleanupFailure } : {}),
    releaseEffects: state.releaseEffects,
  };
}

export interface RunPostureSummary {
  posture: ResourcePosture;
  postureLabel: string;
  policySource: ResourcePosturePolicySource;
  policySourceLabel: string;
  gateChoice?: ResourcePostureGateChoice;
  waitPolicy?: ResourcePostureWaitPolicy;
  workerRetained: boolean;
  /** Observed-state counts from the shared protocol derivation. */
  counts: ResourcePostureCounts;
  rows: RunPostureCapabilityRow[];
  lastTransition?: ResourcePostureTransition;
  /** Transition failures not already carried on a capability row. */
  unreportedFailures: ResourcePostureTransitionFailure[];
  /** Set while the run holds a place in a scoped claim's queue. */
  resourceWait?: RunResourceWait;
  updatedAt: string;
}

export function summarizeRunPosture(state: RunResourcePostureState): RunPostureSummary {
  return {
    posture: state.posture,
    postureLabel: postureLabel(state.posture),
    policySource: state.policySource,
    policySourceLabel: policySourceLabel(state.policySource),
    ...(state.gateChoice ? { gateChoice: state.gateChoice } : {}),
    ...(state.waitPolicy ? { waitPolicy: state.waitPolicy } : {}),
    workerRetained: state.workerRetained,
    counts: resourcePostureCounts(state.capabilities, state.lastTransition),
    rows: state.capabilities.map(postureCapabilityRow),
    ...(state.lastTransition ? { lastTransition: state.lastTransition } : {}),
    unreportedFailures: resourcePostureTransitionFailuresToShow(
      state.capabilities,
      state.lastTransition,
    ),
    ...(state.resourceWait ? { resourceWait: state.resourceWait } : {}),
    updatedAt: state.updatedAt,
  };
}

/**
 * Transition failures that are not already shown on a capability row.
 */
export function postureTransitionFailuresToShow(
  summary: Pick<RunPostureSummary, 'rows' | 'lastTransition'>,
): ResourcePostureTransitionFailure[] {
  return resourcePostureTransitionFailuresToShow(summary.rows, summary.lastTransition);
}

/**
 * The compact one-line count summary. `unresolved` is appended only when
 * non-zero so the common case stays four numbers wide while an unresolved
 * provider is never hidden.
 */
export function postureCountsLine(counts: ResourcePostureCounts): string {
  const base = `${counts.retained} retained · ${counts.warm} warm · ${counts.stopped} stopped · ${counts.failed} failed`;
  return counts.unresolved ? `${base} · ${counts.unresolved} unresolved` : base;
}

/** The policy line: which precedence level won, plus the choice or preset behind it. */
export function posturePolicyLine(
  summary: Pick<RunPostureSummary, 'policySourceLabel' | 'gateChoice' | 'waitPolicy'>,
): string {
  const parts = [`policy from ${summary.policySourceLabel}`];
  if (summary.gateChoice) parts.push(`choice ${summary.gateChoice}`);
  if (summary.waitPolicy) parts.push(`dispatch preset ${summary.waitPolicy}`);
  return parts.join(' · ');
}

export type ResourceWaitLineStyle = 'compact' | 'detailed';

/**
 * One line describing a run queued behind (or granted) a scoped resource claim.
 *
 * `compact` omits the timestamp for narrow mobile screens; `detailed` includes
 * `since` and full wording for desktop Run Detail.
 */
export function formatResourceWaitLine(
  wait: RunResourceWait,
  style: ResourceWaitLineStyle = 'detailed',
): string {
  if (style === 'compact') {
    if (wait.phase === 'granted') {
      return `Granted ${wait.capabilityId} · '${wait.claimId}' (${wait.scope}) reserved · waiting for its provider to start`;
    }
    return `Waiting for ${wait.capabilityId} · position ${wait.position} for '${wait.claimId}' (${wait.scope}) · held by ${wait.blockingOwner.runId}`;
  }
  if (wait.phase === 'granted') {
    return (
      `Granted ${wait.capabilityId}: '${wait.claimId}' is reserved at ${wait.scope} scope ` +
      `since ${wait.since}, waiting for its provider to start`
    );
  }
  return (
    `Waiting for ${wait.capabilityId}: position ${wait.position} in the queue for ` +
    `'${wait.claimId}' at ${wait.scope} scope, held by ${wait.blockingOwner.runId} since ${wait.since}`
  );
}

/** Last transition, stated as an outcome with its progress rather than a bare status word. */
export function formatPostureTransitionLine(
  transition: ResourcePostureTransition,
  options?: { includeTimestamp?: boolean },
): string {
  const timestampPart = options?.includeTimestamp
    ? ` · ${transition.completedAt ?? transition.requestedAt}`
    : '';
  return `Last transition to ${postureLabel(transition.posture)}: ${transitionOutcomeLabel(
    transition.outcome,
  )}${timestampPart} · ${transition.progress.completed}/${transition.progress.total} steps`;
}

/**
 * The posture state to show while a refresh is in flight.
 *
 * Counts are kept across a refresh of the same run so the panel does not
 * flicker, and dropped the moment the run or the connection changes.
 */
export function postureWhileRefreshing(
  current: RunPostureStatusState,
  sameTarget: boolean,
): RunPostureStatusState {
  if (sameTarget && current.state) return { ...current, status: 'loading' };
  return { status: 'loading' };
}

/**
 * The posture state after a refresh paused while backgrounded.
 */
export function postureAfterPausedRefresh(current: RunPostureStatusState): RunPostureStatusState {
  return current.state ? { ...current, status: 'ready' } : { status: 'idle' };
}
