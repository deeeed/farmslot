import { html, nothing, svg, type SVGTemplateResult, type TemplateResult } from 'lit';

import type { BacklogItem, SlotStatus, WorkGraphProjection, WorkNode } from '@farmslot/protocol';

import { colors } from '../../styles/theme-tokens.js';
import { labelWithRef } from '../shared/item-ref.js';

import { renderWorkGraphEdgeBadge, renderWorkGraphLegend } from './work-graph-canvas-bar.js';
import type {
  SlotExecutionView,
  WorkGraphExecutionOverlay,
} from './work-graph-execution-overlay.js';
import { computeWorkGraphLayout, type WorkGraphLayoutNode } from './work-graph-layout.js';
import {
  workGraphSessionNodeLinks,
  workGraphSessionNodeTitle,
  workGraphSessionRoleLabel,
} from './work-graph-node-views.js';

export function workGraphTitleForNode(
  backlogById: Map<string, BacklogItem>,
  node: WorkNode,
): string {
  if (node.kind === 'reference') return node.reference?.title ?? node.id;
  if (node.kind === 'session') return workGraphSessionNodeTitle(node);
  if (!node.backlogItemId) return node.id;
  const item = backlogById.get(node.backlogItemId);
  return labelWithRef(item?.title, item?.sourceRef) || node.backlogItemId;
}

export function workGraphProjectForNode(
  backlogById: Map<string, BacklogItem>,
  node: WorkNode,
): string {
  if (node.kind === 'reference') return node.reference?.project ?? 'external';
  if (node.kind === 'session') return node.session?.executionNodeId ?? 'session';
  return node.backlogItemId
    ? (backlogById.get(node.backlogItemId)?.project ?? 'unknown project')
    : 'unknown project';
}

export function workGraphNodeKindLabel(node: WorkNode): string {
  if (node.kind === 'session') return `session:${workGraphSessionRoleLabel(node)}`;
  return node.kind === 'reference' ? `reference:${node.reference?.kind ?? 'external'}` : 'backlog';
}

export function workGraphSpecStatusLabel(item: BacklogItem | undefined, node: WorkNode): string {
  if (node.kind === 'reference') return node.reference?.status ?? 'unknown';
  if (node.kind === 'session') return node.session?.observedState ?? 'unobserved';
  return item?.status ?? 'missing-spec';
}

export function workGraphColorForStatus(status: string): string {
  if (['done', 'succeeded', 'ready', 'satisfied', 'waived'].includes(status)) {
    return colors.statusOk;
  }
  if (
    [
      'waiting',
      'gated',
      'pending',
      'running',
      'queued',
      'active',
      'dependency-blocked',
      'waiting-for-slot',
      'dispatching',
    ].includes(status)
  ) {
    return colors.statusWarn;
  }
  if (['failed', 'needs-attention', 'config-blocked'].includes(status)) return colors.statusFail;
  if (status === 'skipped') return colors.textMuted;
  return colors.textSecondary;
}

function isNodeInSelectedNeighborhood(
  graph: WorkGraphProjection,
  selectedNodeId: string,
  nodeId: string,
): boolean {
  if (!selectedNodeId || selectedNodeId === nodeId) return true;
  return graph.edges.some(
    (edge) =>
      (edge.fromNodeId === selectedNodeId && edge.toNodeId === nodeId) ||
      (edge.toNodeId === selectedNodeId && edge.fromNodeId === nodeId),
  );
}

function renderSessionNodeBadge(node: WorkNode): TemplateResult {
  const pending = node.session?.pendingRequest ? ' · needs you' : '';
  return html`<span
    class="badge session-role"
    data-testid="work-graph-session-node-badge"
    style=${`margin-right:6px;border-color:${colors.accent};color:${colors.accent}`}
    >${workGraphSessionRoleLabel(node)}${pending}</span
  >`;
}

function renderSessionNodeOpenLink(node: WorkNode): TemplateResult | typeof nothing {
  const link = workGraphSessionNodeLinks(node)[0];
  if (!link) return nothing;
  return html`<a
    class="diagram-node-open"
    href=${link.href}
    data-testid="work-graph-session-node-open"
    title="Open this session"
    @click=${(event: Event) => event.stopPropagation()}
    @keydown=${(event: Event) => event.stopPropagation()}
    >open</a
  >`;
}

