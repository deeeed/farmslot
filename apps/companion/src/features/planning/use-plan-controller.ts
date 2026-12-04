import AsyncStorage from '@react-native-async-storage/async-storage';
import { useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  type BacklogItem,
  type BacklogStatus,
  buildOvernightDigest,
  buildSlotMultiplexerSummary,
  isUnscopedGlobalRoadmapItem,
  type MachinePauseRestoreResult,
  Methods,
  type QueueItem,
  type RunStatus,
  viewChoiceField,
} from '@farmslot/protocol';

import { useViewChoice } from '../../components/view-state';
import { useResourceQuery } from '../../hooks/useResourceQuery';
import { runWorkspacePathnameForStatus } from '../../lib/legacy-run-route';
import { spacing } from '../../lib/theme';
import { useWorkspaceRenderAccess } from '../../lib/use-workspace-render-access';
import { useConnectionStore } from '../../store/connection';
import { useFilterStore } from '../../store/filters';
import { useFleetStore } from '../../store/fleet';
import { useRunStore } from '../../store/runs';

import {
  COMPANION_OVERNIGHT_MODE_KEY,
  filterCompanionPlanInputs,
  parseCompanionOvernightMode,
  type PlanSegment,
  serializeCompanionOvernightMode,
} from './plan-model';
import {
  backlogPlanningQuery,
  currentPlanningRead,
  dispatchQueuePlanningQuery,
  roadmapPlanningQuery,
  workGraphsPlanningQuery,
} from './planning-resources';

const BACKLOG_ORDER: Record<BacklogStatus, number> = {
  ready: 0,
  candidate: 1,
  'needs-attention': 2,
  failed: 3,
  running: 4,
  dispatching: 5,
  queued: 6,
  done: 7,
  archived: 8,
};

