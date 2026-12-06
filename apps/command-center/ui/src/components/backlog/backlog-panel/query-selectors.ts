import type { BacklogItem, BacklogStatus, RunListRow, SlotStatus } from '@farmslot/protocol';
import { BACKLOG_STATUSES, parseGitHubPullUrl, parseGitHubRef } from '@farmslot/protocol';
import { reviewLineagesForPR } from '@farmslot/review-dispatch';

import { getState } from '../../../state.js';
import { linkedRunsForBacklogItems } from '../../shared/linked-run-model.js';
import { filterSlotsByGlobalFilters } from '../../terminal/split-view-model.js';
import {
  backlogItemMatchesStatusFilter,
  backlogStatusCounts,
  displayedBacklogStatus,
  sortBacklogItems,
} from '../backlog-panel-model.js';

import type { BacklogPanelHost } from './types.js';

export function getAvailableProjects(host: BacklogPanelHost): string[] {
  return [
    ...new Set([
      ...host._items.map((item) => item.project),
      ...host._slots.map((slot) => slot.project).filter(Boolean),
    ]),
  ].sort();
}

export function getLinkedActivityRuns(
  host: BacklogPanelHost,
): ReadonlyMap<string, RunListRow | undefined> {
  if (host._activityCacheItems === host._items && host._activityCacheRuns === host._runs) {
    return host._activityCache;
  }
  host._activityCacheItems = host._items;
  host._activityCacheRuns = host._runs;
  host._activityCache = linkedRunsForBacklogItems(host._runs, host._items, {
    allowSourceRefInference: true,
  });
  return host._activityCache;
}

export function getProjectFilteredItems(host: BacklogPanelHost): BacklogItem[] {
  const globalProjects = new Set(host._globalFilters.projects);
  return host._items.filter((item) => {
    if (host._project === 'all' && globalProjects.size > 0 && !globalProjects.has(item.project)) {
      return false;
    }
    return host._project === 'all' || item.project === host._project;
  });
}

export function getFilteredCandidates(host: BacklogPanelHost): BacklogItem[] {
  const linkedRuns = getLinkedActivityRuns(host);
  return getProjectFilteredItems(host).filter((item) =>
    backlogItemMatchesStatusFilter(
      displayedBacklogStatus(item, linkedRuns.get(item.id)),
      host._statuses,
    ),
  );
}

export function getSortedFilteredItems(
  host: BacklogPanelHost,
  items: BacklogItem[],
  linkedRuns: ReadonlyMap<string, RunListRow | undefined>,
): BacklogItem[] {
  return sortBacklogItems(items, host._runs, host._sortKey, host._sortDirection, linkedRuns);
}

export function getStatusLabels(host: BacklogPanelHost): Partial<Record<BacklogStatus, string>> {
  const counts = backlogStatusCounts(getProjectFilteredItems(host), getLinkedActivityRuns(host));
  return Object.fromEntries(
    BACKLOG_STATUSES.map((status) => [status, `${status} (${counts[status]})`]),
  );
}

export function getSelectedItem(host: BacklogPanelHost): BacklogItem | null {
  return host._items.find((item) => item.id === host._selectedItemId) ?? null;
}

export function slotOptionsForProject(host: BacklogPanelHost, project: string): SlotStatus[] {
  return host._slots
    .filter((slot) => slot.project === project)
    .sort((a, b) => a.slot.localeCompare(b.slot));
}

export function dispatchSlotOptionsForItem(
  host: BacklogPanelHost,
  item: BacklogItem,
): SlotStatus[] {
  return filterSlotsByGlobalFilters(host._slots, host._globalFilters)
    .filter((slot) => slot.project === item.project)
    .sort((a, b) => a.machine.localeCompare(b.machine) || a.slot.localeCompare(b.slot));
}

export function reviewLineagesForSourceRef(sourceRef: string) {
  const pr = parseGitHubRef(sourceRef) ?? parseGitHubPullUrl(sourceRef);
  return pr
    ? reviewLineagesForPR(getState().runs, {
        host: 'github.com',
        repo: pr.repo,
        number: pr.number,
      })
    : [];
}
