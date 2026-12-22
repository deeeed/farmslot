import type { BacklogItem } from '@farmslot/protocol';

import type { AppState } from '../../../state.js';
import { isClosingLayer } from '../../../utils/closing-layer.js';
import { focusWorkInventoryRow } from '../../shared/work-inventory-table.js';
import { syncedBacklogDraftProject } from '../backlog-panel-model.js';

import { setCreatePanelOpen, setDraftProject } from './create-controller.js';
import { ensureDispatchConfigData, setDispatchConfigOpen } from './dispatch-config-controller.js';
import { getAvailableProjects, getSelectedItem } from './query-selectors.js';
import { loadRefinementSessionStatus, setRunnerPickerOpen } from './refinement-controller.js';
import { loadSpec, setSpecViewerOpen } from './spec-controller.js';
import type { BacklogDetailMode, BacklogPanelHost } from './types.js';
import { applyUrlStateFromHash, writeUrlState } from './url-state.js';

export function syncBacklogState(host: BacklogPanelHost, s: AppState): void {
  host._items = host.items ?? host._backlogQuery.state.data?.items ?? [];
  host._slots = host.slots ?? s.fleet?.slots ?? [];
  host._runs = host.demoRuns ?? s.runs;
  host._workGraphs = host._graphsQuery.state.data?.graphs ?? [];
  host._globalFilters = s.globalFilters;
  const nextDraftProject = syncedBacklogDraftProject({
    currentProject: host._draftProject,
    availableProjects: getAvailableProjects(host),
    globalProjects: s.globalFilters.projects,
  });
  if (nextDraftProject && nextDraftProject !== host._draftProject) {
    setDraftProject(host, nextDraftProject);
  }
  if (
    (host.items !== null || host._backlogQuery.ready) &&
    host._selectedItemId &&
    !host._items.some((item) => item.id === host._selectedItemId)
  ) {
    host._selectedItemId = '';
    host._selectedItemMode = 'view';
    host._dispatchConfigOpen = false;
    host._specViewerOpen = false;
    writeUrlState(host);
  }
  const selected = getSelectedItem(host);
  if ((host._dispatchConfigOpen || host._selectedItemMode === 'edit') && selected) {
    void ensureDispatchConfigData(host, selected).catch((error) => {
      host._dispatchConfigError = error instanceof Error ? error.message : String(error);
    });
  }
  if (selected?.specPath) void loadSpec(host, selected);
  if (host._specViewerOpen && selected) void loadSpec(host, selected);
}

export function applyHashRoute(host: BacklogPanelHost): void {
  const runnerPickerOpen = applyUrlStateFromHash(host);
  const selected = getSelectedItem(host);
  if (runnerPickerOpen && selected) {
    void loadRefinementSessionStatus(host, selected);
  }
}

export function handleBacklogKeydown(host: BacklogPanelHost, event: KeyboardEvent): void {
  if (event.key !== 'Escape') return;
  if (host._specViewerOpen) {
    event.preventDefault();
    setSpecViewerOpen(host, false);
    return;
  }
  if (host._dispatchConfigOpen) {
    event.preventDefault();
    setDispatchConfigOpen(host, false);
    return;
  }
  if (host._runnerPickerOpen) {
    event.preventDefault();
    setRunnerPickerOpen(host, false);
    return;
  }
  if (host._slotSelectorOpen || host._launchSlotSelector || isClosingLayer()) return;
  if (host._selectedItemMode === 'edit') {
    event.preventDefault();
    host._selectedItemMode = 'view';
    writeUrlState(host);
    return;
  }
  if (host._createPanelOpen) {
    event.preventDefault();
    setCreatePanelOpen(host, false);
  }
}

export function selectItem(
  host: BacklogPanelHost,
  item: BacklogItem,
  mode: BacklogDetailMode = 'view',
): void {
  if (host._selectedItemId !== item.id) {
    host._confirmTimer.clear();
    host._dispatchConfigOpen = false;
    host._specViewerOpen = false;
  }
  host._selectedItemId = item.id;
  host._selectedItemMode = mode;
  host._forceInventoryList = false;
  writeUrlState(host);
}

export function deselectItem(host: BacklogPanelHost): void {
  const id = host._selectedItemId;
  host._confirmTimer.clear();
  host._selectedItemId = '';
  host._selectedItemMode = 'view';
  host._dispatchConfigOpen = false;
  host._specViewerOpen = false;
  host._runnerPickerOpen = false;
  writeUrlState(host);
  void host.updateComplete.then(() => focusWorkInventoryRow(host.renderRoot, id));
}

export function setSelectedItemMode(host: BacklogPanelHost, mode: BacklogDetailMode): void {
  host._selectedItemMode = mode;
  writeUrlState(host);
  const item = getSelectedItem(host);
  if (mode === 'edit' && item) {
    void ensureDispatchConfigData(host, item).catch((error) => {
      host._dispatchConfigError = error instanceof Error ? error.message : String(error);
    });
  }
}
