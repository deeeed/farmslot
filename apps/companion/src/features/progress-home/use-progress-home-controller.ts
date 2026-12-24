import { useCallback, useEffect, useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';

import {
  type NativeSessionInfo,
  selectVisibleActiveRuns,
  slotMachineMap,
  WORK_PANEL_FIELD,
  WORKBENCH_SEL_FIELD,
  type WorkPanelTab,
} from '@farmslot/protocol';
import { canActOn } from '@farmslot/protocol/client-cache';
import { type NeedsCallItem, needsCallItems } from '@farmslot/review-dispatch';

import { useViewChoice, useViewUpdate } from '../../components/view-state';
import { presentDecision } from '../../lib/decision-presentation';
import { useOperatorPrefs } from '../../lib/operator-prefs';
import { getResourceCache, getResourceNativeOwnerId } from '../../lib/resource-cache';
import { retryNativeDecisions, retryNativeRuns } from '../../lib/run-collections';
import { useSafeIsFocused } from '../../lib/safe-navigation-focus';
import {
  filterWaitingStandaloneNativeSessions,
  INBOX_COPILOT_STATUS_QUERY,
  isCopilotSessionActive,
  nativeSessionHref,
  resolveLocalGatewayMachine,
  standaloneListQueryForPrincipal,
} from '../../lib/sessions-screen';
import { useWorkspaceRenderAccess } from '../../lib/use-workspace-render-access';
import { decisionWorkspaceRouteParams } from '../../lib/workspace-navigation';
import { useConnectionStore } from '../../store/connection';
import { useDecisionStore } from '../../store/decisions';
import { useFeatureFlagsStore } from '../../store/feature-flags';
import { filterDecisions, useFilterStore } from '../../store/filters';
import { useFleetStore } from '../../store/fleet';
import { useHeldConnection } from '../../store/held-connection';
import { useRunStore } from '../../store/runs';
import {
  buildSlotFilterContextMap,
  selectInboxSlotFilterSignatures,
} from '../inbox/use-inbox-list-data';
import { dispatchQueuePlanningQuery, roadmapPlanningQuery } from '../planning/planning-resources';
import { useHeldRead } from '../workers/use-held-read';

import { type ActiveWorkRow, activeWorkRows, sessionRowKey } from './active-work-rows';
import type { HomeSheet } from './command-send';
import { useArrive, useCommandBar } from './use-command-bar';

const NO_SESSIONS: readonly NativeSessionInfo[] = [];

/** Everything Home shows is a read. No agent session starts until the operator sends something. */
function useHomeReads() {
  const focused = useSafeIsFocused();
  const farm = useWorkspaceRenderAccess() === 'farm';
  const active = focused && farm;
  const copilotOn = useFeatureFlagsStore((state) => state.flags.copilot);
  const sessionsQuery = useConnectionStore((state) =>
    standaloneListQueryForPrincipal(state.principalId, getResourceNativeOwnerId),
  );
  const sessions = useHeldRead(active, sessionsQuery);
  const copilot = useHeldRead(active && copilotOn, INBOX_COPILOT_STATUS_QUERY);
  const ideas = useHeldRead(active, roadmapPlanningQuery);
  const queue = useHeldRead(active, dispatchQueuePlanningQuery);
  const decisions = useDecisionStore((state) => state.observation);
  const runs = useRunStore((state) => state.observation);
  const retry = () => {
    const cache = getResourceCache();
    return Promise.all([
      retryNativeDecisions(),
      retryNativeRuns(),
      cache?.retry(roadmapPlanningQuery),
      cache?.retry(dispatchQueuePlanningQuery),
      sessionsQuery && cache?.retry(sessionsQuery),
    ]);
  };
  // An account that owns no chats has no list to wait for.
  const sessionsLoaded = sessions.data !== undefined || !sessionsQuery;
  return { sessions, sessionsLoaded, copilot, ideas, queue, decisions, runs, retry };
}

function useHomeLists(reads: ReturnType<typeof useHomeReads>) {
  const filters = useFilterStore((state) => state.filters);
  const runs = useRunStore((state) => state.runs);
  const decisions = useDecisionStore((state) => state.decisions);
  // Slots change many times a minute; these lists only need where each one is.
  const signatures = useFleetStore(
    useShallow((state) => selectInboxSlotFilterSignatures(state.fleet?.slots)),
  );
  const slotMachines = useFleetStore(
    useShallow((state) => slotMachineMap(state.fleet?.slots ?? [])),
  );
  const localMachine = useFleetStore((state) => resolveLocalGatewayMachine(state.fleet?.slots));
  const sessions = reads.sessions.data?.sessions ?? NO_SESSIONS;
  const copilot = reads.copilot.data?.session;

  const activeRuns = useMemo(
    () => selectVisibleActiveRuns(runs, { ...filters, slotMachines }),
    [filters, runs, slotMachines],
  );
  const calls = useMemo(() => {
    const slots = buildSlotFilterContextMap(signatures);
    return needsCallItems({
      decisions: filterDecisions(decisions, filters, slots),
      waitingSessions: filterWaitingStandaloneNativeSessions(
        sessions,
        filters,
        copilot,
        localMachine,
      ),
      activeRuns,
      slots: [...slots].map(([slot, place]) => ({ slot, ...place })),
    });
  }, [activeRuns, copilot, decisions, filters, localMachine, sessions, signatures]);
  const work = useMemo(
    () => activeWorkRows({ sessions, activeRuns, filters, copilot, localMachine }),
    [activeRuns, copilot, filters, localMachine, sessions],
  );
  const sessionsByKey = useMemo(
    () => new Map(sessions.map((session) => [sessionRowKey(session), session])),
    [sessions],
  );
  return { calls, work, sessionsByKey, projects: filters.projects };
}

/** The open unit is view state, so a link or a restart shows the same Work Inspector tab. */
function useWorkInspector(sessions: ReadonlyMap<string, NativeSessionInfo>) {
  const [selected] = useViewChoice(WORKBENCH_SEL_FIELD);
  const [panel, setPanel] = useViewChoice(WORK_PANEL_FIELD);
  const update = useViewUpdate();
  const [last, setLast] = useState<{ key: string; tab: WorkPanelTab }>();
  const open = panel !== 'closed' && sessions.get(selected)?.observableWork !== undefined;
  // Kept while the sheet slides out, so it does not go blank.
  useEffect(() => {
    if (open) setLast({ key: selected, tab: panel });
  }, [open, panel, selected]);
  const key = open ? selected : last?.key;
  return {
    open,
    session: key === undefined ? undefined : sessions.get(key),
    tab: open ? panel : (last?.tab ?? 'steps'),
    setTab: setPanel,
    inspect: useCallback(
      (row: string) =>
        update((view) => {
          view.set(WORKBENCH_SEL_FIELD, row);
          view.set(WORK_PANEL_FIELD, 'steps');
        }),
      [update],
    ),
    close: useCallback(
      () =>
        update((view) => {
          view.set(WORKBENCH_SEL_FIELD, '');
          view.set(WORK_PANEL_FIELD, 'closed');
        }),
      [update],
    ),
  };
}

export function useProgressHomeController() {
  const reads = useHomeReads();
  const lists = useHomeLists(reads);
  const connected = useHeldConnection();
  const lead = useOperatorPrefs()['lead.mode'];
  const [sheet, setSheet] = useState<HomeSheet>();
  /** Closes this sheet and never one that has taken its place. */
  const closeSheet = useCallback(
    (name: HomeSheet) => setSheet((open) => (open === name ? undefined : open)),
    [],
  );
  const inspector = useWorkInspector(lists.sessionsByKey);
  const { inspect } = inspector;
  const arrive = useArrive();
  const bar = useCommandBar({
    lead,
    sessions: lists.sessionsByKey,
    awake: isCopilotSessionActive(reads.copilot.data?.session),
    openSheet: setSheet,
  });
  // The last ticket was removed, or this farm has none: the next list must not open the sheet itself.
  if (sheet === 'dispatch' && !bar.state.tickets.length) setSheet(undefined);

  const openCall = useCallback(
    (item: NeedsCallItem) => {
      if (item.kind === 'session') arrive(nativeSessionHref(item.session));
      else if (item.kind === 'run') arrive({ pathname: '/run/[id]', params: { id: item.run.id } });
      else {
        const { kind, runId } = presentDecision(item.decision);
        arrive({
          pathname: '/decision/[id]',
          params: {
            id: item.decision.id,
            ...decisionWorkspaceRouteParams(kind),
            ...(runId ? { runId } : {}),
          },
        });
      }
    },
    [arrive],
  );
  const openWork = useCallback(
    (row: ActiveWorkRow) => {
      if (row.kind === 'work') inspect(row.key);
      else if (row.kind === 'session') arrive(nativeSessionHref(row.session));
      else arrive({ pathname: '/run/[id]', params: { id: row.run.id } });
    },
    [arrive, inspect],
  );
  const openChat = useCallback(
    (session: NativeSessionInfo) => void arrive(nativeSessionHref(session)),
    [arrive],
  );
  const openInbox = useCallback(() => void arrive('/(tabs)/inbox'), [arrive]);

  return {
    state: {
      ...lists,
      reads,
      lead,
      sheet,
      ideas: reads.ideas.data,
      callsLoaded: reads.decisions.data !== undefined,
      workLoaded: reads.runs.data !== undefined && reads.sessionsLoaded,
      canEditIdeas: canActOn(reads.ideas, connected),
    },
    actions: { openSheet: setSheet, closeSheet, openCall, openWork, openChat, openInbox, arrive },
    inspector,
    bar,
  };
}
