import {
  type CopilotRuntimeSession,
  type NativeSessionInfo,
  type PendingDecision,
  type RunListRow,
  selectWaitingStandaloneNativeSessions,
  type SlotStatus,
} from '@farmslot/protocol';

import { resolveLocalGatewayMachine } from '../../utils/local-gateway-machine.js';
import { isPinnedNativeSessionVisible, type ShellRoute } from '../app-shell-nav-model.js';
import {
  buildNeedsYouQueue,
  selectShellWaitingSessions,
  type ShellWaitingHost,
} from '../decisions/needs-you-model.js';
import { type ShellActivityCounts, shellActivityCounts } from '../shared/summary-bar-model.js';

import type { AppShellHost } from './types.js';

type ActivitySession = Pick<
  NativeSessionInfo,
  'id' | 'executionNodeId' | 'state' | 'workerManaged' | 'pendingRequestSince' | 'queuedCount'
>;

interface ActivityHost {
  pinnedNativeSessionsByKey: ReadonlyMap<string, ActivitySession>;
  pinnedCopilotSession: Pick<CopilotRuntimeSession, 'nativeSession'> | null;
  globalFilters: AppShellHost['globalFilters'];
  fleetSlots: readonly Pick<SlotStatus, 'machine' | 'health'>[];
  needsYouCount: number;
}

/**
 * The Needs You urgent count: waiting chats, urgent decisions, and human-gate runs, each once, in
 * the global filters. The shell computes it once so every badge shows the queue Needs You opens.
 */
export function shellNeedsYouCount(
  host: ShellWaitingHost & {
    fleetSlots: readonly Pick<SlotStatus, 'slot' | 'machine' | 'project' | 'health'>[];
  },
  decisions: readonly PendingDecision[],
  activeRuns: readonly RunListRow[],
): number {
  return buildNeedsYouQueue({
    decisions,
    waitingSessions: selectShellWaitingSessions(host),
    activeRuns,
    filters: host.globalFilters,
    slots: host.fleetSlots,
  }).urgent.length;
}

/**
 * Session, run, and attention counts for the slim activity bar, in the same global-filter scope
 * as their destinations: `activeRuns` is the Runs Active tab and `needsYouCount` the Needs You queue.
 */
export function shellActivityForHost(
  host: ActivityHost,
  activeRuns: readonly Pick<RunListRow, 'status'>[],
): ShellActivityCounts {
  const sessions = [...host.pinnedNativeSessionsByKey.values()];
  const local = resolveLocalGatewayMachine(host.fleetSlots);
  const waiting = selectWaitingStandaloneNativeSessions(
    sessions,
    host.pinnedCopilotSession?.nativeSession,
  ).filter((session) => isPinnedNativeSessionVisible(session, host.globalFilters, local));
  return shellActivityCounts({
    sessions,
    waitingSessions: waiting.length,
    activeRuns,
    needsYou: host.needsYouCount,
  });
}

/** Routes where the filter picker is offered even before any filter is active. */
const FILTER_PICKER_ROUTES: ReadonlySet<ShellRoute> = new Set<ShellRoute>([
  'fleet',
  'runs',
  'prs',
  'plan',
  'roadmap',
  'backlog',
  'work-graphs',
  'evals',
  'decisions',
  'devices',
  'dispatch',
]);

/** Never filter-scoped: setup and the dev harness. */
const NO_FILTER_ROUTES: ReadonlySet<ShellRoute> = new Set<ShellRoute>(['onboarding', 'dev']);

/**
 * The bar stays hidden on chat, drops, settings, doctor, and sessions while no filter is active.
 * Once one is, its chips and `Clear` show on every route, so a filter that still narrows a view
 * (Sessions workers, pinned workspaces, Inbox) is never invisible.
 */
export function routeShowsGlobalFilters(route: ShellRoute, filtersActive: boolean): boolean {
  if (NO_FILTER_ROUTES.has(route)) return false;
  return filtersActive || FILTER_PICKER_ROUTES.has(route);
}
