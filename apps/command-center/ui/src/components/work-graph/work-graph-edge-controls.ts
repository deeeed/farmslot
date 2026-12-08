import { css, html, nothing, type TemplateResult, unsafeCSS } from 'lit';

import type { WorkEdge, WorkGraphProjection, WorkNode } from '@farmslot/protocol';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';

import {
  EDGE_RELATION_PRESETS,
  type EdgeRelationPreset,
  edgeRelationPresetForEdge,
} from './swimlanes-model.js';
import { formatWorkGraphEdgeBadge } from './work-graph-layout.js';

export interface NodeEdgeControlsOptions {
  graph: WorkGraphProjection;
  node: WorkNode;
  titleByNodeId: Map<string, string>;
  draftUpstreamId: string;
  draftPreset: EdgeRelationPreset;
  busy: boolean;
  disabled: boolean;
  error: string;
  onDraftUpstreamChange: (nodeId: string) => void;
  onDraftPresetChange: (preset: EdgeRelationPreset) => void;
  onAddEdge: (fromNodeId: string, toNodeId: string, preset: EdgeRelationPreset) => void;
  onChangeEdgePreset: (edge: WorkEdge, preset: EdgeRelationPreset) => void;
  onRemoveEdge: (edge: WorkEdge) => void;
}

export const workGraphEdgeControlsStyles = css`
  .edge-controls {
    display: grid;
    gap: ${unsafeCSS(spacing.sm)};
    border: 1px solid ${unsafeCSS(colors.bgCard)};
    border-radius: ${unsafeCSS(radii.md)};
    padding: ${unsafeCSS(spacing.md)};
    background: ${unsafeCSS(colors.bgSurface)};
  }

  .edge-controls-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .edge-add-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) auto;
    gap: 6px;
    align-items: center;
  }

  @media (max-width: 1280px) {
    .edge-add-row {
      grid-template-columns: 1fr;
    }
  }

  .edge-add-row select {
    min-width: 0;
    padding: 5px 7px;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgInput)};
    color: ${unsafeCSS(colors.textPrimary)};
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
  }

  .edge-row-list {
    display: grid;
    gap: 6px;
  }

  .edge-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto auto;
    gap: 6px;
    align-items: center;
    padding: 5px 7px;
    border: 1px solid ${unsafeCSS(colors.bgCard)};
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgInput)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }

  .edge-row-label {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: ${unsafeCSS(colors.textPrimary)};
  }

  .edge-row-dir {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: 10px;
    margin-right: 4px;
    text-transform: uppercase;
  }

  .edge-row select {
    min-width: 0;
    padding: 3px 6px;
    font-size: 10px;
    border-radius: ${unsafeCSS(radii.sm)};
    background: #080d18;
    color: ${unsafeCSS(colors.textPrimary)};
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
  }

  .edge-action-btn {
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: ${unsafeCSS(radii.sm)};
    background: transparent;
    color: ${unsafeCSS(colors.textSecondary)};
    padding: 4px 8px;
    font: inherit;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    font-weight: 700;
    cursor: pointer;
    white-space: nowrap;
  }

  .edge-action-btn:hover:not(:disabled) {
    border-color: ${unsafeCSS(colors.accent)};
    color: ${unsafeCSS(colors.textPrimary)};
  }

  .edge-action-btn.danger:hover:not(:disabled) {
    border-color: ${unsafeCSS(colors.statusFail)};
    color: ${unsafeCSS(colors.statusFail)};
  }

  .edge-action-btn:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }
`;

