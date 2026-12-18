import { selectWaitingStandaloneNativeSessions } from '@farmslot/protocol';

import { activeSidebarRuns, type ShellRoute } from '../app-shell-nav-model.js';
import { type ShellActivityCounts, shellActivityCounts } from '../shared/summary-bar-model.js';

import type { AppShellHost } from './types.js';

type ActivityHost = Pick<
  AppShellHost,
  | 'pinnedNativeSessionsByKey'
  | 'pinnedCopilotSession'
  | 'runs'
  | 'globalFilters'
  | 'fleetSlots'
  | 'decisionCount'
>;

/** Session, run, and attention counts for the slim activity bar. */
export function shellActivityForHost(host: ActivityHost): ShellActivityCounts {
  const sessions = [...host.pinnedNativeSessionsByKey.values()];
  const waiting = selectWaitingStandaloneNativeSessions(
    sessions,
    host.pinnedCopilotSession?.nativeSession,
  );
  return shellActivityCounts({
    sessions,
    waitingSessions: waiting.length,
    activeRuns: activeSidebarRuns(
      host.runs,
      host.globalFilters,
      host.fleetSlots,
      Number.MAX_SAFE_INTEGER,
    ),
    pendingDecisions: host.decisionCount,
  });
}

/** Routes whose views honor the global project/machine filters. */
const FLEET_SCOPED_ROUTES: ReadonlySet<ShellRoute> = new Set<ShellRoute>([
  'fleet',
  'runs',
  'prs',
  'plan',
  'backlog',
  'evals',
]);

export function routeShowsGlobalFilters(route: ShellRoute): boolean {
  return FLEET_SCOPED_ROUTES.has(route);
}
