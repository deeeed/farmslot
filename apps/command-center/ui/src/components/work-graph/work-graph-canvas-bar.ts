import {
  css,
  html,
  nothing,
  svg,
  type SVGTemplateResult,
  type TemplateResult,
  unsafeCSS,
} from 'lit';

import { EDITABLE_WORK_GRAPH_STATUSES, type WorkGraphProjection } from '@farmslot/protocol';

import { colors, fonts, spacing } from '../../styles/theme-tokens.js';

import type { WorkGraphLayoutEdge } from './work-graph-layout.js';
import { orderWorkGraphsForAutoOpen } from './work-graph-panel-model.js';
import type { WorkGraphCanvasViewMode } from './work-graph-url-state.js';

export const workGraphCanvasBarStyles = css`
  .canvas-switcher-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: ${unsafeCSS(spacing.sm)};
    padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.xl)};
    border-bottom: 1px solid ${unsafeCSS(colors.bgCard)};
    background: #0b1220;
  }

  .canvas-switcher-left {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: ${unsafeCSS(spacing.sm)};
    min-width: 0;
    flex: 1 1 260px;
  }

  .canvas-switcher-right {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: ${unsafeCSS(spacing.sm)};
  }

  .canvas-switcher-label {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 10px;
    font-weight: 800;
    text-transform: uppercase;
    letter-spacing: 0.08em;
  }

  .canvas-switcher-select {
    min-width: min(220px, 100%);
    max-width: min(380px, 100%);
    flex: 0 1 320px;
    background: ${unsafeCSS(colors.bgInput)};
    color: ${unsafeCSS(colors.textPrimary)};
    border: 1px solid ${unsafeCSS(colors.accent)}44;
    border-radius: 999px;
    padding: 5px 12px;
    font: inherit;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    font-weight: 700;
    cursor: pointer;
  }

  .canvas-switcher-select:hover,
  .canvas-switcher-select:focus-visible {
    border-color: ${unsafeCSS(colors.accent)};
    outline: none;
  }

  .canvas-view-toggle {
    display: inline-flex;
    align-items: center;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: 999px;
    background: ${unsafeCSS(colors.bgInput)};
    padding: 2px;
    gap: 2px;
  }

  .canvas-view-btn {
    border: none;
    border-radius: 999px;
    background: transparent;
    color: ${unsafeCSS(colors.textSecondary)};
    padding: 4px 10px;
    font: inherit;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    font-weight: 700;
    cursor: pointer;
    white-space: nowrap;
  }

  .canvas-view-btn.active {
    background: ${unsafeCSS(colors.accent)};
    color: ${unsafeCSS(colors.bgBase)};
  }

  .canvas-inventory-toggle {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 5px 11px;
    border-radius: 999px;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    background: ${unsafeCSS(colors.bgInput)};
    color: ${unsafeCSS(colors.textSecondary)};
    font: inherit;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    font-weight: 700;
    cursor: pointer;
    white-space: nowrap;
  }

  .canvas-inventory-toggle.accent {
    border-color: ${unsafeCSS(colors.accent)}88;
    color: ${unsafeCSS(colors.accent)};
  }

  .canvas-inventory-toggle:hover {
    border-color: ${unsafeCSS(colors.accent)}88;
    color: ${unsafeCSS(colors.textPrimary)};
  }

  .canvas-inventory-toggle:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }

  .inventory-head-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: ${unsafeCSS(spacing.sm)};
    margin-bottom: ${unsafeCSS(spacing.md)};
  }

  .inventory-head-row .inventory-title {
    margin: 0;
  }

  .edge-badge-group {
    cursor: pointer;
  }

  .edge-badge-bg {
    fill: #0b1220;
    fill-opacity: 0.96;
    stroke-width: 1;
  }

  .edge-badge-text {
    font-size: 9.5px;
    font-weight: 700;
    font-family: ${unsafeCSS(fonts.mono)};
    dominant-baseline: central;
    pointer-events: none;
  }
`;

