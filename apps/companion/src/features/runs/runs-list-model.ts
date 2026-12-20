import {
  orderFamilyGroupsByRunList,
  type RunFamilyGroup,
  type RunListRow,
  selectRecentRunFamilyGroups,
  selectRunList,
  selectVisibleActiveRuns,
  viewChoiceField,
} from '@farmslot/protocol';

import type { SegmentedControlOption } from '../../components/ui/segmented-control-model';
import { targetWorkspaceRouteContextParams } from '../../lib/workspace-navigation';

/** `history` is a link's finished-only view; the History segment lists every run. */
export type RunsScopeTab = 'active' | 'history' | 'all';

export type RunsListRow =
  | { kind: 'family'; group: RunFamilyGroup; familyIndex: number; familyCount: number }
  | {
      kind: 'run';
      run: RunListRow;
      familyRunIndex: number;
      familyRunCount: number;
      isFamilyRoot: boolean;
      isLastFamilyRun: boolean;
    };

export type RunsEmptyStateKind =
  | { kind: 'syncing'; message: string }
  | { kind: 'search-empty' }
  | { kind: 'filter-empty'; message: string }
  | { kind: 'no-active-with-recent' }
  | { kind: 'sync-error'; message: string }
  | { kind: 'default-empty'; message: string };

export const DIFF_ROUTE_CONTEXT = targetWorkspaceRouteContextParams('diff');

export const RUNS_TAB_FIELD = viewChoiceField<RunsScopeTab>('runsTab', 'active', [
  'active',
  'history',
  'all',
]);

export const RUNS_SCOPE_OPTIONS: readonly SegmentedControlOption<RunsScopeTab>[] = [
  { value: 'active', label: 'Active' },
  { value: 'all', label: 'History' },
];

export function shortFamilyId(id: string): string {
  return id.length > 8 ? id.slice(0, 8) : id;
}

export function familyRetrospectiveLabel(group: RunFamilyGroup): string | null {
  if (group.pendingRetrospectiveCount > 0) {
    return `${group.pendingRetrospectiveCount} retro pending`;
  }
  if (group.retrospectiveCount > 0) {
    return `${group.retrospectiveCount} retro`;
  }
  return null;
}

export function formatFamilyMeta(group: RunFamilyGroup, latestRelativeTime: string): string {
  const parts: string[] = ['Runs below share this family'];
  if (group.activeCount) parts.push(`${group.activeCount} active`);
  if (group.comparisonCount) parts.push(`${group.comparisonCount} comparison`);
  if (group.pendingRetrospectiveCount) {
    parts.push(`${group.pendingRetrospectiveCount} pending retro`);
  } else if (group.retrospectiveCount) {
    parts.push(`${group.retrospectiveCount} retro recorded`);
  }
  if (group.variants.length) parts.push(`variants ${group.variants.join(', ')}`);
  if (group.latestCreatedAt && latestRelativeTime) parts.push(latestRelativeTime);
  return parts.join(' · ');
}

export function formatRunPositionLabel(
  familyRunIndex: number,
  familyRunCount: number,
  isFamilyRoot: boolean,
): string {
  if (familyRunCount === 1) return 'Only run';
  if (isFamilyRoot) return 'Root run';
  return `Child run ${familyRunIndex + 1}/${familyRunCount}`;
}

export function buildRunsListRows(visibleRuns: readonly RunListRow[]): RunsListRow[] {
  const groups = orderFamilyGroupsByRunList(visibleRuns);
  const hierarchicalGroups = groups.filter((group) => group.runs.length > 1);
  const familyIndexById = new Map(
    hierarchicalGroups.map((group, index) => [group.familyId, index]),
  );

  return groups.flatMap((group, familyIndex) => [
    ...(group.runs.length > 1
      ? [
          {
            kind: 'family' as const,
            group,
            familyIndex: familyIndexById.get(group.familyId) ?? familyIndex,
            familyCount: hierarchicalGroups.length,
          },
        ]
      : []),
    ...group.runs.map((run, index) => ({
      kind: 'run' as const,
      run,
      familyRunIndex: index,
      familyRunCount: group.runs.length,
      isFamilyRoot: run.id === group.familyId || run.parentRunId == null,
      isLastFamilyRun: index === group.runs.length - 1,
    })),
  ]);
}

export function selectRecentFamilyShortcuts(
  filteredRuns: readonly RunListRow[],
  lane: string,
  limit = 3,
): RunFamilyGroup[] {
  // Shortcuts follow the list: newest first in every lane, and no eval families under Hide evals.
  const sourceRuns =
    lane === 'product'
      ? selectRunList(filteredRuns, { scope: 'all', lane: 'product' })
      : filteredRuns;
  return selectRecentRunFamilyGroups(sourceRuns, limit);
}

export function formatRunsScopeSummary(input: {
  /** Every run in the project and machine scope, before this screen's own filters. */
  runs: readonly RunListRow[];
  hasFilters: boolean;
  hasSearchQuery: boolean;
  runFilterCount: number;
  shownCount: number;
}): string {
  // Failed prepares collapsed behind a newer retry are not rows, so they are not active packages.
  const activeCount = selectVisibleActiveRuns(input.runs).length;
  const base = `${activeCount} active package${activeCount === 1 ? '' : 's'} · ${input.runs.length} total`;
  const filteredSuffix = input.hasFilters ? ' · filtered' : '';
  const shownSuffix =
    input.runFilterCount > 0 || input.hasSearchQuery ? ` · ${input.shownCount} shown` : '';
  return `${base}${filteredSuffix}${shownSuffix}`;
}

export function deriveRunsSyncMessage(
  historyLoading: boolean,
  activeLoading: boolean,
): string | null {
  if (historyLoading) return 'Downloading run history…';
  if (activeLoading) return 'Downloading active runs…';
  return null;
}

export function deriveRunsEmptyState(input: {
  connected: boolean;
  runsSyncMessage: string | null;
  hasSearchQuery: boolean;
  hasFilters: boolean;
  showAllRuns: boolean;
  filteredRunsCount: number;
  lastSyncError: string | null;
}): RunsEmptyStateKind {
  if (input.connected && input.runsSyncMessage) {
    return { kind: 'syncing', message: input.runsSyncMessage };
  }
  if (input.hasSearchQuery) {
    return { kind: 'search-empty' };
  }
  if (input.connected && input.hasFilters && (input.showAllRuns || input.filteredRunsCount === 0)) {
    return {
      kind: 'filter-empty',
      message: input.showAllRuns
        ? 'No runs match the active filters.'
        : 'No active runs match the active filters.',
    };
  }
  if (input.connected && !input.showAllRuns && input.filteredRunsCount > 0) {
    return { kind: 'no-active-with-recent' };
  }
  if (input.connected && input.lastSyncError && !input.runsSyncMessage) {
    return { kind: 'sync-error', message: input.lastSyncError };
  }
  return {
    kind: 'default-empty',
    message: input.connected ? (input.showAllRuns ? 'No runs found' : 'No active runs') : '',
  };
}
