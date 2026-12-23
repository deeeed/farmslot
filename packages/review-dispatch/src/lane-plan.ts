// One run per ticket: which project, slots and flow each gets, or why it cannot start. Pure.
import {
  type FlowType,
  type RunCreateParams,
  SLOT_LIFECYCLE,
  type SlotLifecycle,
  type SlotStatus,
} from '@farmslot/protocol';

import { projectForRef, type ProjectRefs, type TicketRef } from './command-intent.js';

/** How many slots of each repo the tickets may use. Tickets past them wait for one. */
export type LaneLimit = 'parallel' | 'two' | 'sequential';

export const LANE_LIMIT_COUNTS: Readonly<Record<LaneLimit, number>> = {
  parallel: Number.POSITIVE_INFINITY,
  two: 2,
  sequential: 1,
};

export type LaneSlot = Pick<
  SlotStatus,
  'slot' | 'machine' | 'project' | 'lifecycle' | 'enabled' | 'missingFromPool'
>;

const LANE_ORDER: Readonly<Record<SlotLifecycle, number>> = {
  ready: 0,
  busy: 1,
  held: 2,
  manual: 3,
  disabled: 4,
};

/** Slots a lane may use, idle ones first. Empty when the project has none on that machine. */
export function laneSlots(
  slots: readonly LaneSlot[],
  project: string,
  machine: string,
  limit: LaneLimit,
): string[] {
  return slots
    .filter(
      (slot) =>
        slot.project === project &&
        (!machine || slot.machine === machine) &&
        slot.enabled &&
        !slot.missingFromPool &&
        slot.lifecycle !== SLOT_LIFECYCLE.disabled &&
        slot.lifecycle !== SLOT_LIFECYCLE.manual,
    )
    .sort(
      (a, b) =>
        LANE_ORDER[a.lifecycle] - LANE_ORDER[b.lifecycle] || a.slot.localeCompare(b.slot, 'en'),
    )
    .slice(0, LANE_LIMIT_COUNTS[limit])
    .map((slot) => slot.slot);
}

export interface LaneChoices {
  /** Overrides what the tickets themselves say; empty keeps it. */
  project: string;
  machine: string;
  limit: LaneLimit;
  jiraFlow: Extract<FlowType, 'fix-bug' | 'dev'>;
  prFlow: Extract<FlowType, 'review-pr' | 'pr-complete'>;
  runner?: string;
  model?: string;
  effort?: string;
}

export type Lane = { ref: TicketRef; project: string } & (
  | { params: RunCreateParams; problem?: undefined }
  | { params?: undefined; problem: string }
);

/** One `run.create` per ticket, or why that ticket cannot start. */
export function planLanes(
  refs: readonly TicketRef[],
  choices: LaneChoices,
  projects: readonly ProjectRefs[],
  slots: readonly LaneSlot[],
): Lane[] {
  return refs.map((ref) => {
    const project = choices.project || projectForRef(ref, projects) || '';
    if (!project) return { ref, project, problem: 'Choose a project for this ticket.' };
    const flowType = ref.kind === 'pr' ? choices.prFlow : choices.jiraFlow;
    const shared = {
      flowType,
      project,
      ticketOrPr: ref.ticketOrPr,
      ...(choices.runner ? { runner: choices.runner } : {}),
      ...(choices.model ? { model: choices.model } : {}),
      ...(choices.effort ? { effort: choices.effort } : {}),
    };
    if (flowType === 'review-pr') {
      // A review reads a checkout of its own on a machine and holds no slot.
      if (!choices.machine) return { ref, project, problem: 'Choose a node for the review.' };
      if (!choices.runner || !choices.model)
        return { ref, project, problem: 'Choose a model for the review.' };
      return {
        ref,
        project,
        params: { ...shared, reviewWorkspaceTarget: { machine: choices.machine } },
      };
    }
    const allowedSlots = laneSlots(slots, project, choices.machine, choices.limit);
    if (!allowedSlots.length)
      return {
        ref,
        project,
        problem: `${project} has no slot${choices.machine ? ` on ${choices.machine}` : ''}.`,
      };
    // Any slot of the project is what a run without a limit takes anyway.
    const limited = choices.machine || choices.limit !== 'parallel';
    return { ref, project, params: { ...shared, ...(limited ? { allowedSlots } : {}) } };
  });
}
