import { css, html, nothing, type TemplateResult, unsafeCSS } from 'lit';

import {
  type BacklogItem,
  buildMultiGraphOverview,
  collectMonitoredPRsForPlan,
  matchMonitorForWorkNode,
  type MultiGraphOverviewCard,
  type PlanMonitoredPRProjection,
  type PRMonitor,
  projectMonitoredPRForPlan,
  type RunListRow,
  type WorkGraphProjection,
} from '@farmslot/protocol';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';
import type { WorkInventoryColumnDef } from '../shared/work-inventory-table.js';

import {
  buildWorkGraphExecutionOverlay,
  type WorkGraphExecutionOverlay,
  type WorkGraphExecutionOverlayInput,
  type WorkGraphNodeExecutionView,
} from './work-graph-execution-overlay.js';
import type { WorkGraphSortKey } from './work-graph-panel-model.js';

export const WORK_GRAPH_INVENTORY_COLUMNS: WorkInventoryColumnDef<WorkGraphSortKey>[] = [
  { key: 'status', label: 'Status', width: '88px', testId: 'work-graph-sort-status' },
  {
    key: 'project',
    label: 'Project',
    width: 'minmax(110px, 160px)',
    testId: 'work-graph-sort-project',
  },
  { key: 'id', label: 'Graph id', width: '140px', testId: 'work-graph-sort-id' },
  { key: 'title', label: 'Title', width: 'minmax(200px, 1fr)', testId: 'work-graph-sort-title' },
  { key: 'progress', label: 'Progress', width: '88px', testId: 'work-graph-sort-progress' },
  { key: 'active', label: 'Active', width: '72px', testId: 'work-graph-sort-active' },
  { key: 'blocked', label: 'Blocked', width: '72px', testId: 'work-graph-sort-blocked' },
  { key: 'updated', label: 'Updated', width: '96px', testId: 'work-graph-sort-updated' },
];

const monitoredPrByOverlayView = new WeakMap<
  WorkGraphNodeExecutionView,
  PlanMonitoredPRProjection
>();

export function getOverlayNodeMonitoredPR(
  view: WorkGraphNodeExecutionView | undefined,
): PlanMonitoredPRProjection | undefined {
  return view ? monitoredPrByOverlayView.get(view) : undefined;
}

export function buildWorkGraphOverlayWithMonitors(
  input: WorkGraphExecutionOverlayInput & { monitors?: readonly PRMonitor[] },
): WorkGraphExecutionOverlay {
  return attachMonitoredPRsToOverlay(
    buildWorkGraphExecutionOverlay(input),
    input.graph,
    input.monitors,
  );
}

export function attachMonitoredPRsToOverlay(
  overlay: WorkGraphExecutionOverlay,
  graph: WorkGraphProjection,
  monitors?: readonly PRMonitor[],
): WorkGraphExecutionOverlay {
  if (!monitors?.length) return overlay;
  const nodeById = new Map(graph.nodes.map((node) => [node.id, node]));
  for (const view of overlay.nodes) {
    const node = nodeById.get(view.nodeId);
    if (!node) continue;
    const monitor = matchMonitorForWorkNode(node, monitors, view.run);
    if (!monitor) continue;
    const monitoredPr = projectMonitoredPRForPlan(monitor);
    monitoredPrByOverlayView.set(view, monitoredPr);
    if (
      monitoredPr.isZeroSlot &&
      monitoredPr.lifecycle === 'active' &&
      (view.executionStatus === 'succeeded' || view.executionStatus === 'reference')
    ) {
      view.summary = monitoredPr.activeTierShortLabel
        ? `0-slot PR monitoring (Tier ${monitoredPr.activeTierShortLabel}, ${monitoredPr.openIncidentCount} open incidents).`
        : `0-slot PR monitoring (${monitoredPr.openIncidentCount} open incidents).`;
    }
  }
  return overlay;
}

