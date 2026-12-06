/**
 * Pure request-scoped state machine and transition observer for human-gate
 * resource-posture choices (ADR-054).
 *
 * The screen owns RPC calls and feeds outcomes back through these transitions
 * so staleness, race, and background-pause rules stay pure and testable without
 * a gateway or UI renderer.
 */
import {
  correlateResourcePostureTransition,
  isTerminalResourcePostureOutcome,
  type ResourcePosture,
  type ResourcePostureGateChoice,
  type ResourcePosturePlan,
  type ResourcePostureTransition,
  type ResourcePostureTransitionBaseline,
  resourcePostureTransitions,
  type RunResourcePostureState,
} from '../contracts/resource-posture.js';

import {
  evaluatePostureChoiceForResolve,
  evaluatePostureChoiceWithheldReason,
  evaluatePostureResolveBlock,
  gateChoiceLabel,
  type PostureChoiceAvailability,
  postureChoicesApply,
  type RunPostureGateBlock,
} from './gate.js';
import { rejectionMessage } from './resource.js';

/** Preview state for the gate currently on screen, keyed by gate + request id. */
export interface RunPostureGateState {
  /**
   * Identity of the decision this state belongs to. A preview requested for one
   * gate must never render beside another.
   */
  gateKey: string;
  /**
   * Monotonic id of the newest preview request. A response carrying an older id
   * lost the race and is discarded.
   */
  requestId: number;
  choice: ResourcePostureGateChoice | null;
  status: 'idle' | 'loading' | 'ready' | 'error';
  /**
   * The Gateway posture observed when the choice was made. A response that
   * comes back after the run moved to a different boundary describes that
   * boundary, not the wait the operator was answering.
   */
  requestedAtPosture?: ResourcePosture;
  plan?: ResourcePosturePlan;
  message?: string;
  /** Apply outcome recorded after the decision resolved, so a rejection is visible. */
  appliedTransition?: ResourcePostureTransition;
}

function postureGateWithSelection(
  previous: RunPostureGateState,
  next: Omit<RunPostureGateState, 'appliedTransition'>,
): RunPostureGateState {
  return {
    ...next,
    ...(previous.appliedTransition ? { appliedTransition: previous.appliedTransition } : {}),
  };
}

export function initialRunPostureGateState(): RunPostureGateState {
  return { gateKey: '', requestId: 0, choice: null, status: 'idle' };
}

/**
 * Rebind the gate state to the gate and Gateway posture now on screen.
 *
 * A different gate or a known non-operator-wait posture invalidates the active
 * selection and bumps `requestId` so in-flight responses are discarded. An
 * unread posture (`undefined`) keeps the selection intact while forwarding
 * remains gated. `appliedTransition` always survives.
 */
export function runPostureGateForContext(
  state: RunPostureGateState,
  context: PostureChoiceAvailability & { gateKey: string },
): RunPostureGateState {
  if (state.gateKey !== context.gateKey) {
    return postureGateWithSelection(state, {
      gateKey: context.gateKey,
      requestId: state.requestId + 1,
      choice: null,
      status: 'idle',
    });
  }
  if (postureChoicesApply(context)) return state;
  if (context.runPosture === undefined) return state;
  if (state.choice === null && state.status === 'idle') return state;
  return postureGateWithSelection(state, {
    gateKey: state.gateKey,
    requestId: state.requestId + 1,
    choice: null,
    status: 'idle',
  });
}

/**
 * Select a choice, or clear it by selecting it again. Refuses selection when
 * the choice cannot apply so no caller can preview a non-wait boundary.
 */
export function runPostureGateSelect(
  state: RunPostureGateState,
  choice: ResourcePostureGateChoice | null,
  availability: PostureChoiceAvailability,
): RunPostureGateState {
  const requestId = state.requestId + 1;
  const cleared = postureGateWithSelection(state, {
    gateKey: state.gateKey,
    requestId,
    choice: null,
    status: 'idle',
  });
  if (!postureChoicesApply(availability)) return cleared;
  const next = state.choice === choice ? null : choice;
  if (!next) return cleared;
  return postureGateWithSelection(state, {
    gateKey: state.gateKey,
    requestId,
    choice: next,
    status: 'loading',
    requestedAtPosture: availability.runPosture,
  });
}

/**
 * Whether a preview response still belongs to the selection on screen.
 */
export function runPostureGateResponseApplies(
  state: RunPostureGateState,
  response: PostureChoiceAvailability & { gateKey: string; requestId: number },
): boolean {
  if (state.gateKey !== response.gateKey || state.requestId !== response.requestId) return false;
  if (!postureChoicesApply(response)) return false;
  return state.requestedAtPosture === response.runPosture;
}