function renderDiagramNode(options: {
  graph: WorkGraphProjection;
  layoutNode: WorkGraphLayoutNode;
  backlogById: Map<string, BacklogItem>;
  overlay: WorkGraphExecutionOverlay;
  selectedNodeId: string;
  onSelectNode: (nodeId: string) => void;
}): SVGTemplateResult {
  const { graph, layoutNode, backlogById, overlay, selectedNodeId, onSelectNode } = options;
  const { node, x, y, w, h } = layoutNode;
  const view = overlay.byNodeId.get(node.id);
  const status = view?.executionStatus ?? node.status;
  const color = workGraphColorForStatus(status);
  const isSelected = selectedNodeId === node.id;
  const isDimmed = !isNodeInSelectedNeighborhood(graph, selectedNodeId, node.id);
  const item =
    view?.backlogItem ?? (node.backlogItemId ? backlogById.get(node.backlogItemId) : undefined);
  const title = view?.title ?? workGraphTitleForNode(backlogById, node);
  const tags = [
    ...(node.tags ?? []),
    ...(item?.tags ?? []),
    ...(node.reference?.labels ?? []),
  ].slice(0, 2);
  const waitSuffix = view?.blockers.length ? ` · ${view.blockers.length} blocker` : '';
  const specStatus = workGraphSpecStatusLabel(item, node);
  const project = workGraphProjectForNode(backlogById, node);
  const isSession = node.kind === 'session';
  return svg`
    <g
      class=${`diagram-node ${node.kind === 'reference' ? 'reference-node' : ''} ${isSession ? 'session-node' : ''} ${isSelected ? 'selected' : ''} ${isDimmed ? 'dimmed' : ''}`}
      transform=${`translate(${x}, ${y})`}
      role="button"
      tabindex="0"
      aria-label=${`${title}, ${status}`}
      data-testid=${`work-graph-diagram-node-${node.id.replace(/[^a-zA-Z0-9_-]+/g, '-')}`}
      data-node-kind=${node.kind}
      @click=${() => onSelectNode(node.id)}
      @keydown=${(event: KeyboardEvent) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onSelectNode(node.id);
        }
      }}
    >
      ${
        isSelected
          ? svg`<rect class="selection-halo" x="-7" y="-7" width=${w + 14} height=${h + 14} rx="18"></rect>`
          : nothing
      }
      <rect
        class="node-shell"
        width=${w}
        height=${h}
        rx=${isSession ? 28 : 12}
        stroke=${color}
        stroke-dasharray=${isSession ? '6 3' : 'none'}
      ></rect>
      ${
        isSelected
          ? svg`<text class="selected-label" x=${w - 10} y="-13" text-anchor="end">selected</text>`
          : nothing
      }
      <foreignObject x="12" y="12" width=${w - 24} height=${h - 24}>
        <div class="diagram-node-content" xmlns="http://www.w3.org/1999/xhtml">
          <div class="diagram-node-title">
            ${isSession ? renderSessionNodeBadge(node) : nothing}${title}
          </div>
          <div class="diagram-node-meta node-project">
            ${project} · ${workGraphNodeKindLabel(node)}
          </div>
          <div class="diagram-node-footer">
            <span class="diagram-node-status" style=${`color:${color}`}>${status}${waitSuffix}</span>
            <span class="diagram-node-spec">${isSession ? 'state' : 'spec'}:${specStatus}</span>
            ${isSession ? renderSessionNodeOpenLink(node) : nothing}
            ${
              tags.length
                ? html`<span class="diagram-node-tags"
                    >${tags.map((tag) => `#${tag}`).join(' ')}</span
                  >`
                : nothing
            }
          </div>
        </div>
      </foreignObject>
    </g>
  `;
}