export function renderPlanMonitoredPRNodeLinks(
  view: WorkGraphNodeExecutionView | undefined,
): TemplateResult | typeof nothing {
  const monitored = getOverlayNodeMonitoredPR(view);
  if (!monitored) return nothing;
  const incidentLabel =
    monitored.openIncidentCount > 0
      ? `${monitored.openIncidentCount} issue${monitored.openIncidentCount === 1 ? '' : 's'}`
      : 'Clean';
  return html`
    <div class="detail-monitored-pr" data-testid="plan-node-monitored-pr">
      <div class="badges">
        <span class="badge ready" data-testid="plan-node-zero-slot-badge">
          ${monitored.isZeroSlot ? '0-slot monitoring' : 'Monitored PR'}
        </span>
        <span class="badge">${incidentLabel}</span>
        ${monitored.activeTierShortLabel
          ? html`<span class="badge waiting-for-slot" data-testid="plan-node-tier-badge"
              >Tier ${monitored.activeTierShortLabel}</span
            >`
          : nothing}
        <span class="badge">${monitored.workspaceFootprintLabel}</span>
      </div>
      <div class="dispatch-actions">
        <a
          class="secondary-link"
          data-testid="plan-monitored-pr-open-prs"
          href=${monitored.prsRouteHash}
        >
          Open in #prs (${monitored.repo}#${monitored.prNumber})
        </a>
        ${monitored.repairRunRouteHash
          ? html`<a
              class="secondary-link"
              data-testid="plan-monitored-pr-open-run"
              href=${monitored.repairRunRouteHash}
              >Open repair run</a
            >`
          : nothing}
      </div>
    </div>
  `;
}

function renderPlanMonitoredPRSection(options: {
  monitors: readonly PRMonitor[];
  graphs: readonly WorkGraphProjection[];
  selectedProjects?: readonly string[];
}): TemplateResult | typeof nothing {
  const items = collectMonitoredPRsForPlan(options);
  if (!items.length) return nothing;
  const label = (item: PlanMonitoredPRProjection, zero: string, fallback: string) =>
    item.isZeroSlot ? zero : item.lifecycle === 'paused' ? 'Paused' : fallback;
  return html`
    <section class="multi-graph-group" data-testid="plan-monitored-prs-section">
      <div class="multi-graph-group-head">
        <span>0-Slot Monitored PRs</span>
        <span class="multi-graph-group-count">${items.length}</span>
      </div>
      <div class="multi-graph-grid">
        ${items.map(
          (item) => html`
            <article
              class="multi-graph-card"
              data-testid=${`plan-monitored-pr-card-${item.monitorId}`}
            >
              <div class="multi-graph-card-head">
                <div>
                  <a
                    class="multi-graph-card-title"
                    data-testid=${`plan-monitored-pr-link-${item.monitorId}`}
                    href=${item.prsRouteHash}
                  >
                    ${item.repo}#${item.prNumber}: ${item.title}
                  </a>
                  <div class="multi-graph-card-meta">
                    <span>${item.project ?? 'Monitored'}</span>
                    <span>/</span>
                    <span>${label(item, '0 slots', 'Active run')}</span>
                    <span>/</span>
                    <span>${item.workspaceFootprintLabel}</span>
                  </div>
                </div>
                <span class=${`badge ${item.openIncidentCount > 0 ? 'waiting-for-slot' : 'ready'}`}>
                  ${item.openIncidentCount > 0
                    ? `${item.openIncidentCount} issue${item.openIncidentCount === 1 ? '' : 's'}`
                    : label(item, '0-slot clean', 'Monitored')}
                </span>
              </div>
              <div class="multi-graph-pills">
                <span class="multi-graph-pill">
                  <span
                    class=${`multi-graph-pill-dot ${item.openIncidentCount > 0 ? 'warn' : 'ok'}`}
                  ></span>
                  <span class="multi-graph-pill-title">
                    ${item.activeTierShortLabel
                      ? `Repair Tier ${item.activeTierShortLabel}${item.activeRepairState ? ` (${item.activeRepairState})` : ''}`
                      : 'Monitoring idle'}
                  </span>
                </span>
              </div>
              <div class="multi-graph-card-actions">
                <a
                  class="canvas-inventory-toggle accent"
                  data-testid=${`plan-monitored-pr-prs-btn-${item.monitorId}`}
                  href=${item.prsRouteHash}
                  >Open in #prs</a
                >
                ${item.repairRunRouteHash
                  ? html`<a
                      class="canvas-inventory-toggle"
                      data-testid=${`plan-monitored-pr-run-btn-${item.monitorId}`}
                      href=${item.repairRunRouteHash}
                      >Repair run</a
                    >`
                  : nothing}
              </div>
            </article>
          `,
        )}
      </div>
    </section>
  `;
}