function renderEdgeItemRow(
  edge: WorkEdge,
  direction: 'in' | 'out',
  peerTitle: string,
  options: Pick<
    NodeEdgeControlsOptions,
    'busy' | 'disabled' | 'onChangeEdgePreset' | 'onRemoveEdge'
  >,
): TemplateResult {
  const currentPreset = edgeRelationPresetForEdge(edge);
  const badge = formatWorkGraphEdgeBadge(edge);
  const safeId = edge.id.replace(/[^a-zA-Z0-9_-]+/g, '-');
  return html`
    <div class="edge-row" data-testid=${`work-graph-edge-row-${safeId}`}>
      <div class="edge-row-label" title=${`${badge.tooltip} (${peerTitle})`}>
        <span class="edge-row-dir">${direction === 'in' ? 'from' : 'to'}</span>${peerTitle}
      </div>
      <select
        aria-label=${`Change edge type for ${peerTitle}`}
        data-testid=${`work-graph-edge-type-${safeId}`}
        .value=${currentPreset}
        ?disabled=${options.disabled || options.busy}
        @change=${(event: Event) =>
          options.onChangeEdgePreset(
            edge,
            (event.target as HTMLSelectElement).value as EdgeRelationPreset,
          )}
      >
        ${EDGE_RELATION_PRESETS.map(
          (preset) =>
            html`<option value=${preset.value} ?selected=${preset.value === currentPreset}>
              ${preset.shortBadge}
            </option>`,
        )}
      </select>
      <button
        type="button"
        class="edge-action-btn danger"
        title="Remove edge"
        aria-label=${`Remove edge ${badge.text} ${peerTitle}`}
        data-testid=${`work-graph-edge-remove-${safeId}`}
        ?disabled=${options.disabled || options.busy}
        @click=${() => options.onRemoveEdge(edge)}
      >
        ×
      </button>
    </div>
  `;
}

export function renderNodeEdgeControls(options: NodeEdgeControlsOptions): TemplateResult {
  const incoming = options.graph.edges.filter((edge) => edge.toNodeId === options.node.id);
  const outgoing = options.graph.edges.filter((edge) => edge.fromNodeId === options.node.id);
  const candidateUpstreams = options.graph.nodes.filter(
    (candidate) => candidate.id !== options.node.id,
  );
  const effectiveUpstream = candidateUpstreams.some((c) => c.id === options.draftUpstreamId)
    ? options.draftUpstreamId
    : (candidateUpstreams[0]?.id ?? '');

  return html`
    <div class="edge-controls" data-testid="work-graph-edge-controls">
      <div class="edge-controls-head">
        <div class="detail-title">Dependencies &amp; Stack Edges</div>
        <span class="detail-muted">${incoming.length} in · ${outgoing.length} out</span>
      </div>

      ${options.error
        ? html`<div class="config-error" data-testid="work-graph-edge-error">${options.error}</div>`
        : nothing}
      ${candidateUpstreams.length > 0
        ? html`
            <div class="edge-add-row">
              <select
                aria-label="Select upstream dependency node"
                data-testid="work-graph-edge-upstream-select"
                .value=${effectiveUpstream}
                ?disabled=${options.disabled || options.busy}
                @change=${(event: Event) =>
                  options.onDraftUpstreamChange((event.target as HTMLSelectElement).value)}
              >
                ${candidateUpstreams.map(
                  (candidate) => html`
                    <option value=${candidate.id} ?selected=${candidate.id === effectiveUpstream}>
                      ${options.titleByNodeId.get(candidate.id) ?? candidate.id}
                    </option>
                  `,
                )}
              </select>
              <select
                aria-label="Select dependency relation"
                data-testid="work-graph-edge-preset-select"
                .value=${options.draftPreset}
                ?disabled=${options.disabled || options.busy}
                @change=${(event: Event) =>
                  options.onDraftPresetChange(
                    (event.target as HTMLSelectElement).value as EdgeRelationPreset,
                  )}
              >
                ${EDGE_RELATION_PRESETS.map(
                  (preset) => html`
                    <option value=${preset.value} ?selected=${preset.value === options.draftPreset}>
                      ${preset.shortBadge} — ${preset.label}
                    </option>
                  `,
                )}
              </select>
              <button
                type="button"
                class="edge-action-btn"
                data-testid="work-graph-edge-add-btn"
                ?disabled=${options.disabled || options.busy || !effectiveUpstream}
                @click=${() =>
                  options.onAddEdge(effectiveUpstream, options.node.id, options.draftPreset)}
              >
                + Add
              </button>
            </div>
          `
        : html`<div class="detail-muted">
            Add another node to wire dependencies or stacked PRs.
          </div>`}
      ${incoming.length + outgoing.length > 0
        ? html`
            <div class="edge-row-list">
              ${incoming.map((edge) =>
                renderEdgeItemRow(
                  edge,
                  'in',
                  options.titleByNodeId.get(edge.fromNodeId) ?? edge.fromNodeId,
                  options,
                ),
              )}
              ${outgoing.map((edge) =>
                renderEdgeItemRow(
                  edge,
                  'out',
                  options.titleByNodeId.get(edge.toNodeId) ?? edge.toNodeId,
                  options,
                ),
              )}
            </div>
          `
        : html`<div class="detail-muted">No edges attached to this node yet.</div>`}
    </div>
  `;
}
