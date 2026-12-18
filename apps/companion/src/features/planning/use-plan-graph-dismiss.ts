import { useCallback, useMemo } from 'react';

import {
  Methods,
  type WorkGraphArchiveResult,
  type WorkGraphDeleteResult,
  type WorkGraphDismissRun,
  type WorkGraphListResult,
  type WorkGraphProjection,
  workGraphsToClear,
} from '@farmslot/protocol';

import { currentPlanningRead, workGraphsPlanningQuery } from './planning-resources';

export type PlanGraphDismissMode = 'archive' | 'delete';

export type PlanGraphDismissOutcome = { ok: true } | { ok: false; error: string };

export type PlanGraphDismiss = (
  graphId: string,
  mode: PlanGraphDismissMode,
  force: boolean,
) => Promise<PlanGraphDismissOutcome>;

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/**
 * Dismiss (archive), Delete and "Clear stale/settled" for Plan graph cards. Every request goes
 * through the same stale-safe planning read as goal commands; the gateway re-checks executing
 * runs and refuses unless the operator explicitly forces.
 */
export function usePlanGraphDismiss(params: {
  graphsData: WorkGraphListResult | undefined;
  graphs: readonly WorkGraphProjection[];
  runs: readonly WorkGraphDismissRun[];
  setBusyKey: (key: string | null) => void;
  setError: (error: string | null) => void;
  setNotice: (notice: string | null) => void;
}) {
  const { graphsData, graphs, runs, setBusyKey, setError, setNotice } = params;
  const request = useCallback(
    (graphId: string, mode: PlanGraphDismissMode, force: boolean) => {
      const { client } = currentPlanningRead(workGraphsPlanningQuery, graphsData);
      const body = { graphId, ...(force ? { force: true } : {}) };
      return mode === 'archive'
        ? client.request<WorkGraphArchiveResult>(Methods.WORK_GRAPH_ARCHIVE, body)
        : client.request<WorkGraphDeleteResult>(Methods.WORK_GRAPH_DELETE, body);
    },
    [graphsData],
  );

  const dismissGraph = useCallback<PlanGraphDismiss>(
    async (graphId, mode, force) => {
      setBusyKey(`dismiss:${graphId}`);
      setNotice(null);
      try {
        const result = await request(graphId, mode, force);
        setNotice(
          `${mode === 'archive' ? 'Dismissed' : 'Deleted'} plan${
            result.cancelledQueueItems ? `; cancelled ${result.cancelledQueueItems} queued` : ''
          }.`,
        );
        return { ok: true };
      } catch (cause) {
        // Refusals ("N run(s) still executing") are expected; the card shows them with Force.
        return { ok: false, error: errorText(cause) };
      } finally {
        setBusyKey(null);
      }
    },
    [request, setBusyKey, setNotice],
  );

  const clearable = useMemo(() => workGraphsToClear(graphs, runs, Date.now()), [graphs, runs]);

  const clearSettled = useCallback(async () => {
    setBusyKey('dismiss:clear');
    setError(null);
    setNotice(null);
    const skipped: string[] = [];
    for (const projection of clearable) {
      try {
        await request(projection.graph.id, 'archive', false);
      } catch (cause) {
        // Never forced in bulk: a refused plan is reported and left for an explicit Dismiss.
        skipped.push(`${projection.graph.title} (${errorText(cause)})`);
      }
    }
    setBusyKey(null);
    const cleared = clearable.length - skipped.length;
    setNotice(`Cleared ${cleared} plan(s).`);
    if (skipped.length) setError(`Skipped ${skipped.length}: ${skipped.join('; ')}`);
  }, [clearable, request, setBusyKey, setError, setNotice]);

  return { dismissGraph, clearable, clearSettled };
}
