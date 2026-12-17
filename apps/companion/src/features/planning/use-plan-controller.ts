import AsyncStorage from '@react-native-async-storage/async-storage';
import { useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  type BacklogItem,
  type BacklogStatus,
  buildAfkDigest,
  buildMultiGraphOverview,
  buildSlotMultiplexerSummary,
  DEFAULT_EXECUTION_PLAN_TAB,
  isUnscopedGlobalRoadmapItem,
  type MachinePauseRestoreResult,
  Methods,
  type QueueItem,
  type RunStatus,
  type SlotStatus,
  viewChoiceField,
} from '@farmslot/protocol';

import { useViewChoice } from '../../components/view-state';
import { useResourceQuery } from '../../hooks/useResourceQuery';
import { runWorkspacePathnameForStatus } from '../../lib/legacy-run-route';
import { useSafeIsFocused } from '../../lib/safe-navigation-focus';
import { spacing } from '../../lib/theme';
import { useWorkspaceRenderAccess } from '../../lib/use-workspace-render-access';
import { useConnectionStore } from '../../store/connection';
import { useFilterStore } from '../../store/filters';
import { useFleetStore } from '../../store/fleet';
import { useRunStore } from '../../store/runs';

import {
  COMPANION_AFK_MODE_KEY,
  filterCompanionPlanInputs,
  parseCompanionAfkMode,
  type PlanSegment,
  serializeCompanionAfkMode,
} from './plan-model';
import {
  backlogPlanningQuery,
  currentPlanningRead,
  dispatchQueuePlanningQuery,
  roadmapPlanningQuery,
  workGraphsPlanningQuery,
} from './planning-resources';

const EMPTY_SLOTS: SlotStatus[] = [];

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

function buildScopedGraphOverview(
  graphs: Parameters<typeof buildMultiGraphOverview>[0]['graphs'],
  selectedProjects: readonly string[],
  backlogItems: readonly BacklogItem[],
) {
  const scoped = graphs.filter(
    ({ graph }) => selectedProjects.length === 0 || selectedProjects.includes(graph.project),
  );
  return buildMultiGraphOverview({ graphs: scoped, backlogItems });
}

