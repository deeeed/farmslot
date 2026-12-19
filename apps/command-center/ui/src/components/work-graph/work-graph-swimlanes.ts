import { html, nothing, type TemplateResult } from 'lit';

import {
  AUTO_SWIMLANE_ID,
  EDGE_RELATION_PRESETS,
  type EdgeRelationPreset,
  type ParkedTrayItem,
  type SwimlaneCard,
  type SwimlaneLane,
  type SwimlanesBoardModel,
} from './swimlanes-model.js';
import { renderRemoveStepButton } from './work-graph-step-removal.js';

export interface SwimlanesRenderOptions {
  board: SwimlanesBoardModel;
  selectedNodeId: string;
  draggingNodeId: string;
  dragOverLaneId: string;
  stackTargetNodeId: string;
  quickEdgeNodeId: string;
  quickEdgePreset: EdgeRelationPreset;
  quickEdgeUpstreamId: string;
  busy: boolean;
  disabled: boolean;
  mutationError: string;
  onDismissError: () => void;
  onSelectNode: (nodeId: string) => void;
  onDragStart: (nodeId: string, event: DragEvent) => void;
  onDragEnd: () => void;
  onLaneDragOver: (laneId: string, event: DragEvent) => void;
  onLaneDrop: (
    targetSlotId: string | null,
    targetIndex: number | undefined,
    event: DragEvent,
  ) => void;
  onStackDragOver: (targetNodeId: string, event: DragEvent) => void;
  onStackDrop: (targetNodeId: string, event: DragEvent) => void;
  onMoveCardStep: (lane: SwimlaneLane, nodeId: string, direction: 'left' | 'right') => void;
  onAssignSlot: (nodeId: string, targetSlotId: string | null) => void;
  onToggleQuickEdge: (nodeId: string) => void;
  onQuickEdgeUpstreamChange: (nodeId: string) => void;
  onQuickEdgePresetChange: (preset: EdgeRelationPreset) => void;
  onQuickEdgeSubmit: (fromNodeId: string, toNodeId: string, preset: EdgeRelationPreset) => void;
  isRemovePending: (nodeId: string) => boolean;
  onRemoveStep: (nodeId: string) => void;
  onOpenRun: (runId: string) => void;
}

function safeId(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]+/g, '-');
}

function renderCardQuickEdgePicker(
  card: SwimlaneCard,
  allCards: readonly SwimlaneCard[],
  options: SwimlanesRenderOptions,
): TemplateResult | typeof nothing {
  if (options.quickEdgeNodeId !== card.nodeId) return nothing;
  const candidates = allCards.filter((candidate) => candidate.nodeId !== card.nodeId);
  if (candidates.length === 0) return nothing;
  const upstreamId = candidates.some((c) => c.nodeId === options.quickEdgeUpstreamId)
    ? options.quickEdgeUpstreamId
    : candidates[0]!.nodeId;

  return html`
    <div class="sl-quick-edge" @click=${(event: Event) => event.stopPropagation()}>
      <select
        class="sl-ctrl-select"
        style="max-width:none"
        aria-label=${`Choose the step ${card.title} waits for`}
        data-testid=${`swimlane-edge-upstream-${safeId(card.nodeId)}`}
        .value=${upstreamId}
        @change=${(event: Event) =>
          options.onQuickEdgeUpstreamChange((event.target as HTMLSelectElement).value)}
      >
        ${candidates.map(
          (candidate) => html`
            <option value=${candidate.nodeId} ?selected=${candidate.nodeId === upstreamId}>
              ${candidate.title}
            </option>
          `,
        )}
      </select>
      <select
        class="sl-ctrl-select"
        aria-label=${`Choose link type for ${card.title}`}
        data-testid=${`swimlane-edge-preset-${safeId(card.nodeId)}`}
        .value=${options.quickEdgePreset}
        @change=${(event: Event) =>
          options.onQuickEdgePresetChange(
            (event.target as HTMLSelectElement).value as EdgeRelationPreset,
          )}
      >
        ${EDGE_RELATION_PRESETS.map(
          (preset) => html`
            <option value=${preset.value} ?selected=${preset.value === options.quickEdgePreset}>
              ${preset.shortBadge}
            </option>
          `,
        )}
      </select>
      <button
        type="button"
        class="sl-ctrl-btn"
        data-testid=${`swimlane-edge-confirm-${safeId(card.nodeId)}`}
        ?disabled=${options.disabled || options.busy}
        @click=${() => options.onQuickEdgeSubmit(upstreamId, card.nodeId, options.quickEdgePreset)}
      >
        Link
      </button>
      <button type="button" class="sl-ctrl-btn" @click=${() => options.onToggleQuickEdge('')}>
        Cancel
      </button>
    </div>
  `;
}