export function renderWorkGraphDiagram(options: {
  graph: WorkGraphProjection;
  backlogById: Map<string, BacklogItem>;
  overlay: WorkGraphExecutionOverlay;
  selectedNodeId: string;
  mutationError: string;
  onDismissError: () => void;
  onSelectNode: (nodeId: string) => void;
}): TemplateResult {
  const { graph, backlogById, overlay, selectedNodeId, onSelectNode } = options;
  const layout = computeWorkGraphLayout(graph);
  const markerId = `wg-arrow-${graph.graph.id.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
  return html`
    <div class="diagram-card" data-testid="work-graph-dag">
      <div class="diagram-toolbar">
        <div>
          <div class="diagram-title">Dependency map</div>
          <div class="small">
            Left-to-right columns show start dependencies; click any node or edge badge to add,
            toggle, or remove dependencies.
          </div>
        </div>
        ${renderWorkGraphLegend()}
      </div>
      <div class="diagram-scroll" aria-label=${`Dependency diagram for ${graph.graph.title}`}>
        ${options.mutationError
          ? html`
              <div class="swimlanes-banner-err" data-testid="work-graph-mutation-error">
                <span>${options.mutationError}</span>
                <button type="button" class="sl-ctrl-btn" @click=${options.onDismissError}>
                  Dismiss
                </button>
              </div>
            `
          : nothing}
        <svg
          width=${layout.width}
          height=${layout.height}
          viewBox=${`0 0 ${layout.width} ${layout.height}`}
          role="img"
        >
          <defs>
            <marker id=${markerId} markerWidth="8" markerHeight="6" refX="8" refY="3" orient="auto">
              <polygon points="0 0, 8 3, 0 6" fill=${colors.textMuted}></polygon>
            </marker>
          </defs>
          ${layout.stages.map(
            (stage) => svg`
              <rect class="stage-band" x=${stage.x - 12} y="36" width=${stage.width + 24} height=${Math.max(80, layout.height - 54)} rx="14"></rect>
              <text class="stage-label" x=${stage.x} y="24">${stage.label}</text>
            `,
          )}
          ${layout.edges.map(({ edge, d, badge }) => {
            const color = workGraphColorForStatus(edge.status);
            const selected = selectedNodeId === edge.fromNodeId || selectedNodeId === edge.toNodeId;
            return svg`
              <path
                class="edge"
                d=${d}
                stroke=${color}
                stroke-opacity=${selectedNodeId && !selected ? '0.16' : '0.76'}
                stroke-width=${selected ? '3' : '2'}
                stroke-dasharray=${edge.blocks === 'completion' ? '8 4' : edge.status === 'pending' ? '6 4' : 'none'}
                marker-end=${`url(#${markerId})`}
              ><title>${badge.tooltip}</title></path>
            `;
          })}
          ${layout.nodes.map((layoutNode) =>
            renderDiagramNode({
              graph,
              layoutNode,
              backlogById,
              overlay,
              selectedNodeId,
              onSelectNode,
            }),
          )}
          ${layout.edges.map((layoutEdge) => {
            const { edge } = layoutEdge;
            const selected = selectedNodeId === edge.fromNodeId || selectedNodeId === edge.toNodeId;
            return renderWorkGraphEdgeBadge({
              layoutEdge,
              color: workGraphColorForStatus(edge.status),
              dimmed: Boolean(selectedNodeId && !selected),
              onSelect: () => onSelectNode(edge.toNodeId),
            });
          })}
        </svg>
      </div>
    </div>
  `;
}

export function renderWorkGraphNodeCard(options: {
  node: WorkNode;
  backlogById: Map<string, BacklogItem>;
  overlay: WorkGraphExecutionOverlay;
  selected: boolean;
  onSelect: () => void;
}): TemplateResult {
  const { node, backlogById, overlay, selected, onSelect } = options;
  const item = node.backlogItemId ? backlogById.get(node.backlogItemId) : undefined;
  const view = overlay.byNodeId.get(node.id);
  const title = view?.title ?? workGraphTitleForNode(backlogById, node);
  const specStatus = workGraphSpecStatusLabel(item, node);
  const refs = [
    node.currentFamilyId ? `family ${node.currentFamilyId}` : '',
    node.latestRunId ? `run ${node.latestRunId}` : '',
    item?.specPath ? item.specPath : '',
    node.reference?.url ? node.reference.url : '',
    node.reference?.evidence ? node.reference.evidence : '',
  ].filter(Boolean);
  return html`
    <button class=${`node-card ${selected ? 'selected' : ''}`} @click=${onSelect}>
      <div class="node-card-head">
        <div>
          <div class="node-title">${title}</div>
          <div class="small">
            ${node.id} · ${workGraphProjectForNode(backlogById, node)} ·
            ${workGraphNodeKindLabel(node)}
          </div>
        </div>
        <div class="node-card-badges">
          <span class=${`badge ${view?.executionStatus ?? node.status}`}
            >${view?.executionStatus ?? node.status}</span
          >
          ${view?.multiplexBadge
            ? html`<span class="badge waiting-for-slot" data-testid="work-graph-multiplex-badge"
                >${view.multiplexBadge}</span
              >`
            : nothing}
          <span class=${`badge ${specStatus}`}>spec:${specStatus}</span>
        </div>
      </div>
      ${refs.length
        ? html`<div class="refs">${refs.map((ref) => html`<span class="ref">${ref}</span>`)}</div>`
        : nothing}
      ${view?.blockers.length
        ? html`<ul class="waiting-list">
            ${view.blockers.slice(0, 3).map((reason) => html`<li>${reason.message}</li>`)}
          </ul>`
        : nothing}
    </button>
  `;
}

export function renderWorkGraphSlotRows(
  visibleSlots: readonly SlotExecutionView[],
  slots: readonly SlotStatus[],
): TemplateResult {
  const byId = new Map(slots.map((slot) => [slot.slot, slot]));
  const readyCount = visibleSlots.filter((slot) => slot.ready).length;
  return html`<details class="candidate-slots-panel">
    <summary>
      Candidate slots
      <span>${readyCount}/${visibleSlots.length} ready</span>
    </summary>
    <div class="candidate-slots">
      ${visibleSlots.map((slot, index) => {
        const status = byId.get(slot.slotId);
        const runner = status?.runner
          ? `${status.runner}/${status.model ?? 'default'}`
          : 'default runner';
        const branch = status?.branch || slot.reason;
        const task = [
          status?.machine,
          runner,
          slot.reason,
          slot.queueItemIds.length ? `queue ${slot.queueItemIds.join(', ')}` : '',
          slot.runIds.length ? `run ${slot.runIds.join(', ')}` : '',
        ]
          .filter(Boolean)
          .join(' · ');
        return html`<slot-choice-row
          .rank=${slot.ready ? `#${index + 1}` : '--'}
          .slotId=${slot.slotId}
          .branch=${branch}
          .task=${task}
          .lifecycle=${slot.lifecycle}
          .score=${slot.ready ? 'ready' : 'wait'}
          ?selected=${slot.ready}
          ?warning=${!slot.ready}
        ></slot-choice-row>`;
      })}
    </div>
  </details>`;
}