export function usePlanController() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const focused = useSafeIsFocused();
  const access = useWorkspaceRenderAccess();
  const authorityEpoch = useConnectionStore((state) => state.authorityEpoch);
  const connected = useConnectionStore(
    (state) => state.status === 'connected' && state.workspaceAccess === 'farm',
  );
  const selectedProjects = useFilterStore((state) => state.filters.projects);
  const selectedMachines = useFilterStore((state) => state.filters.machines);
  const fleetSlots = useFleetStore((state) => state.fleet?.slots) ?? EMPTY_SLOTS;
  const runs = useRunStore((state) => state.runs);

  const [segment, setSegment] = useViewChoice(
    viewChoiceField<PlanSegment>('tab', DEFAULT_EXECUTION_PLAN_TAB, ['graph', 'queue', 'ideas']),
  );
  const [afkMode, setAfkMode] = useState(false);
  const [digestDismissed, setDigestDismissed] = useState(false);
  const [selectedGraphId, setSelectedGraphId] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const observePlanning = focused && access === 'farm';
  const liveQueueQuery = useResourceQuery(observePlanning ? dispatchQueuePlanningQuery : undefined);
  const liveBacklogQuery = useResourceQuery(observePlanning ? backlogPlanningQuery : undefined);
  const liveGraphsQuery = useResourceQuery(observePlanning ? workGraphsPlanningQuery : undefined);
  const liveRoadmapQuery = useResourceQuery(observePlanning ? roadmapPlanningQuery : undefined);
  const lastFocusedQueries = useRef({
    epoch: authorityEpoch,
    queue: liveQueueQuery,
    backlog: liveBacklogQuery,
    graphs: liveGraphsQuery,
    roadmap: liveRoadmapQuery,
  });
  if (observePlanning || lastFocusedQueries.current.epoch !== authorityEpoch) {
    lastFocusedQueries.current = {
      epoch: authorityEpoch,
      queue: liveQueueQuery,
      backlog: liveBacklogQuery,
      graphs: liveGraphsQuery,
      roadmap: liveRoadmapQuery,
    };
  }
  const queueQuery = observePlanning ? liveQueueQuery : lastFocusedQueries.current.queue;
  const backlogQuery = observePlanning ? liveBacklogQuery : lastFocusedQueries.current.backlog;
  const graphsQuery = observePlanning ? liveGraphsQuery : lastFocusedQueries.current.graphs;
  const roadmapQuery = observePlanning ? liveRoadmapQuery : lastFocusedQueries.current.roadmap;

  useEffect(() => {
    let active = true;
    void AsyncStorage.getItem(COMPANION_AFK_MODE_KEY)
      .then((raw) => {
        if (active) setAfkMode(parseCompanionAfkMode(raw));
      })
      .catch(() => {
        // Storage unavailable; keep default false.
      });
    return () => {
      active = false;
    };
  }, []);

  const toggleAfkMode = useCallback((next: boolean) => {
    setAfkMode(next);
    void AsyncStorage.setItem(COMPANION_AFK_MODE_KEY, serializeCompanionAfkMode(next)).catch(() => {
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
  const digest = useMemo(() => buildAfkDigest({ runs: filtered.runs }), [filtered.runs]);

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

  const graphOverview = useMemo(
    () => buildScopedGraphOverview(graphsQuery.data?.graphs ?? [], selectedProjects, backlogItems),
    [backlogItems, graphsQuery.data?.graphs, selectedProjects],
  );
  const workGraphs = useMemo(() => graphOverview.cards.map((card) => card.graph), [graphOverview]);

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

  const dismissDigest = useCallback(() => setDigestDismissed(true), []);
  const showDigest = useCallback(() => setDigestDismissed(false), []);
  const selectGraph = useCallback(
    (id: string) => setSelectedGraphId((cur) => (cur === id ? null : id)),
    [],
  );
  const openSlot = useCallback(
    (slotId: string) => router.push({ pathname: '/slot/[id]', params: { id: slotId } }),
    [router],
  );
  const openRun = useCallback(
    (runId: string, status?: RunStatus) =>
      router.push({ pathname: runWorkspacePathnameForStatus(status), params: { runId } }),
    [router],
  );
  const markBacklogReady = useCallback(
    (item: BacklogItem) => runBacklogAction(item, 'ready'),
    [runBacklogAction],
  );
  const enqueueBacklogItem = useCallback(
    (item: BacklogItem) => runBacklogAction(item, 'enqueue'),
    [runBacklogAction],
  );
  const openBacklogItem = useCallback(
    (id: string) => router.push({ pathname: '/backlog/[id]', params: { id } }),
    [router],
  );
  const openCreateBacklog = useCallback(() => router.push('/backlog/create'), [router]);
  const openRoadmapItem = useCallback(
    (id: string) => router.push({ pathname: '/roadmap/[id]', params: { id } }),
    [router],
  );

  const actions = useMemo(
    () => ({
      setSegment,
      toggleAfkMode,
      dismissDigest,
      showDigest,
      selectGraph,
      openSlot,
      openRun,
      restoreParkedRun,
      cancelQueueItem,
      markBacklogReady,
      enqueueBacklogItem,
      openBacklogItem,
      openCreateBacklog,
      openRoadmapItem,
    }),
    [
      cancelQueueItem,
      dismissDigest,
      enqueueBacklogItem,
      markBacklogReady,
      openBacklogItem,
      openCreateBacklog,
      openRoadmapItem,
      openRun,
      openSlot,
      restoreParkedRun,
      selectGraph,
      setSegment,
      showDigest,
      toggleAfkMode,
    ],
  );

  return {
    state: {
      segment,
      afkMode,
      digestDismissed,
      selectedGraphId,
      summary,
      digest,
      backlogItems,
      workGraphs,
      activePlansCount: graphOverview.activeCount,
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
    actions,
  };
}
