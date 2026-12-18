import type { useRouter } from 'expo-router';
import { useCallback, useMemo } from 'react';

import {
  filterWorkGraphsByProjectScope,
  type LivePlanTarget,
  type WorkGraphDismissRun,
  type WorkGraphListResult,
} from '@farmslot/protocol';

import { useViewChoice } from '../../components/view-state';

import { openLivePlanTarget } from './live-plan-navigation';
import { PLAN_GRAPH_FIELD, PLAN_NODE_FIELD } from './plan-model';
import { usePlanGoalActions } from './use-plan-goal-actions';
import { usePlanGraphDismiss } from './use-plan-graph-dismiss';

/**
 * Graph-card state and commands for the Plan screen: focused graph and node (URL view state),
 * one-tap targets, AFK goal commands and Dismiss / Delete / Clear settled.
 */
export function usePlanGraphActions(params: {
  router: Pick<ReturnType<typeof useRouter>, 'push'>;
  graphsData: WorkGraphListResult | undefined;
  selectedProjects: readonly string[];
  runs: readonly WorkGraphDismissRun[];
  setBusyKey: (key: string | null) => void;
  setError: (error: string | null) => void;
  setNotice: (notice: string | null) => void;
}) {
  const { router, graphsData, selectedProjects, runs, setBusyKey, setError, setNotice } = params;
  const [selectedGraphId, setSelectedGraphId] = useViewChoice(PLAN_GRAPH_FIELD);
  const [selectedNodeId, setSelectedNodeId] = useViewChoice(PLAN_NODE_FIELD);
  const selectGraph = useCallback(
    (id: string) => {
      setSelectedNodeId(null);
      setSelectedGraphId((cur) => (cur === id ? null : id));
    },
    [setSelectedGraphId, setSelectedNodeId],
  );
  const openTarget = useCallback(
    (target: LivePlanTarget) =>
      openLivePlanTarget(router, target, (cause) =>
        setError(cause instanceof Error ? cause.message : String(cause)),
      ),
    [router, setError],
  );
  const runGoalCommand = usePlanGoalActions({ graphsData, setBusyKey, setError, setNotice });
  const graphs = useMemo(
    () => filterWorkGraphsByProjectScope(graphsData?.graphs ?? [], selectedProjects),
    [graphsData?.graphs, selectedProjects],
  );
  const { dismissGraph, clearable, clearSettled } = usePlanGraphDismiss({
    graphsData,
    graphs,
    runs,
    setBusyKey,
    setError,
    setNotice,
  });
  const actions = useMemo(
    () => ({
      selectGraph,
      openLivePlanTarget: openTarget,
      runGoalCommand,
      dismissGraph,
      clearSettled: () => void clearSettled(),
    }),
    [clearSettled, dismissGraph, openTarget, runGoalCommand, selectGraph],
  );
  return {
    state: { selectedGraphId, selectedNodeId, clearableGraphCount: clearable.length },
    actions,
  };
}
