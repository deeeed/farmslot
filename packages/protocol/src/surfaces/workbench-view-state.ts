import { viewChoiceField } from './view-state.js';

/** Where a screen shows its workbench: beside the conversation, above it, as two panes, or not. */
export const WORKBENCH_POSITIONS = ['side', 'top', 'split', 'closed'] as const;
export type WorkbenchPosition = (typeof WORKBENCH_POSITIONS)[number];

/**
 * The position an address asks for. Omitted (`''`), an address that names an item opens it where
 * the reader last had the workbench, and any other address shows what the reader left open.
 */
export const WORKBENCH_POSITION_VIEW = viewChoiceField<WorkbenchPosition | ''>(
  'workbench',
  '',
  WORKBENCH_POSITIONS,
);
