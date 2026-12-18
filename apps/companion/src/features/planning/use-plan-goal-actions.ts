import { useCallback } from 'react';

import {
  Methods,
  type WorkGraphGoalActivateParams,
  type WorkGraphGoalActivateResult,
  type WorkGraphGoalConfigureParams,
  type WorkGraphGoalConfigureResult,
  type WorkGraphListResult,
  type WorkGraphPauseResult,
} from '@farmslot/protocol';

import { currentPlanningRead, workGraphsPlanningQuery } from './planning-resources';

export type PlanGoalCommand =
  | { kind: 'configure'; params: WorkGraphGoalConfigureParams }
  | { kind: 'activate'; params: WorkGraphGoalActivateParams }
  | { kind: 'pause'; graphId: string };

function goalCommandGraphId(command: PlanGoalCommand): string {
  return command.kind === 'pause' ? command.graphId : command.params.graphId;
}

/**
 * AFK goal commands for one graph. Each command re-checks current planning authority against
 * the rendered graph list, so a stale card cannot configure, activate, or pause a goal.
 */
export function usePlanGoalActions(params: {
  graphsData: WorkGraphListResult | undefined;
  setBusyKey: (key: string | null) => void;
  setError: (error: string | null) => void;
  setNotice: (notice: string | null) => void;
}) {
  const { graphsData, setBusyKey, setError, setNotice } = params;
  return useCallback(
    async (command: PlanGoalCommand): Promise<boolean> => {
      setBusyKey(`goal:${goalCommandGraphId(command)}`);
      setError(null);
      setNotice(null);
      try {
        const { client } = currentPlanningRead(workGraphsPlanningQuery, graphsData);
        if (command.kind === 'configure') {
          const result = await client.request<WorkGraphGoalConfigureResult>(
            Methods.WORK_GRAPH_GOAL_CONFIGURE,
            command.params,
          );
          setNotice(
            result.requiresApproval
              ? 'Goal caps expanded: the goal is back in draft and needs activation.'
              : 'Goal saved as draft.',
          );
        } else if (command.kind === 'activate') {
          await client.request<WorkGraphGoalActivateResult>(
            Methods.WORK_GRAPH_GOAL_ACTIVATE,
            command.params,
          );
          setNotice('AFK goal activated.');
        } else {
          await client.request<WorkGraphPauseResult>(Methods.WORK_GRAPH_PAUSE, {
            graphId: command.graphId,
          });
          setNotice('Plan paused; the AFK goal holds until re-approved.');
        }
        return true;
      } catch (err) {
        // The gateway rejects stale digests, wrong phrases and out-of-range caps with an
        // operator-facing message; surface it on the Plan screen.
        setError(err instanceof Error ? err.message : String(err));
        return false;
      } finally {
        setBusyKey(null);
      }
    },
    [graphsData, setBusyKey, setError, setNotice],
  );
}
