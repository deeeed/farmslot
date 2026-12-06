/**
 * Run resource posture summary for Companion Run Detail (ADR-054, deliverable 8).
 *
 * Pure domain projections and label formatters live in `@farmslot/protocol/run-posture`
 * so Companion and Command Center cannot drift. This module keeps Companion's
 * compact phone-width formatting adapters and re-exports the shared helpers.
 */
import type { ResourcePostureTransition, RunResourceWait } from '@farmslot/protocol';
import {
  formatPostureTransitionLine,
  formatResourceWaitLine,
} from '@farmslot/protocol/run-posture/resource';

export {
  dispositionLabel,
  policySourceLabel,
  postureAfterPausedRefresh,
  postureCapabilityRow,
  postureCountsLine,
  postureLabel,
  posturePolicyLine,
  postureRowStatusLabel,
  postureWhileRefreshing,
  rejectionMessage,
  type RunPostureCapabilityRow,
  type RunPostureStatusState,
  type RunPostureSummary,
  summarizeRunPosture,
  transitionOutcomeLabel,
} from '@farmslot/protocol/run-posture/resource';

/** Compact waiting line for a run queued behind (or granted) a scoped claim. */
export function resourceWaitLine(wait: RunResourceWait): string {
  return formatResourceWaitLine(wait, 'compact');
}

/** Last transition, stated as an outcome with its progress rather than a status word. */
export function postureTransitionLine(transition: ResourcePostureTransition): string {
  return formatPostureTransitionLine(transition, { includeTimestamp: false });
}
