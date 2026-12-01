import type { SlotRunHistoryEntry } from '@farmslot/protocol';

import type { VisualArtifactPair } from '../../lib/artifact-url';
import type { DecisionPresentation } from '../../lib/decision-presentation';
import {
  RUN_STATUS_ACTIVE_INDIGO,
  RUN_STATUS_GATE_VIOLET,
  RUN_STATUS_IN_PROGRESS_BLUE,
} from '../../lib/run-status-display';
import { colors } from '../../lib/theme';
import { workspaceRouteContextParams } from '../../lib/workspace-navigation';

export const RUN_STATUS_COLORS: Record<string, string> = {
  done: colors.statusOk,
  failed: colors.statusFail,
  cancelled: colors.statusWarn,
  'review-failed': colors.statusWarn,
  reconciling: colors.statusWarn,
  'needs-decision': colors.statusWarn,
  blocked: colors.statusWarn,
  paused: colors.statusWarn,
  monitoring: RUN_STATUS_ACTIVE_INDIGO,
  reviewing: RUN_STATUS_ACTIVE_INDIGO,
  fixing: RUN_STATUS_ACTIVE_INDIGO,
  preparing: RUN_STATUS_IN_PROGRESS_BLUE,
  dispatching: RUN_STATUS_IN_PROGRESS_BLUE,
  'writing-task': RUN_STATUS_IN_PROGRESS_BLUE,
  grading: RUN_STATUS_IN_PROGRESS_BLUE,
  'slot-finding': RUN_STATUS_IN_PROGRESS_BLUE,
  completing: RUN_STATUS_GATE_VIOLET,
  'ci-watching': RUN_STATUS_GATE_VIOLET,
  'human-gating': RUN_STATUS_GATE_VIOLET,
};

export const TONE_COLORS: Record<DecisionPresentation['tone'], string> = {
  ok: colors.statusOk,
  warn: colors.statusWarn,
  fail: colors.statusFail,
  info: colors.accent,
};

export type SlotHistoryWorkspaceEntry = SlotRunHistoryEntry & {
  prNumber?: number | null;
  links?: Array<{ label?: string | null; url?: string | null }> | null;
};

export interface HistoryRecipeEvidenceSummary {
  artifactCount: number;
  pairCount: number;
  recipeRunId: string | null;
  artifactPath: string | null;
  primaryPair: VisualArtifactPair | null;
}

export interface HistoryRunVisualEvidenceSummary {
  pairCount: number;
  primaryPair: VisualArtifactPair | null;
}

export type SlotWorkspaceRouteFocus = ReturnType<typeof workspaceRouteContextParams>['workspace'];

export function slotGateFocusForWorkspace(
  workspace: SlotWorkspaceRouteFocus,
): 'ready' | 'review' | 'no-change' | null {
  if (workspace === 'ready') return 'ready';
  if (workspace === 'review') return 'review';
  return null;
}
