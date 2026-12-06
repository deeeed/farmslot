import type { RoadmapDeliverySummary, RoadmapItem, RoadmapListResult } from '@farmslot/protocol';
import {
  isConcreteRoadmapProject,
  ROADMAP_GLOBAL_PROJECT,
  ROADMAP_UNASSIGNED_PROJECT,
  roadmapDeliveryView,
} from '@farmslot/protocol';

import { concretePlanningProjects } from '../../shared/planning-projects.js';
import { filterRoadmapItemsByGlobalProjects, sortRoadmapItems } from '../roadmap-panel-model.js';

import type { PendingSelection, RoadmapEditorMode, RoadmapPanelHost } from './types.js';

export interface RoadmapListAdoptionState {
  items: RoadmapItem[] | null;
  _allItems: RoadmapItem[];
  _deliverySummaries: RoadmapDeliverySummary[];
  _selectedId: string;
  _selectionDismissed?: boolean;
  _selectionGeneration: number;
  _pendingSelection?: PendingSelection;
  _listQuery: { readonly ready: boolean };
  _editHash: string;
  _editorMode: RoadmapEditorMode;
  _promotionOpen?: boolean;
  _runnerPickerOpen?: boolean;
  _deliveredExpanded: boolean;
}

export interface RoadmapListAdoptionEffects {
  getVisibleItems: () => RoadmapItem[];
  syncEditor: (item: RoadmapItem | null) => void;
  syncDeliveryDetail: (itemId: string) => void;
  writeUrlState: () => void;
  loadDeliveredDetails: () => void;
}

export function getRoadmapProjects(host: RoadmapPanelHost): string[] {
  return [
    ...new Set([
      ROADMAP_UNASSIGNED_PROJECT,
      ROADMAP_GLOBAL_PROJECT,
      ...host._slots.map((slot) => slot.project).filter(Boolean),
      ...host._allItems.map((item) => item.project).filter(Boolean),
      ...host._allItems.flatMap((item) => item.targetProjects ?? []),
    ]),
  ].sort();
}

export function getTargetProjectOptions(host: RoadmapPanelHost): string[] {
  return getRoadmapProjects(host).filter(isConcreteRoadmapProject);
}

export function newTitleForSubmit(host: RoadmapPanelHost): string {
  const title = host._newTitle.trim();
  if (title) return title;
  const firstBodyLine = host._newBody
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  return firstBodyLine?.slice(0, 120) ?? '';
}

export function toggleProjectSelection(selected: string[], project: string): string[] {
  return selected.includes(project)
    ? selected.filter((candidate) => candidate !== project)
    : [...selected, project].sort();
}

export function getRoadmapDeliveryView(host: RoadmapPanelHost) {
  const visible =
    host._filterProject === 'all'
      ? filterRoadmapItemsByGlobalProjects(
          host._allItems,
          concretePlanningProjects(host._globalFilters.projects),
        )
      : host._allItems;
  return roadmapDeliveryView(
    sortRoadmapItems(visible, host._sortKey, host._sortDirection),
    [...host._deliverySummaries, ...(host.delivery ?? [])],
    host._filterDelivery,
  );
}

export function getRoadmapItems(host: RoadmapPanelHost): RoadmapItem[] {
  return getRoadmapDeliveryView(host).items;
}

export function resolveSelectedRoadmapItem(
  host: Pick<
    RoadmapListAdoptionState,
    'items' | '_selectedId' | '_selectionDismissed' | '_listQuery'
  >,
  items: RoadmapItem[],
  selectedId = host._selectedId,
): RoadmapItem | null {
  const selected = items.find((item) => item.id === selectedId);
  if (selectedId && !selected && host.items === null && !host._listQuery.ready) return null;
  return selected ?? (host._selectionDismissed ? null : (items[0] ?? null));
}

export function getSelectedRoadmapItem(host: RoadmapPanelHost): RoadmapItem | null {
  return resolveSelectedRoadmapItem(host, getRoadmapItems(host));
}

function shouldResyncSelectedItem(
  host: RoadmapListAdoptionState,
  selected: RoadmapItem,
  authoritative: boolean,
): boolean {
  if (host._selectedId && host._editHash && !authoritative) return false;
  if (selected.id !== host._selectedId || !host._editHash) return true;
  return (
    authoritative &&
    host._editorMode !== 'edit' &&
    !host._promotionOpen &&
    !host._runnerPickerOpen &&
    selected.fileHash !== host._editHash
  );
}

export function adoptRoadmapListResult(
  host: RoadmapListAdoptionState,
  result: RoadmapListResult,
  effects: RoadmapListAdoptionEffects,
): void {
  host._allItems = result.items;
  host._deliverySummaries = result.delivery ?? [];
  const pending = host._pendingSelection;
  const pendingItem =
    pending && pending.generation === host._selectionGeneration
      ? result.items.find((item) => item.id === pending.itemId)
      : undefined;
  if (pending && pending.generation !== host._selectionGeneration) {
    host._pendingSelection = undefined;
  }
  if (pendingItem && (!pending?.fileHash || pendingItem.fileHash === pending.fileHash)) {
    host._pendingSelection = undefined;
    effects.syncEditor(pendingItem);
  } else {
    const selected = resolveSelectedRoadmapItem(host, effects.getVisibleItems());
    const authoritative = host.items !== null || host._listQuery.ready;
    if (!selected) {
      if (authoritative) effects.syncEditor(null);
    } else if (shouldResyncSelectedItem(host, selected, authoritative)) {
      effects.syncEditor(selected);
    } else {
      effects.syncDeliveryDetail(selected.id);
    }
  }
  effects.writeUrlState();
  if (host._deliveredExpanded) effects.loadDeliveredDetails();
}
