import { css, html, nothing, type TemplateResult, unsafeCSS } from 'lit';

import type { BacklogItem, WorkGraphProjection } from '@farmslot/protocol';
import { buildMultiGraphOverview, type MultiGraphOverviewCard } from '@farmslot/protocol';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';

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
  onFocusGraph: (graphId: string, mode: 'dag' | 'swimlanes') => void;
  onFocusNode: (graphId: string, nodeId: string) => void;
}): TemplateResult {
  const overview = buildMultiGraphOverview({
    graphs: options.graphs,
    backlogItems: options.backlogItems,
  });
  return html`
    <div class="multi-graph-canvas" data-testid="work-graph-multi-overview">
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
