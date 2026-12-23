import {
  isTerminalRunStatus,
  liveGateParkView,
  type Run,
  type RunListEvidenceSource,
  runListEvidenceSummary,
  type RunListRow,
} from '@farmslot/protocol';

import { DECISION_EVIDENCE_RECIPE_RUN_PARAM } from '../../lib/artifact-url';
import { runWorkspacePathnameForStatus } from '../../lib/legacy-run-route';

export type RunCardDestinationHref =
  | {
      pathname: '/workspace/slot/[slotId]/slot';
      params: { slotId: string; runId: string; recipeRun?: string };
    }
  | {
      pathname: ReturnType<typeof runWorkspacePathnameForStatus>;
      params: { runId: string; recipeRun?: string };
    };

/**
 * The route param that opens a run on its decision evidence, for a run that has some. It pins
 * the workspace away from recipe runs, so a run with nothing recorded must not carry it. `runId`
 * names the run being opened when the loaded `run` may be another one.
 */
export function decisionEvidenceRouteParams(
  run: ({ id: string } & RunListEvidenceSource) | null,
  runId = run?.id,
): { recipeRun?: string } {
  if (!run || run.id !== runId) return {};
  const recorded = run.decisions?.length || runListEvidenceSummary(run).artifactCount;
  return recorded ? { recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM } : {};
}

/**
 * Resolve where tapping a run card in Runs / Review lists should navigate:
 * - Slot-bound active/non-terminal runs (whose slot has not been freed via park) open the
 *   Unified Slot View seamlessly.
 * - Completed/terminal runs and detached runs without a slot open `/workspace/run/[runId]/*`.
 */
export function resolveRunCardHref(
  run: Pick<RunListRow, 'id' | 'slotId' | 'status'> &
    RunListEvidenceSource &
    Partial<Pick<Run, 'park'>>,
): RunCardDestinationHref {
  const slotId = run.slotId?.trim();
  const slotFreedByPark = liveGateParkView(run)?.slotState === 'freed';
  if (slotId && !isTerminalRunStatus(run.status) && !slotFreedByPark) {
    return {
      pathname: '/workspace/slot/[slotId]/slot',
      params: {
        slotId,
        runId: run.id,
        ...decisionEvidenceRouteParams(run),
      },
    };
  }
  return {
    pathname: runWorkspacePathnameForStatus(run.status),
    params: {
      runId: run.id,
      ...decisionEvidenceRouteParams(run),
    },
  };
}
