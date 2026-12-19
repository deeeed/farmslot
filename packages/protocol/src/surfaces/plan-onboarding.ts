import { viewChoiceField } from './view-state.js';

/** Shared `#plan` onboarding copy and Co-Pilot hand-off for Command Center and Companion. */
export interface PlanGuideStep {
  step: number;
  title: string;
  description: string;
}

export const PLAN_GUIDE_TITLE = 'How plans work';

export const PLAN_GUIDE_STEPS: readonly PlanGuideStep[] = [
  {
    step: 1,
    title: 'Describe the work',
    description:
      'Tell Co-Pilot what you want to ship. It drafts a board with one step per task. You can also start from a blank plan.',
  },
  {
    step: 2,
    title: 'Arrange the board',
    description:
      'Put steps in lanes to choose where they run, and add links so a step waits for another one.',
  },
  {
    step: 3,
    title: 'Start it and keep editing',
    description:
      'Steps start as slots free up. You can still add, move or remove any step that has not started.',
  },
];

/**
 * `guide` in the Plan URL. `auto` is omitted: the guide opens by itself only while no plan is
 * active, and an explicit choice survives reload, Back/Forward and shared links.
 */
export const PLAN_GUIDE_FIELD = viewChoiceField('guide', 'auto', ['auto', 'open', 'closed']);

export function isPlanGuideOpen(params: {
  choice: 'auto' | 'open' | 'closed';
  activePlans: number;
  /** Plans have been read at least once; an unread list is not an empty one. */
  plansLoaded: boolean;
}): boolean {
  if (params.choice !== 'auto') return params.choice === 'open';
  return params.plansLoaded && params.activePlans === 0;
}

export const PLAN_DESCRIPTION_MAX_LENGTH = 2000;

/**
 * Board-creation request for Co-Pilot. The operator's own text comes last, so an empty
 * description leaves a draft they can finish typing.
 */
export function buildPlanDraftPrompt(input: { description?: string; project?: string }): string {
  const project = input.project?.trim();
  return [
    'Draft a plan board for the work described at the end of this message.',
    '1. Create it with `workGraph.create` {"project","title"}.',
    '2. Add one step per task with `workGraph.addNodesBatch` {"graphId","items":[{"id":"<step-id>","createBacklog":{"title","sourceKind":"manual","flowType":"dev","notes":"<scope and acceptance criteria>"}}]}.',
    '3. Link only real dependencies with `workGraph.upsertEdge` {"graphId","edge":{"fromNodeId","toNodeId","condition":{"kind":"family-done"}}}. Use {"kind":"published"} when a step stacks on the PR of the one before it.',
    'Leave the board as a draft: do not activate, dispatch or tick it. Reply with the steps and the link `#plan?graph=<graphId>`. When I ask for changes, edit that same board.',
    project ? `Project: ${project}` : 'Project: choose the one that fits and tell me which.',
    `What I want to ship: ${(input.description ?? '').trim().slice(0, PLAN_DESCRIPTION_MAX_LENGTH)}`,
  ].join('\n');
}

/** `1 step`, `3 steps`. */
export function planCountLabel(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}
