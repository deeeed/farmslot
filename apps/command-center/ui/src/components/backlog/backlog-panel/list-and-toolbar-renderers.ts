import { html } from 'lit';

import type { BacklogItem, RunListRow } from '@farmslot/protocol';
import { BACKLOG_STATUSES, isTerminalRunStatus } from '@farmslot/protocol';

import { renderFlowBadge } from '../../shared/flow-badge.js';
import { renderPlanningBadge, statusTone } from '../../shared/planning-badges.js';
import { renderChoiceButtons } from '../../shared/planning-choice-buttons.js';
import { renderToggleChips } from '../../shared/planning-controls.js';
import {
  renderWorkInventoryRow,
  renderWorkInventoryTableHead,
} from '../../shared/work-inventory-table.js';
import { displayedBacklogFlow, displayedBacklogStatus } from '../backlog-panel-model.js';

import { setCreatePanelOpen } from './create-controller.js';
import { autoDispatch } from './item-actions-controller.js';
import { getAvailableProjects, getStatusLabels } from './query-selectors.js';
import { deselectItem, selectItem } from './sync-controller.js';
import {
  AUTO_DISPATCH_TOOLTIP,
  BACKLOG_INVENTORY_COLUMNS,
  type BacklogPanelHost,
} from './types.js';
import { setProjectFilter, setSort, toggleStatusFilter } from './url-state.js';

export function renderCompactRow(
  host: BacklogPanelHost,
  item: BacklogItem,
  linkedRun?: RunListRow,
) {
  const selected = host._selectedItemId === item.id && !host._forceInventoryList;
  const displayedStatus = displayedBacklogStatus(item, linkedRun);
  const tone = statusTone(displayedStatus);
  const activeRun = linkedRun && !isTerminalRunStatus(linkedRun.status) ? linkedRun : undefined;
  const displayedFlow = displayedBacklogFlow(item, activeRun);
  const flowTitle =
    activeRun && displayedFlow !== item.flowType
      ? `Active run flow: ${displayedFlow}; backlog flow: ${item.flowType}`
      : undefined;
  return renderWorkInventoryRow({
    row: {
      id: item.id,
      selected,
      className: item.lastDispatchError ? 'has-error' : '',
      testId: `backlog-row-${item.sourceRef || item.id}`,
      onActivate: () => selectItem(host, item),
      onDeselect: () => deselectItem(host),
    },
    cells: [
      renderPlanningBadge(displayedStatus, tone),
      html`<span data-testid="backlog-flow"
        >${renderFlowBadge(displayedFlow, flowTitle ? { title: flowTitle } : {})}</span
      >`,
      html`<span data-testid="backlog-project">${renderPlanningBadge(item.project)}</span>`,
      html`<span class="item-ref" title=${item.sourceRef}>${item.sourceRef}</span>`,
      html`<div class="title" title=${item.title}>${item.title}</div>`,
      activeRun
        ? html`<a
            class="activity-link"
            data-testid="backlog-active-run"
            href=${`#run/${encodeURIComponent(activeRun.id)}`}
            title=${`${activeRun.status} on ${activeRun.slotId ?? 'unassigned slot'}`}
            @click=${(event: Event) => event.stopPropagation()}
          >
            ${renderPlanningBadge(activeRun.status, 'active')}
            <span class="activity-slot">${activeRun.slotId ?? activeRun.id.slice(0, 8)}</span>
          </a>`
        : html`<span class="no-activity">—</span>`,
      html`<span class="updated-cell" title=${item.updatedAt}
        >${item.updatedAt.slice(0, 10)}</span
      >`,
    ],
  });
}

export function renderTableHead(host: BacklogPanelHost) {
  return renderWorkInventoryTableHead({
    columns: BACKLOG_INVENTORY_COLUMNS,
    sort: { key: host._sortKey, direction: host._sortDirection },
    onSort: (key) => setSort(host, key),
    testIdPrefix: 'backlog',
  });
}

export function renderFilterToolbar(host: BacklogPanelHost, filteredCount: number) {
  const globalProjectScope =
    host._globalFilters.projects.length === 0
      ? 'All projects'
      : host._globalFilters.projects.join(', ');
  const globalMachineScope =
    host._globalFilters.machines.length === 0
      ? 'All nodes'
      : host._globalFilters.machines.join(', ');
  return html`<div class="filter-toolbar" data-testid="backlog-filter-toolbar">
    <div class="filter-toolbar-top">
      <div class="filter-toolbar-actions">
        <button type="button" @click=${() => setCreatePanelOpen(host, !host._createPanelOpen)}>
          ${host._createPanelOpen ? 'Hide form' : 'New item'}
        </button>
        <button
          class="secondary"
          type="button"
          title=${AUTO_DISPATCH_TOOLTIP}
          ?disabled=${!host._backlogQuery.ready || host._busy === 'auto'}
          @click=${() => void autoDispatch(host)}
        >
          Auto-dispatch
        </button>
      </div>
      <div class="filter-count" title=${`${globalProjectScope} · ${globalMachineScope}`}>
        ${filteredCount} / ${host._items.length} items
      </div>
    </div>
    <div class="filter-groups">
      <div class="filter-group">
        <span class="field-label">Project</span>
        ${renderChoiceButtons({
          options: ['all', ...getAvailableProjects(host)],
          value: host._project,
          onSelect: (project) => setProjectFilter(host, project),
          labels: { all: 'All' },
          testId: 'backlog-project-filter',
        })}
      </div>
      <div class="filter-group">
        <span class="field-label">Status</span>
        ${renderToggleChips({
          options: BACKLOG_STATUSES,
          selected: [...host._statuses],
          onToggle: (status) => toggleStatusFilter(host, status),
          labels: getStatusLabels(host),
          testId: 'backlog-status-filter',
        })}
      </div>
    </div>
  </div>`;
}