function renderSwimlaneCardControls(
  lane: SwimlaneLane,
  card: SwimlaneCard,
  allCards: readonly SwimlaneCard[],
  options: SwimlanesRenderOptions,
): TemplateResult {
  const draggableCards = lane.cards.filter((item) => item.draggable);
  const draggableIdx = draggableCards.findIndex((item) => item.nodeId === card.nodeId);
  const canMoveLeft = card.draggable && draggableIdx > 0;
  const canMoveRight =
    card.draggable && draggableIdx >= 0 && draggableIdx < draggableCards.length - 1;
  const safeNodeId = safeId(card.nodeId);

  return html`
    <div class="swimlane-card-controls" @click=${(event: Event) => event.stopPropagation()}>
      ${card.draggable
        ? html`
            <button
              type="button"
              class="sl-ctrl-btn"
              title="Move earlier in lane"
              aria-label=${`Move ${card.title} left`}
              data-testid=${`swimlane-move-left-${safeNodeId}`}
              ?disabled=${options.disabled || options.busy || !canMoveLeft}
              @click=${() => options.onMoveCardStep(lane, card.nodeId, 'left')}
            >
              ←
            </button>
            <button
              type="button"
              class="sl-ctrl-btn"
              title="Move later in lane"
              aria-label=${`Move ${card.title} right`}
              data-testid=${`swimlane-move-right-${safeNodeId}`}
              ?disabled=${options.disabled || options.busy || !canMoveRight}
              @click=${() => options.onMoveCardStep(lane, card.nodeId, 'right')}
            >
              →
            </button>
            <select
              class="sl-ctrl-select"
              aria-label=${`Assign ${card.title} to slot lane`}
              data-testid=${`swimlane-assign-slot-${safeNodeId}`}
              .value=${lane.slotId ?? AUTO_SWIMLANE_ID}
              ?disabled=${options.disabled || options.busy}
              @change=${(event: Event) => {
                const val = (event.target as HTMLSelectElement).value;
                options.onAssignSlot(card.nodeId, val === AUTO_SWIMLANE_ID ? null : val);
              }}
            >
              <option value=${AUTO_SWIMLANE_ID} ?selected=${lane.slotId === null}>Auto</option>
              ${options.board.lanes
                .filter((candidate) => !candidate.isAuto && candidate.slotId)
                .map(
                  (candidate) => html`
                    <option
                      value=${candidate.slotId!}
                      ?selected=${candidate.slotId === lane.slotId}
                    >
                      ${candidate.label}
                    </option>
                  `,
                )}
            </select>
          `
        : nothing}
      <button
        type="button"
        class="sl-ctrl-btn"
        data-testid=${`swimlane-quick-edge-${safeNodeId}`}
        ?disabled=${options.disabled || options.busy || allCards.length < 2}
        @click=${() =>
          options.onToggleQuickEdge(options.quickEdgeNodeId === card.nodeId ? '' : card.nodeId)}
      >
        + Link
      </button>
      ${card.removable
        ? renderRemoveStepButton({
            title: card.title,
            pending: options.isRemovePending(card.nodeId),
            disabled: options.disabled || options.busy,
            className: 'sl-ctrl-btn',
            testId: `swimlane-remove-${safeNodeId}`,
            onPress: () => options.onRemoveStep(card.nodeId),
          })
        : nothing}
    </div>
  `;
}