export function usePlanController() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const access = useWorkspaceRenderAccess();
  const connected = useConnectionStore(
    (state) => state.status === 'connected' && state.workspaceAccess === 'farm',
  );
  const selectedProjects = useFilterStore((state) => state.filters.projects);
  const selectedMachines = useFilterStore((state) => state.filters.machines);
  const fleetSlots = useFleetStore((state) => state.fleet?.slots ?? []);
  const runs = useRunStore((state) => state.runs);

  const [segment, setSegment] = useViewChoice(
    viewChoiceField<PlanSegment>('tab', 'queue', ['queue', 'graph', 'ideas']),
  );
  const [overnightMode, setOvernightMode] = useState(false);
  const [digestDismissed, setDigestDismissed] = useState(false);
  const [selectedGraphId, setSelectedGraphId] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const queueQuery = useResourceQuery(access === 'farm' ? dispatchQueuePlanningQuery : undefined);
  const backlogQuery = useResourceQuery(access === 'farm' ? backlogPlanningQuery : undefined);
  const graphsQuery = useResourceQuery(access === 'farm' ? workGraphsPlanningQuery : undefined);
  const roadmapQuery = useResourceQuery(access === 'farm' ? roadmapPlanningQuery : undefined);

  useEffect(() => {
    let active = true;
    void AsyncStorage.getItem(COMPANION_OVERNIGHT_MODE_KEY)
      .then((raw) => {
        if (active) setOvernightMode(parseCompanionOvernightMode(raw));
      })
      .catch(() => {
        // Storage unavailable; keep default false.
      });
    return () => {
      active = false;
    };
  }, []);

  const toggleOvernightMode = useCallback((next: boolean) => {
    setOvernightMode(next);
    void AsyncStorage.setItem(
      COMPANION_OVERNIGHT_MODE_KEY,
      serializeCompanionOvernightMode(next),
    ).catch(() => {
      // Ignore persistence failures.
    });
  }, []);

  const filtered = useMemo(
    () =>
      filterCompanionPlanInputs({
        slots: fleetSlots,
        runs,
        queueItems: queueQuery.data?.items ?? [],
        selectedProjects,
        selectedMachines,
      }),
    [fleetSlots, queueQuery.data?.items, runs, selectedMachines, selectedProjects],
  );

  const summary = useMemo(() => buildSlotMultiplexerSummary(filtered), [filtered]);
  const digest = useMemo(() => buildOvernightDigest({ runs: filtered.runs }), [filtered.runs]);

  const backlogItems = useMemo(
    () =>
      (backlogQuery.data?.items ?? [])
        .filter((item) => item.status !== 'archived' && item.status !== 'done')
        .filter((item) => selectedProjects.length === 0 || selectedProjects.includes(item.project))
        .sort(
          (a, b) =>
            BACKLOG_ORDER[a.status] - BACKLOG_ORDER[b.status] ||
            Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
        ),
    [backlogQuery.data?.items, selectedProjects],
  );

  const workGraphs = useMemo(
    () =>
      (graphsQuery.data?.graphs ?? []).filter(
        ({ graph }) => selectedProjects.length === 0 || selectedProjects.includes(graph.project),
      ),
    [graphsQuery.data?.graphs, selectedProjects],
  );

  const roadmapItems = useMemo(
    () =>
      (roadmapQuery.data?.items ?? [])
        .filter(
          (item) =>
            selectedProjects.length === 0 ||
            selectedProjects.includes(item.project) ||
            item.targetProjects?.some((project) => selectedProjects.includes(project)) ||
            isUnscopedGlobalRoadmapItem(item),
        )
        .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)),
    [roadmapQuery.data?.items, selectedProjects],
  );

  const restoreParkedRun = useCallback(
    async (run: {
      runId: string;
      machine: string | null;
      title: string;
      generation: number | null;
    }) => {
      if (!run.machine) {
        router.push({
          pathname: runWorkspacePathnameForStatus('monitoring'),
          params: { runId: run.runId },
        });
        return;
      }
      const client = useConnectionStore.getState().client;
      if (!client || !connected) {
        setError('Connect to the gateway before restoring a parked run.');
        return;
      }
      setBusyKey(`restore:${run.runId}`);
      setError(null);
      setNotice(null);
      try {
        const preview = await client.request<MachinePauseRestoreResult>(
          Methods.MACHINE_PAUSE_RESTORE,
          {
            machine: run.machine,
            selector: { kind: 'include', runIds: [run.runId] },
          },
        );
        const generation =
          preview.runs.find((entry) => entry.runId === run.runId)?.generation ??
          run.generation ??
          1;
        const result = await client.request<MachinePauseRestoreResult>(
          Methods.MACHINE_PAUSE_RESTORE,
          {
            machine: run.machine,
            selector: { kind: 'include', runIds: [run.runId] },
            execute: true,
            previewId: preview.previewId,
            reviewedTargets: [{ runId: run.runId, generation }],
          },
        );
        if (result.restoreQueued) {
          setNotice(`Queued deferred restore for ${run.title}.`);
        } else if (result.ok) {
          setNotice(`Restore started for ${run.title}.`);
        } else {
          setError(`Restore ${result.outcome} for ${run.title}.`);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyKey(null);
      }
    },
    [connected, router],
  );

  const cancelQueueItem = useCallback(
    async (item: QueueItem) => {
      setBusyKey(`queue:${item.id}`);
      setError(null);
      setNotice(null);
      try {
        const command = currentPlanningRead(dispatchQueuePlanningQuery, queueQuery.data);
        await command.client.request(Methods.DISPATCH_QUEUE_REMOVE, { itemId: item.id });
        setNotice(`Removed ${item.label || item.ticketOrPr} from queue.`);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyKey(null);
      }
    },
    [queueQuery.data],
  );

  const runBacklogAction = useCallback(
    async (item: BacklogItem, action: 'ready' | 'enqueue') => {
      setBusyKey(`backlog:${item.id}`);
      setError(null);
      setNotice(null);
      try {
        const command = currentPlanningRead(backlogPlanningQuery, backlogQuery.data);
        await command.client.request(
          action === 'ready' ? Methods.BACKLOG_MARK_READY : Methods.BACKLOG_ENQUEUE,
          { itemId: item.id },
        );
        setNotice(
          action === 'ready' ? `Marked ${item.title} ready.` : `Queued ${item.title} for dispatch.`,
        );
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyKey(null);
      }
    },
    [backlogQuery.data],
  );

  return {
    state: {
      segment,
      overnightMode,
      digestDismissed,
      selectedGraphId,
      summary,
      digest,
      backlogItems,
      workGraphs,
      roadmapItems,
      queueObservation: queueQuery,
      backlogObservation: backlogQuery,
      graphsObservation: graphsQuery,
      roadmapObservation: roadmapQuery,
      connected,
      canRead: access === 'farm',
      busyKey,
      notice,
      error,
      bottomPadding: insets.bottom + spacing.xxxl,
    },
    actions: {
      setSegment,
      toggleOvernightMode,
      dismissDigest: () => setDigestDismissed(true),
      showDigest: () => setDigestDismissed(false),
      selectGraph: (id: string) => setSelectedGraphId((cur) => (cur === id ? null : id)),
      openSlot: (slotId: string) => router.push({ pathname: '/slot/[id]', params: { id: slotId } }),
      openRun: (runId: string, status?: RunStatus) =>
        router.push({ pathname: runWorkspacePathnameForStatus(status), params: { runId } }),
      restoreParkedRun,
      cancelQueueItem,
      markBacklogReady: (item: BacklogItem) => runBacklogAction(item, 'ready'),
      enqueueBacklogItem: (item: BacklogItem) => runBacklogAction(item, 'enqueue'),
      openBacklogItem: (id: string) => router.push({ pathname: '/backlog/[id]', params: { id } }),
      openCreateBacklog: () => router.push('/backlog/create'),
      openRoadmapItem: (id: string) => router.push({ pathname: '/roadmap/[id]', params: { id } }),
    },
  };
}