export const workGraphOverviewStyles = css`
  .multi-graph-canvas {
    padding: ${unsafeCSS(spacing.lg)} ${unsafeCSS(spacing.xl)};
    overflow: auto;
    display: grid;
    gap: ${unsafeCSS(spacing.lg)};
    align-content: start;
  }

  .multi-graph-group {
    display: grid;
    gap: ${unsafeCSS(spacing.sm)};
  }

  .multi-graph-group-head {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 11px;
    font-weight: 800;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: ${unsafeCSS(colors.textSecondary)};
  }

  .multi-graph-group-count {
    padding: 1px 7px;
    border-radius: 999px;
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 10px;
  }

  .multi-graph-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
    gap: ${unsafeCSS(spacing.md)};
  }

  .multi-graph-card {
    display: grid;
    gap: ${unsafeCSS(spacing.sm)};
    padding: ${unsafeCSS(spacing.md)};
    border-radius: ${unsafeCSS(radii.md)};
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    background: linear-gradient(155deg, ${unsafeCSS(colors.bgCard)} 0%, #0d1526 100%);
    align-content: start;
  }

  .multi-graph-card.active {
    border-color: ${unsafeCSS(colors.accent)}55;
  }

  .multi-graph-card-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 8px;
  }

  .multi-graph-card-title {
    border: none;
    background: transparent;
    padding: 0;
    text-align: left;
    color: ${unsafeCSS(colors.textPrimary)};
    font: inherit;
    font-size: ${unsafeCSS(fonts.sizeMd)};
    font-weight: 800;
    cursor: pointer;
  }

  .multi-graph-card-title:hover {
    color: ${unsafeCSS(colors.accent)};
  }

  .multi-graph-card-meta {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 11px;
  }

  .multi-graph-progress-track {
    height: 4px;
    border-radius: 999px;
    background: ${unsafeCSS(colors.bgInput)};
    overflow: hidden;
  }

  .multi-graph-progress-fill {
    height: 100%;
    background: ${unsafeCSS(colors.statusOk)};
    border-radius: 999px;
  }

  .multi-graph-pills {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }

  .multi-graph-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    max-width: 100%;
    padding: 3px 8px;
    border-radius: 999px;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    background: ${unsafeCSS(colors.bgSurface)};
    color: ${unsafeCSS(colors.textPrimary)};
    font: inherit;
    font-size: 11px;
    cursor: pointer;
  }

  .multi-graph-pill:hover {
    border-color: ${unsafeCSS(colors.accent)};
  }

  .multi-graph-pill-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    flex: 0 0 auto;
  }

  .multi-graph-pill-dot.ok {
    background: ${unsafeCSS(colors.statusOk)};
  }

  .multi-graph-pill-dot.warn {
    background: ${unsafeCSS(colors.statusWarn)};
  }

  .multi-graph-pill-dot.fail {
    background: ${unsafeCSS(colors.statusFail)};
  }

  .multi-graph-pill-dot.muted {
    background: ${unsafeCSS(colors.textMuted)};
  }

  .multi-graph-pill-title {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 145px;
  }

  .multi-graph-pill-status {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 10px;
  }

  .multi-graph-card-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    padding-top: 4px;
    border-top: 1px solid ${unsafeCSS(colors.bgCardHover)}66;
  }
`;