export function renderWorkGraphSwitcherBar(options: {
  graphs: readonly WorkGraphProjection[];
  selectedGraph: WorkGraphProjection | null;
  viewMode: WorkGraphCanvasViewMode;
  quickDropOpen: boolean;
  onSelectGraph: (graphId: string) => void;
  onSelectViewMode: (mode: WorkGraphCanvasViewMode) => void;
  onToggleQuickDrop: () => void;
  /** Omitted when the list is already on screen or one press away. */
  onOpenInventory?: () => void;
}): TemplateResult {
  const ordered = orderWorkGraphsForAutoOpen(options.graphs);
  const isOverview = options.viewMode === 'overview';
  const selectedId = isOverview ? '' : (options.selectedGraph?.graph.id ?? '');
  const quickDropDisabled =
    isOverview ||
    !options.selectedGraph ||
    !EDITABLE_WORK_GRAPH_STATUSES.has(options.selectedGraph.graph.status);
  const quickDropExpanded = !quickDropDisabled && options.quickDropOpen;
  return html`
    <div class="canvas-switcher-bar" data-testid="work-graph-switcher-bar">
      <div class="canvas-switcher-left">
        <span class="canvas-switcher-label">Board</span>
        <select
          class="canvas-switcher-select"
          aria-label="Switch plan"
          data-testid="work-graph-switcher"
          @change=${(event: Event) => {
            const nextId = (event.target as HTMLSelectElement).value;
            if (!nextId) options.onSelectViewMode('overview');
            else options.onSelectGraph(nextId);
          }}
        >
          <option value="" .selected=${!selectedId}>All active plans (Overview)</option>
          ${ordered.map(
            (candidate) => html`
              <option value=${candidate.graph.id} .selected=${candidate.graph.id === selectedId}>
                ${candidate.graph.title} (${candidate.graph.status} · ${candidate.nodes.length}
                steps)
              </option>
            `,
          )}
        </select>

        <div
          class="canvas-view-toggle"
          role="tablist"
          aria-label="Board view"
          data-testid="work-graph-view-toggle"
        >
          <button
            type="button"
            role="tab"
            class=${`canvas-view-btn ${options.viewMode === 'overview' ? 'active' : ''}`}
            aria-selected=${options.viewMode === 'overview' ? 'true' : 'false'}
            data-testid="work-graph-view-overview"
            @click=${() => options.onSelectViewMode('overview')}
          >
            Overview
          </button>
          <button
            type="button"
            role="tab"
            class=${`canvas-view-btn ${options.viewMode === 'swimlanes' ? 'active' : ''}`}
            aria-selected=${options.viewMode === 'swimlanes' ? 'true' : 'false'}
            data-testid="work-graph-view-swimlanes"
            @click=${() => options.onSelectViewMode('swimlanes')}
          >
            Lanes
          </button>
          <button
            type="button"
            role="tab"
            class=${`canvas-view-btn ${options.viewMode === 'dag' ? 'active' : ''}`}
            aria-selected=${options.viewMode === 'dag' ? 'true' : 'false'}
            data-testid="work-graph-view-dag"
            @click=${() => options.onSelectViewMode('dag')}
          >
            Map
          </button>
        </div>
      </div>

      <div class="canvas-switcher-right">
        <button
          type="button"
          class=${`canvas-inventory-toggle ${quickDropExpanded ? 'accent' : ''}`}
          aria-expanded=${quickDropExpanded ? 'true' : 'false'}
          ?disabled=${quickDropDisabled}
          title=${quickDropDisabled
            ? 'Open a plan before adding steps'
            : `Add steps to ${options.selectedGraph?.graph.title ?? 'this plan'}`}
          data-testid="work-graph-quick-drop-toggle"
          @click=${() => {
            if (!quickDropDisabled) options.onToggleQuickDrop();
          }}
        >
          ${quickDropExpanded ? 'Hide Add steps' : '+ Add steps'}
        </button>
        ${options.onOpenInventory
          ? html`<button
              type="button"
              class="canvas-inventory-toggle"
              data-testid="work-graph-inventory-toggle"
              @click=${options.onOpenInventory}
            >
              All plans (${options.graphs.length})
            </button>`
          : nothing}
      </div>
    </div>
  `;
}

export function renderWorkGraphInventoryHeader(options: {
  count: number;
  onOpenOverview?: () => void;
}): TemplateResult {
  return html`
    <div class="inventory-head-row">
      <h2 class="inventory-title">All plans (${options.count})</h2>
      ${options.onOpenOverview
        ? html`<button
            type="button"
            class="canvas-inventory-toggle"
            data-testid="work-graph-open-overview"
            @click=${options.onOpenOverview}
          >
            Overview
          </button>`
        : nothing}
    </div>
  `;
}

export function renderWorkGraphLegend(): TemplateResult {
  return html`
    <div class="legend" aria-label="Step status legend">
      <span class="legend-chip" style=${`color:${colors.statusOk}`}
        ><span class="dot"></span>unlocked</span
      >
      <span class="legend-chip" style=${`color:${colors.statusWarn}`}
        ><span class="dot"></span>waiting</span
      >
      <span class="legend-chip" style=${`color:${colors.statusFail}`}
        ><span class="dot"></span>attention</span
      >
    </div>
  `;
}

export function renderWorkGraphEdgeBadge(options: {
  layoutEdge: WorkGraphLayoutEdge;
  color: string;
  dimmed: boolean;
  onSelect?: () => void;
}): SVGTemplateResult {
  const { layoutEdge, color, dimmed, onSelect } = options;
  const { badge, labelX, labelY } = layoutEdge;
  const rx = badge.height / 2;
  const x = Math.round(labelX - badge.width / 2);
  const y = Math.round(labelY - badge.height / 2);
  return svg`
    <g
      class="edge-badge-group"
      data-testid=${`work-graph-edge-badge-${layoutEdge.edge.id.replace(/[^a-zA-Z0-9_-]+/g, '-')}`}
      data-badge-kind=${badge.kind}
      opacity=${dimmed ? '0.28' : '1'}
      @click=${() => onSelect?.()}
    >
      <title>${badge.tooltip}</title>
      <rect
        class="edge-badge-bg"
        x=${x}
        y=${y}
        width=${badge.width}
        height=${badge.height}
        rx=${rx}
        stroke=${color}
        stroke-opacity="0.65"
      ></rect>
      <text
        class="edge-badge-text"
        x=${labelX}
        y=${labelY}
        text-anchor="middle"
        fill=${color}
      >${badge.text}</text>
    </g>
  `;
}