function renderSwimlaneCard(
  lane: SwimlaneLane,
  card: SwimlaneCard,
  cardIndex: number,
  allCards: readonly SwimlaneCard[],
  options: SwimlanesRenderOptions,
): TemplateResult {
  const isSelected = options.selectedNodeId === card.nodeId;
  const isDragging = options.draggingNodeId === card.nodeId;
  const isStackTarget =
    options.stackTargetNodeId === card.nodeId &&
    Boolean(options.draggingNodeId) &&
    options.draggingNodeId !== card.nodeId;
  const safeNodeId = safeId(card.nodeId);

  return html`
    <article
      class=${`swimlane-card ${card.draggable ? '' : 'non-draggable'} ${isSelected ? 'selected' : ''} ${isDragging ? 'dragging' : ''}`}
      data-testid=${`swimlane-card-${safeNodeId}`}
      draggable=${card.draggable && !options.disabled ? 'true' : 'false'}
      tabindex="0"
      aria-label=${`${card.title}, ${card.lifecycleBadge.label}`}
      @click=${() => options.onSelectNode(card.nodeId)}
      @keydown=${(event: KeyboardEvent) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          options.onSelectNode(card.nodeId);
        }
      }}
      @dragstart=${(event: DragEvent) => {
        if (!card.draggable || options.disabled) return;
        options.onDragStart(card.nodeId, event);
      }}
      @dragend=${() => options.onDragEnd()}
      @dragover=${(event: DragEvent) => {
        if (!options.draggingNodeId || options.draggingNodeId === card.nodeId) return;
        options.onLaneDragOver(lane.id, event);
      }}
      @drop=${(event: DragEvent) => {
        if (options.stackTargetNodeId === card.nodeId) return;
        event.stopPropagation();
        options.onLaneDrop(lane.slotId, cardIndex, event);
      }}
    >
      <div>
        <div class="swimlane-card-top">
          <div>
            <div class="swimlane-card-title">${card.title}</div>
            ${card.ticketRef && card.ticketRef !== card.title
              ? html`<div class="swimlane-card-ref">${card.ticketRef}</div>`
              : nothing}
          </div>
          <span
            class=${`sl-pill tone-${card.lifecycleBadge.tone}`}
            data-testid=${`swimlane-lifecycle-${safeNodeId}`}
          >
            ${card.lifecycleBadge.label}
          </span>
        </div>

        <div class="swimlane-pills" style="margin-top:6px">
          ${card.flowType ? html`<span class="sl-pill flow">${card.flowType}</span>` : nothing}
          ${card.prNumber ? html`<span class="sl-pill">PR #${card.prNumber}</span>` : nothing}
          ${card.primaryDependencyLabel
            ? html`<span
                class="sl-pill dep"
                title=${card.primaryDependencyLabel}
                data-testid=${`swimlane-dep-badge-${safeNodeId}`}
                >${card.primaryDependencyLabel}</span
              >`
            : nothing}
          ${card.outgoingEdges.length > 0
            ? html`<span class="sl-pill">${card.outgoingEdges.length} waiting on this</span>`
            : nothing}
          ${card.executing
            ? html`<span class="sl-pill" data-testid=${`swimlane-locked-${safeNodeId}`}
                >In progress, stays in place</span
              >`
            : nothing}
        </div>
      </div>

      ${card.draggable
        ? html`
            <div
              class=${`stack-dropzone ${isStackTarget ? 'active' : ''}`}
              data-testid=${`swimlane-stack-drop-${safeNodeId}`}
              @dragover=${(event: DragEvent) => {
                if (!options.draggingNodeId || options.draggingNodeId === card.nodeId) return;
                event.stopPropagation();
                options.onStackDragOver(card.nodeId, event);
              }}
              @drop=${(event: DragEvent) => {
                event.stopPropagation();
                options.onStackDrop(card.nodeId, event);
              }}
            >
              ${isStackTarget ? 'Drop to ↳ Stack on this card' : 'Drop card here to ↳ Stack'}
            </div>
          `
        : nothing}
      ${renderSwimlaneCardControls(lane, card, allCards, options)}
      ${renderCardQuickEdgePicker(card, allCards, options)}
    </article>
  `;
}

function renderParkedTray(
  items: readonly ParkedTrayItem[],
  onOpenRun: (runId: string) => void,
): TemplateResult {
  return html`
    <footer class="parked-tray" data-testid="swimlanes-parked-tray">
      <div class="parked-tray-head">
        <span>Parked · 0 Slots (${items.length})</span>
        <span class="small">
          Detached CI &amp; review watch runs hold 0 physical slots so active slots keep shipping
        </span>
      </div>
      ${items.length > 0
        ? html`
            <div class="parked-tray-items">
              ${items.map(
                (item) => html`
                  <button
                    type="button"
                    class="parked-tray-pill"
                    data-testid=${`swimlanes-parked-item-${safeId(item.runId)}`}
                    @click=${() => onOpenRun(item.runId)}
                  >
                    <strong>${item.title}</strong>
                    ${item.prNumber
                      ? html`<span class="small">PR #${item.prNumber}</span>`
                      : nothing}
                    <span class=${`parked-tray-status ${item.tone}`}>${item.statusLabel}</span>
                  </button>
                `,
              )}
            </div>
          `
        : html`<div class="small">No runs parked in Detached CI / Review Watch right now.</div>`}
    </footer>
  `;
}

export function renderWorkGraphSwimlanes(options: SwimlanesRenderOptions): TemplateResult {
  const allCards = options.board.lanes.flatMap((lane) => lane.cards);
  return html`
    <div class="swimlanes-card" data-testid="work-graph-swimlanes">
      <div class="swimlanes-toolbar">
        <div>
          <div class="diagram-title">Lanes</div>
          <div class="small">
            Each lane is a slot. Drag a step sideways to change its order, to another lane to change
            where it runs, or onto a step's stack zone to stack its PR. Running steps stay in place.
          </div>
        </div>
        <span class="badge">${options.board.eligibleSlotIds.length} eligible slots</span>
      </div>

      <div class="swimlanes-scroll">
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
        ${options.board.lanes.map((lane) => {
          const isDropActive = options.dragOverLaneId === lane.id;
          const laneTestId = lane.isAuto
            ? 'swimlane-lane-auto'
            : `swimlane-lane-${safeId(lane.id)}`;
          return html`
            <section
              class=${`swimlane-row ${lane.isAuto ? 'auto-lane' : ''} ${isDropActive ? 'drop-active' : ''}`}
              data-testid=${laneTestId}
              @dragover=${(event: DragEvent) => options.onLaneDragOver(lane.id, event)}
              @drop=${(event: DragEvent) => options.onLaneDrop(lane.slotId, undefined, event)}
            >
              <header class="swimlane-head">
                <div class="swimlane-name">${lane.label}</div>
                <div class="swimlane-sub">${lane.subtitle}</div>
                <span class=${`swimlane-occ ${lane.occupancyTone}`}
                  >${lane.occupancyLabel} · ${lane.cards.length}</span
                >
              </header>
              <div class="swimlane-track">
                ${lane.cards.length === 0
                  ? html`<div class="swimlane-empty">
                      ${lane.isAuto
                        ? 'Drop tasks here to unpin back to any eligible slot.'
                        : 'Drop tasks here to pin execution to this slot.'}
                    </div>`
                  : lane.cards.map((card, index) =>
                      renderSwimlaneCard(lane, card, index, allCards, options),
                    )}
              </div>
            </section>
          `;
        })}
      </div>

      ${renderParkedTray(options.board.parkedTray, options.onOpenRun)}
    </div>
  `;
}
