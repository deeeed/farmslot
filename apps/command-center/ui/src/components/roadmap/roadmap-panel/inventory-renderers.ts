import { html, nothing } from 'lit';

import type { RoadmapItem } from '@farmslot/protocol';
import { sourceObservationAge } from '@farmslot/protocol';

import { renderPlanningBadge, statusTone } from '../../shared/planning-badges.js';
import {
  renderWorkInventoryRow,
  renderWorkInventoryTable,
  renderWorkInventoryTableHead,
} from '../../shared/work-inventory-table.js';
import { deliveryBadgeLabel, deliveryBadgeTone } from '../roadmap-panel-model.js';

import { getDeliverySummaryFor, setDeliveredExpanded } from './delivery-controller.js';
import { deselectRoadmapItem, selectRoadmapItem } from './selection-controller.js';
import type { getRoadmapDeliveryView } from './selection-model.js';
import { ROADMAP_INVENTORY_COLUMNS, type RoadmapPanelHost } from './types.js';
import { setRoadmapSort } from './url-state.js';

/** `testId` separates the per-row list badge from the selected item's detail badge. */
export function renderDeliveryBadge(host: RoadmapPanelHost, itemId: string, testId: string) {
  const summary = getDeliverySummaryFor(host, itemId);
  if (!summary) return nothing;
  const tone = deliveryBadgeTone(summary.status);
  return html`<span
    class="badge ${tone === 'default' ? '' : tone}"
    data-testid=${testId}
    data-delivery-status=${summary.status}
    title="Delivery evidence is derived by the gateway from backlog links, runs, and PRs. It is separate from the planning stage."
    >${deliveryBadgeLabel(summary)}</span
  >`;
}

export function renderPanelHeader(host: RoadmapPanelHost) {
  return html`<div class="header">
    <div>
      <h1>Roadmap</h1>
      <p class="muted">
        Capture rough ideas, refine them in markdown with Farmslot Chat or tmux, then promote
        dispatchable backlog specs.
      </p>
    </div>
    ${host._listQuery.state.error
      ? html`<button data-testid="roadmap-read-retry" @click=${() => host._listQuery.retry()}>
          Retry
        </button>`
      : nothing}
  </div>`;
}

export function renderPanelNotices(host: RoadmapPanelHost) {
  const erroredDelivered = [...host._deliveredQueries.values()].filter(
    (controller) => controller.state.error,
  );
  return html`${!host.items && host._listQuery.state.status === 'stale'
    ? html`<p data-testid="roadmap-stale">
        Saved roadmap, ${sourceObservationAge(host._listQuery.state.observedAt)}. Actions wait for a
        current read.
      </p>`
    : nothing}
  ${!host.items && host._listQuery.state.error
    ? html`<div class="error" data-testid="roadmap-read-error">
        ${host._listQuery.state.error.message}
      </div>`
    : nothing}
  ${host._detailQuery.state.error
    ? html`<div class="error" data-testid="roadmap-detail-error">
        Delivery lineage unavailable: ${host._detailQuery.state.error.message}<button
          @click=${() => host._detailQuery.retry()}
        >
          Retry
        </button>
      </div>`
    : nothing}
  ${erroredDelivered.length > 0
    ? html`<div class="error" data-testid="roadmap-delivered-error">
        Delivered PR links unavailable: ${erroredDelivered[0]?.state.error?.message}<button
          @click=${() =>
            Promise.all(
              [...host._deliveredQueries.values()]
                .filter((controller) => controller.state.error)
                .map((controller) => controller.retry()),
            )}
        >
          Retry
        </button>
      </div>`
    : nothing}
  ${host._error ? html`<div class="error">${host._error}</div>` : nothing}
  ${host._message ? html`<div class="message">${host._message}</div>` : nothing}`;
}

function renderInventoryTableHead(host: RoadmapPanelHost) {
  return renderWorkInventoryTableHead({
    columns: ROADMAP_INVENTORY_COLUMNS,
    sort: { key: host._sortKey, direction: host._sortDirection },
    onSort: (key) => setRoadmapSort(host, key),
    testIdPrefix: 'roadmap',
  });
}

function renderInventoryRow(host: RoadmapPanelHost, item: RoadmapItem) {
  return renderWorkInventoryRow({
    row: {
      id: item.id,
      selected: host._selectedId === item.id && !host._forceInventoryList,
      className: 'row',
      testId: `roadmap-row-${item.id}`,
      onActivate: () => selectRoadmapItem(host, item),
      onDeselect: () => deselectRoadmapItem(host),
    },
    cells: [
      renderPlanningBadge(item.stage, statusTone(item.stage)),
      html`<span data-testid="roadmap-project">${renderPlanningBadge(item.project)}</span>`,
      html`<span class="item-ref" title=${item.id}>${item.id}</span>`,
      html`<div class="title" title=${item.title}>${item.title}</div>`,
      html`<div class="backlog-cell">
        ${item.promotion?.length
          ? renderPlanningBadge(`${item.promotion.length} promoted`, 'positive')
          : nothing}
        ${renderDeliveryBadge(host, item.id, 'roadmap-delivery-row-badge')}
        ${host._deliveredDetails
          .find((entry) => entry.roadmapItemId === item.id)
          ?.prs.map((pr) =>
            pr.url
              ? html`<a
                  data-testid="roadmap-delivered-pr-link"
                  href=${pr.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  @click=${(event: Event) => event.stopPropagation()}
                  @keydown=${(event: Event) => event.stopPropagation()}
                  >${pr.ref}</a
                >`
              : renderPlanningBadge(pr.ref),
          )}
      </div>`,
      html`<span class="updated-cell" title=${item.updatedAt}
        >${item.updatedAt.slice(0, 10)}</span
      >`,
    ],
  });
}

export function renderInventoryList(
  host: RoadmapPanelHost,
  groups: ReturnType<typeof getRoadmapDeliveryView>,
) {
  return html`<div class="card">
    ${host._filterDelivery !== 'delivered'
      ? html`<h2>Undelivered (${groups.undelivered.length})</h2>
          <div class="rows" data-testid="roadmap-undelivered-group">
            ${renderWorkInventoryTable({
              columns: ROADMAP_INVENTORY_COLUMNS,
              head: renderInventoryTableHead(host),
              rows: groups.undelivered.map((item) => renderInventoryRow(host, item)),
              isEmpty: groups.undelivered.length === 0,
              empty: html`<div class="empty">No undelivered roadmap items match this view.</div>`,
              testId: 'work-inventory-table',
              minWidth: '820px',
            })}
          </div>`
      : nothing}
    ${host._filterDelivery !== 'undelivered'
      ? html`<details
          data-testid="roadmap-delivered-group"
          .open=${host._deliveredExpanded}
          @toggle=${(event: Event) =>
            setDeliveredExpanded(host, (event.target as HTMLDetailsElement).open)}
        >
          <summary>Delivered (${groups.delivered.length})</summary>
          ${host._deliveredExpanded
            ? html` ${host._deliveredLoading
                ? html`<p class="muted">Loading PR links…</p>`
                : nothing}
              ${renderWorkInventoryTable({
                columns: ROADMAP_INVENTORY_COLUMNS,
                head: renderInventoryTableHead(host),
                rows: groups.delivered.map((item) => renderInventoryRow(host, item)),
                isEmpty: groups.delivered.length === 0,
                empty: html`<div class="empty">No delivered roadmap items match this view.</div>`,
                testId: 'roadmap-delivered-table',
                minWidth: '820px',
              })}`
            : nothing}
        </details>`
      : nothing}
  </div>`;
}