function renderOverviewCard(
  card: MultiGraphOverviewCard,
  onFocusGraph: (graphId: string, mode: 'dag' | 'swimlanes') => void,
  onFocusNode: (graphId: string, nodeId: string) => void,
): TemplateResult {
  const { graph } = card.graph;
  return html`
    <article
      class=${`multi-graph-card ${card.group === 'active' ? 'active' : ''}`}
      data-testid=${`multi-graph-card-${graph.id}`}
    >
      <div class="multi-graph-card-head">
        <div>
          <button
            type="button"
            class="multi-graph-card-title"
            @click=${() => onFocusGraph(graph.id, 'dag')}
          >
            ${graph.title}
          </button>
          <div class="multi-graph-card-meta">
            <span>${graph.project}</span>
            <span>·</span>
            <span>${card.doneNodes}/${card.totalNodes} done (${card.progressPercent}%)</span>
            <span>·</span>
            <span>${card.edgeCount} edges</span>
          </div>
        </div>
        <span class=${`badge ${graph.status}`}>${graph.status}</span>
      </div>
      <div class="multi-graph-progress-track">
        <div class="multi-graph-progress-fill" style=${`width:${card.progressPercent}%`}></div>
      </div>
      <div class="multi-graph-pills">
        ${card.nodePills.map(
          (pill) => html`
            <button
              type="button"
              class="multi-graph-pill"
              data-testid=${`multi-graph-node-pill-${pill.id}`}
              @click=${() => onFocusNode(graph.id, pill.id)}
            >
              <span class=${`multi-graph-pill-dot ${pill.tone}`}></span>
              <span class="multi-graph-pill-title">${pill.title}</span>
              <span class="multi-graph-pill-status">${pill.status}</span>
            </button>
          `,
        )}
        ${card.hiddenNodeCount > 0
          ? html`<span class="multi-graph-pill-status">+${card.hiddenNodeCount} more</span>`
          : nothing}
      </div>
      <div class="multi-graph-card-actions">
        <button
          type="button"
          class="canvas-inventory-toggle accent"
          data-testid=${`multi-graph-focus-${graph.id}`}
          @click=${() => onFocusGraph(graph.id, 'dag')}
        >
          Focus DAG
        </button>
        <button
          type="button"
          class="canvas-inventory-toggle"
          data-testid=${`multi-graph-swimlanes-${graph.id}`}
          @click=${() => onFocusGraph(graph.id, 'swimlanes')}
        >
          Swimlanes
        </button>
      </div>
    </article>
  `;
}

export function renderWorkGraphOverviewCanvas(options: {
  graphs: readonly WorkGraphProjection[];
  backlogItems: readonly BacklogItem[];
  monitors?: readonly PRMonitor[];
  runs?: readonly RunListRow[];
  selectedProjects?: readonly string[];
  onFocusGraph: (graphId: string, mode: 'dag' | 'swimlanes') => void;
  onFocusNode: (graphId: string, nodeId: string) => void;
}): TemplateResult {
  const overview = buildMultiGraphOverview({
    graphs: options.graphs,
    backlogItems: options.backlogItems,
    monitors: options.monitors,
    runs: options.runs,
  });
  return html`
    <div class="multi-graph-canvas" data-testid="work-graph-multi-overview">
      ${options.monitors?.length
        ? renderPlanMonitoredPRSection({
            monitors: options.monitors,
            graphs: options.graphs,
            selectedProjects: options.selectedProjects,
          })
        : nothing}
      ${overview.groups.map(
        (group) => html`
          <section class="multi-graph-group" data-testid=${`multi-graph-group-${group.kind}`}>
            <div class="multi-graph-group-head">
              <span>${group.label}</span>
              <span class="multi-graph-group-count">${group.cards.length}</span>
            </div>
            <div class="multi-graph-grid">
              ${group.cards.map((card) =>
                renderOverviewCard(card, options.onFocusGraph, options.onFocusNode),
              )}
            </div>
          </section>
        `,
      )}
    </div>
  `;
}