export function runPostureGatePreviewLoaded(
  state: RunPostureGateState,
  response: PostureChoiceAvailability & {
    gateKey: string;
    requestId: number;
    plan: ResourcePosturePlan;
  },
): RunPostureGateState {
  if (!runPostureGateResponseApplies(state, response)) return state;
  return { ...state, status: 'ready', plan: response.plan, message: undefined };
}

export function runPostureGatePreviewFailed(
  state: RunPostureGateState,
  response: PostureChoiceAvailability & {
    gateKey: string;
    requestId: number;
    message: string;
  },
): RunPostureGateState {
  if (!runPostureGateResponseApplies(state, response)) return state;
  return { ...state, status: 'error', plan: undefined, message: response.message };
}

/** Record the Gateway's apply outcome so a rejection at resolve time stays visible. */
export function runPostureGateApplied(
  state: RunPostureGateState,
  transition: ResourcePostureTransition | undefined,
): RunPostureGateState {
  if (!transition) return state;
  return { ...state, appliedTransition: transition };
}

export function postureChoiceWithheldReason(
  state: RunPostureGateState,
  availability: PostureChoiceAvailability,
): string | null {
  return evaluatePostureChoiceWithheldReason(state.choice, availability);
}

export function postureResolveBlock(
  state: RunPostureGateState,
  availability: PostureChoiceAvailability,
): RunPostureGateBlock {
  return evaluatePostureResolveBlock(state, availability);
}

export function postureResolveBlockReason(
  state: RunPostureGateState,
  availability: PostureChoiceAvailability,
): string | null {
  const block = postureResolveBlock(state, availability);
  return block.kind === 'none' ? null : block.message;
}

export function canResolveWithPostureChoice(
  state: RunPostureGateState,
  availability: PostureChoiceAvailability,
): boolean {
  return postureResolveBlock(state, availability).kind === 'none';
}

export function postureChoiceForResolve(
  state: RunPostureGateState,
  availability: PostureChoiceAvailability,
): ResourcePostureGateChoice | undefined {
  return evaluatePostureChoiceForResolve(state, availability);
}

export type PostureTransitionObservation =
  | { status: 'observed'; transition: ResourcePostureTransition }
  /** The bounded wait elapsed with no correlated transition. Never a success. */
  | { status: 'pending' }
  | { status: 'unreadable'; message: string };

/**
 * Wait, briefly and finitely, for the Gateway to report this resolution's own
 * terminal posture transition.
 */
export async function observePostureTransition(
  baseline: ResourcePostureTransitionBaseline,
  read: () => Promise<RunResourcePostureState | undefined>,
  options: {
    attempts: number;
    delayMs: number;
    wait?: (ms: number) => Promise<void>;
    /**
     * Errors that mean "could not read just now" (e.g., backgrounded app), not
     * a real failure.
     */
    isTransient?: (err: unknown) => boolean;
  },
): Promise<PostureTransitionObservation> {
  const wait =
    options.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 0; attempt < options.attempts; attempt++) {
    if (attempt > 0) await wait(options.delayMs);
    let state: RunResourcePostureState | undefined;
    try {
      state = await read();
    } catch (err) {
      if (options.isTransient?.(err)) continue;
      const message = err instanceof Error ? err.message : String(err);
      return { status: 'unreadable', message };
    }
    const transition = correlateResourcePostureTransition(
      baseline,
      resourcePostureTransitions(state),
    );
    if (transition && isTerminalResourcePostureOutcome(transition.outcome)) {
      return { status: 'observed', transition };
    }
  }
  return { status: 'pending' };
}

/**
 * What to tell the operator about a resolution's posture outcome, or null when
 * a clean correlated apply needs no interruption.
 */
export function postureApplyAlert(
  observation: PostureTransitionObservation,
  choice: ResourcePostureGateChoice,
): { title: string; message: string } | null {
  if (observation.status === 'pending') {
    return {
      title: 'Resource posture pending',
      message: `The Gateway has not reported the outcome of "${gateChoiceLabel(choice)}" yet. The run's posture summary will show it once reconciliation finishes.`,
    };
  }
  if (observation.status === 'unreadable') {
    return {
      title: 'Resource posture unknown',
      message: `The outcome of "${gateChoiceLabel(choice)}" could not be read: ${observation.message}`,
    };
  }
  const { transition } = observation;
  if (transition.rejection) {
    return {
      title: 'Resource posture not applied',
      message: rejectionMessage(transition.rejection),
    };
  }
  if (transition.failures.length) {
    return {
      title: 'Resource posture partly applied',
      message: transition.failures
        .map((failure) => `${failure.capabilityId}: ${failure.reason}`)
        .join('\n'),
    };
  }
  return null;
}
