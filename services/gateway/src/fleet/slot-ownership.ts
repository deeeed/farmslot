import type { AgentContextSummary, Run } from '@farmslot/protocol';

import { summarizeAgentContexts } from '../agents/contexts.js';
import { blocksGateHeldSlotRelease } from '../run-engine/gate-held-lifecycle.js';

export function activeSlotPhaseForRun(run: Run): {
  lifecycle: string;
  phase: string | null;
  agent: 'idle' | 'working';
} {
  if (blocksGateHeldSlotRelease(run)) {
    return { lifecycle: 'busy', phase: 'review-gate', agent: 'working' };
  }
  switch (run.status) {
    case 'preparing':
    case 'created':
    case 'grading':
    case 'writing-task':
    case 'slot-finding':
      return { lifecycle: 'busy', phase: 'preparing', agent: 'idle' };
    case 'dispatching':
      return { lifecycle: 'busy', phase: 'dispatching', agent: 'idle' };
    case 'human-gating':
      return { lifecycle: 'busy', phase: 'review-gate', agent: 'idle' };
    case 'ci-watching':
      return { lifecycle: 'held', phase: 'ci-watch', agent: 'idle' };
    case 'paused':
    case 'blocked':
      return { lifecycle: 'held', phase: 'pr-watch', agent: 'idle' };
    default:
      return { lifecycle: 'busy', phase: 'working', agent: 'working' };
  }
}

/**
 * Slot-status fields that reflect an active run owning a slot. Shared by fleet
 * refresh republishing a row from the run store, and an ADR-054 `free-slot`
 * restore re-binding the original slot to the run it was freed from. A restore
 * that wrote a subset would leave the slot looking free to `isFreeSlot` between
 * the claim and the next refresh, which is the window dispatch would use to
 * hand the slot to someone else.
 */
export function slotOwnershipFieldsForRun(
  run: Run,
  fallbackAgentContexts?: AgentContextSummary[] | null,
) {
  const activeState = activeSlotPhaseForRun(run);
  return {
    lifecycle: activeState.lifecycle,
    phase: activeState.phase,
    agent: activeState.agent,
    current_run_id: run.id,
    current_flow_type: run.flowType,
    current_ticket_or_pr: run.ticketOrPr,
    current_mode: run.mode,
    current_family_id: run.familyId,
    current_lane: run.lane,
    current_variant: run.variant ?? null,
    agent_contexts:
      run.agentContexts && run.agentContexts.length > 0
        ? summarizeAgentContexts(run)
        : fallbackAgentContexts,
  };
}
