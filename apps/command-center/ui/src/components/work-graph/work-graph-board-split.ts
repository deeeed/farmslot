import { html, nothing, type TemplateResult } from 'lit';

import type { WorkGraphProjection } from '@farmslot/protocol';

import {
  inventoryShowsDetail,
  inventoryShowsList,
  renderWorkInventoryDetailClose,
  renderWorkInventoryLayout,
  renderWorkInventoryRow,
  renderWorkInventoryTable,
  renderWorkInventoryTableHead,
  type WorkInventoryColumnDef,
  type WorkInventorySortState,
} from '../shared/work-inventory-table.js';

import { renderWorkGraphInventoryHeader } from './work-graph-canvas-bar.js';
import {
  renderDismissFailure,
  renderWorkGraphCloneButton,
  type WorkGraphDismissController,
} from './work-graph-dismiss-actions.js';
import { workGraphInventoryColumns } from './work-graph-overview.js';
import {
  sortWorkGraphInventory,
  workGraphInventoryStats,
  type WorkGraphSortKey,
} from './work-graph-panel-model.js';

export interface WorkGraphBoardSplitOptions {
  graphs: readonly WorkGraphProjection[];
  /** Empty while no board is open. */
  openGraphId: string;
  board: TemplateResult | typeof nothing;
  narrow: boolean;
  fullBoard: boolean;
  /** A run beside the board takes the list's room. */
  runPanelOpen: boolean;
  sort: WorkInventorySortState<WorkGraphSortKey>;
  /** Clone owner; omitted in read-only demos. */
  dismiss?: WorkGraphDismissController;
  onSort: (key: WorkGraphSortKey) => void;
  onOpenGraph: (graphId: string) => void;
  onOpenOverview: () => void;
  onClose: () => void;
  onFullBoard: (full: boolean) => void;
}

function renderInventoryRow(
  graph: WorkGraphProjection,
  columns: readonly WorkInventoryColumnDef<WorkGraphSortKey>[],
  options: WorkGraphBoardSplitOptions,
): TemplateResult {
  const { id, project, status, title, updatedAt } = graph.graph;
  const { dismiss } = options;
  const stats = workGraphInventoryStats(graph);
  const cells: Record<WorkGraphSortKey, TemplateResult> = {
    status: html`<span class=${`badge ${status}`}>${status}</span>`,
    project: html`<span data-testid="work-graph-project">${project}</span>`,
    id: html`<span class="item-ref" title=${id}>${id}</span>`,
    title: html`<div class="title" title=${title}>
      ${title}
      ${dismiss
        ? html`${renderWorkGraphCloneButton(dismiss, graph, 'inventory')}
          ${dismiss.failure?.action === 'clone' ? renderDismissFailure(dismiss, graph) : nothing}`
        : nothing}
    </div>`,
    progress: html`<span data-testid="work-graph-progress">${stats.progress}%</span>`,
    active: html`<span data-testid="work-graph-active">${stats.active}</span>`,
    blocked: html`<span data-testid="work-graph-blocked">${stats.blocked}</span>`,
    updated: html`<span class="updated-cell" title=${updatedAt}>${updatedAt.slice(0, 10)}</span>`,
  };
  return renderWorkInventoryRow({
    row: {
      id,
      selected: id === options.openGraphId,
      testId: `work-graph-row-${id}`,
      onActivate: () => options.onOpenGraph(id),
    },
    cells: columns.map((column) => cells[column.key]),
  });
}

function renderInventory(split: boolean, options: WorkGraphBoardSplitOptions): TemplateResult {
  const columns = workGraphInventoryColumns(split);
  const sorted = sortWorkGraphInventory(options.graphs, options.sort.key, options.sort.direction);
  return html`
    <section class="inventory-panel" data-testid="work-graph-inventory">
      ${renderWorkGraphInventoryHeader({
        count: sorted.length,
        onOpenOverview:
          !options.openGraphId && sorted.length > 0 ? options.onOpenOverview : undefined,
      })}
      ${renderWorkInventoryTable({
        columns,
        head: renderWorkInventoryTableHead({
          columns,
          sort: options.sort,
          onSort: options.onSort,
          testIdPrefix: 'work-graph',
        }),
        rows: sorted.map((graph) => renderInventoryRow(graph, columns, options)),
        isEmpty: sorted.length === 0,
        empty: html`<div class="empty">
          No plans yet. Describe one to Co-Pilot or start a blank plan above.
        </div>`,
        testId: 'work-inventory-table',
        minWidth: split ? '0' : '960px',
      })}
    </section>
  `;
}

/** The plan list with the open plan's board beside it, or instead of it. */
export function renderWorkGraphBoardSplit(options: WorkGraphBoardSplitOptions): TemplateResult {
  const { fullBoard, narrow, openGraphId, runPanelOpen } = options;
  const layout = { hasSelection: Boolean(openGraphId), narrowViewport: narrow };
  const showDetail = inventoryShowsDetail(layout);
  const showList = inventoryShowsList(layout) && !(openGraphId && (fullBoard || runPanelOpen));
  return renderWorkInventoryLayout({
    list: renderInventory(showDetail && showList, options),
    detail: showDetail
      ? html`<div class="board-actions">
            ${renderWorkInventoryDetailClose({
              layout,
              testId: 'work-graph-close-board',
              onBack: options.onClose,
              onClose: options.onClose,
            })}
            ${narrow || runPanelOpen
              ? nothing
              : html`<button
                  type="button"
                  class="work-inventory-back"
                  data-testid="work-graph-full-board"
                  aria-pressed=${fullBoard ? 'true' : 'false'}
                  @click=${() => options.onFullBoard(!fullBoard)}
                >
                  ${fullBoard ? 'Show list' : 'Open full'}
                </button>`}
          </div>
          ${options.board}`
      : nothing,
    showList,
    showDetail,
    testId: 'work-graph-layout',
  });
}
