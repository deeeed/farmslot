// Filter pills and listbox rows of the workspace picker's Workspaces tab.
import { css, html, nothing, unsafeCSS } from 'lit';

import type { NativeLaunchChoice } from '@farmslot/review-dispatch';

import { colors } from '../../styles/theme-tokens.js';

import {
  AUTO_PICK,
  autoPickTitle,
  type FarmWorkspaceView,
  type NativeFarmFilterPill,
  type SlotOccupancy,
} from './native-workspace-picker-farms.js';
import {
  groupWorkspaceChoices,
  type NativeNodeFilterPill,
  type NativeNodeSelectionState,
  type NativeWorkspaceEmptyState,
} from './native-workspace-picker-model.js';

export type PickerBadgeTone = 'default' | 'accent' | 'ok' | 'warn' | 'fail';

export const nativeWorkspaceFarmStyles = css`
  .pills-label {
    flex: none;
    width: 34px;
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .pill {
    max-width: 100%;
    min-width: 0;
  }
  .pill-name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .badge--ok {
    border-color: ${unsafeCSS(colors.statusOk)}66;
    background: ${unsafeCSS(colors.statusOk)}1a;
    color: ${unsafeCSS(colors.statusOk)};
  }
  .option--auto {
    border-color: rgba(99, 102, 241, 0.55);
    background: rgba(99, 102, 241, 0.12);
  }
  .option--auto[data-active='true']:not(:disabled) {
    border-color: ${unsafeCSS(colors.accentHover)};
    background: rgba(99, 102, 241, 0.28);
  }
  @media (max-width: 480px) {
    .option-meta {
      flex-wrap: wrap;
      justify-content: flex-end;
      max-width: 45%;
      gap: 4px;
    }
  }
`;

export function renderPickerBadge(label?: string, tone: PickerBadgeTone = 'default') {
  if (!label) return nothing;
  return html`<span class="badge ${tone === 'default' ? '' : `badge--${tone}`}">${label}</span>`;
}

/** What the closed picker says beside the chosen workspace. */
export function renderTriggerRight(
  summary: { badge?: string; badgeTone?: PickerBadgeTone },
  newWorktree: boolean,
  opened: boolean,
) {
  return html`<span class="trigger-right">
    ${newWorktree ? renderPickerBadge('new worktree', 'accent') : nothing}
    ${renderPickerBadge(summary.badge, summary.badgeTone)}
    <span class="chevron" aria-hidden="true">${opened ? '▴' : '▾'}</span>
  </span>`;
}

function renderOccupancyBadge(occupancy: SlotOccupancy | undefined) {
  if (!occupancy || occupancy.kind === 'unknown') return nothing;
  const { kind, activeSessions, reason } = occupancy;
  const label =
    kind === 'chats' ? `${activeSessions} active` : kind === 'reserved' ? 'reserved' : kind;
  return html`<span
    class="badge ${kind === 'idle' ? 'badge--ok' : kind === 'disabled' ? '' : 'badge--warn'}"
    data-slot-occupancy=${kind}
    title=${reason}
    >${label}</span
  >`;
}

export function renderFarmPills(
  pills: readonly NativeFarmFilterPill[],
  farm: string,
  onSelect: (farm: string) => void,
) {
  if (pills.length === 0) return nothing;
  return html`<div
    class="pills"
    role="group"
    aria-label="Filter workspaces by farm"
    data-testid="native-farm-filter-pills"
  >
    <span class="pills-label" aria-hidden="true">Farm</span>
    ${pills.map(
      (pill) =>
        html`<button
          type="button"
          class="pill"
          data-farm-pill=${pill.id}
          aria-pressed=${String(farm === pill.id)}
          title=${pill.label}
          @click=${() => onSelect(pill.id)}
        >
          <span class="pill-name">${pill.label}</span>
          <span class="pill-count">${pill.count}</span>
        </button>`,
    )}
  </div>`;
}

export function renderNodePills(
  pills: readonly NativeNodeFilterPill[],
  nodeFilter: string,
  onSelect: (nodeId: string) => void,
) {
  return html`<div
    class="pills"
    role="group"
    aria-label="Filter workspaces by node"
    data-testid="native-node-filter-pills"
  >
    <span class="pills-label" aria-hidden="true">Node</span>
    ${pills.map((pill) => {
      const unavailable = pill.id !== 'all' && !pill.available;
      return html`<button
        type="button"
        class="pill ${unavailable ? 'pill--unavailable' : ''}"
        data-node-pill=${pill.id}
        data-node-available=${String(pill.available)}
        aria-pressed=${String(nodeFilter === pill.id)}
        title=${pill.unavailableReason || nothing}
        @click=${() => onSelect(pill.id)}
      >
        ${unavailable ? html`<span class="pill-warn-dot" aria-hidden="true"></span>` : nothing}
        <span class="pill-name">${pill.label}</span>
        <span class="pill-count ${unavailable ? 'pill-count--warn' : ''}"
          >${unavailable ? 'unavailable' : pill.count}</span
        >
      </button>`;
    })}
  </div>`;
}

/** The Custom folder tab's machine buttons; nothing when there is only one to use. */
export function renderCustomNodePills(
  state: NativeNodeSelectionState,
  onSelect: (nodeId: string) => void,
) {
  if (!state.showCustomNodePills) return nothing;
  return html`<div class="field">
    <span class="field-label">Target node</span>
    <div
      class="pills"
      role="group"
      aria-label="Choose node for custom folder"
      data-testid="native-custom-node-pills"
    >
      ${state.nodes.map(
        (node) =>
          html`<button
            type="button"
            class="pill ${node.available ? '' : 'pill--unavailable'}"
            data-custom-node-pill=${node.id}
            data-node-available=${String(node.available)}
            aria-pressed=${String(state.customTargetNodeId === node.id)}
            title=${(node.customUnavailableReason ?? node.unavailableReason) || nothing}
            ?disabled=${!node.available || !node.customAllowed}
            @click=${() => onSelect(node.id)}
          >
            ${node.available
              ? nothing
              : html`<span class="pill-warn-dot" aria-hidden="true"></span>`}
            <span>${node.label}</span>
            ${node.available
              ? nothing
              : html`<span class="pill-count pill-count--warn">unavailable</span>`}
          </button>`,
      )}
    </div>
  </div>`;
}

/** Why the filtered node, or every node, has no workspace to offer. */
export function renderUnavailableEmpty(emptyState: NativeWorkspaceEmptyState) {
  if (emptyState.kind !== 'node-unavailable' && emptyState.kind !== 'all-nodes-unavailable') {
    return nothing;
  }
  return html`<div
    class="empty empty--unavailable"
    role="status"
    data-testid="native-node-unavailable-empty"
  >
    <span class="badge badge--warn">Unavailable</span>
    <span class="empty-unavailable-message">${emptyState.message}</span>
    ${emptyState.nodeReasons?.length
      ? html`<ul class="empty-unavailable-list">
          ${emptyState.nodeReasons.map(
            (entry) => html`<li><strong>${entry.label}:</strong> ${entry.reason}</li>`,
          )}
        </ul>`
      : nothing}
  </div>`;
}

export interface WorkspaceRowsContext {
  view: FarmWorkspaceView;
  activeIndex: number;
  /** Rows are `<idPrefix>-<index>`, for the search box to name the active one. */
  idPrefix: string;
  /** Key of the workspace already chosen; empty for a custom folder. */
  selectedKey: string;
  showNodes: boolean;
  nodeLabel: (nodeId: string) => string;
  isUnavailable: (choice: NativeLaunchChoice) => boolean;
  onActivate: (optionValue: string) => void;
  onPick: (choice: NativeLaunchChoice) => void;
}

function renderAutoPickRow(ctx: WorkspaceRowsContext) {
  const pick = ctx.view.autoPick;
  if (!pick) return nothing;
  const { choice, occupancy, farm } = pick;
  return html`<button
    type="button"
    class="option option--auto"
    role="option"
    tabindex="-1"
    id="${ctx.idPrefix}-0"
    data-testid="native-auto-pick"
    data-workspace-index="0"
    data-auto-pick-key=${choice.key}
    data-active=${String(ctx.activeIndex === 0)}
    aria-selected="false"
    @mouseenter=${() => ctx.onActivate(AUTO_PICK)}
    @click=${() => ctx.onPick(choice)}
  >
    <span class="option-body">
      <span class="option-label"
        >${autoPickTitle(pick)} · ${choice.label} · ${ctx.nodeLabel(choice.executionNodeId)}
        (${occupancy.reason})</span
      >
      <span class="option-path">Auto-pick for ${farm} · ${choice.cwd}</span>
    </span>
    <span class="option-meta">${renderPickerBadge('Auto', 'accent')}</span>
  </button>`;
}

function renderWorkspaceRow(ctx: WorkspaceRowsContext, choice: NativeLaunchChoice, index: number) {
  const selected = choice.key === ctx.selectedKey;
  const unavailable = ctx.isUnavailable(choice);
  return html`<button
    type="button"
    class="option"
    role="option"
    tabindex="-1"
    id="${ctx.idPrefix}-${index}"
    data-workspace-index=${index}
    data-workspace-key=${choice.key}
    data-choice-value=${choice.key}
    data-choice-label=${choice.label}
    data-active=${String(index === ctx.activeIndex)}
    aria-selected=${String(selected)}
    ?disabled=${unavailable}
    @mouseenter=${() => {
      if (!unavailable) ctx.onActivate(choice.key);
    }}
    @click=${() => ctx.onPick(choice)}
  >
    <span class="option-body">
      <span class="option-label">${choice.label}</span>
      <span class="option-path">${choice.cwd}</span>
    </span>
    <span class="option-meta">
      ${unavailable
        ? renderPickerBadge('Unavailable', 'fail')
        : html`${renderOccupancyBadge(ctx.view.occupancy.get(choice.key))}
          ${ctx.showNodes ? renderPickerBadge(choice.executionNodeId) : nothing}`}
      <span class="check" aria-hidden="true">${selected ? '✓' : ''}</span>
    </span>
  </button>`;
}

/** The auto-pick row, then every workspace under its farm, indexed in keyboard order. */
export function renderWorkspaceRows(ctx: WorkspaceRowsContext) {
  const { workspaces, autoPick } = ctx.view;
  const offset = autoPick ? 1 : 0;
  const indexByKey = new Map(workspaces.map((choice, index) => [choice.key, index + offset]));
  return html`${renderAutoPickRow(ctx)}${groupWorkspaceChoices(workspaces).map(
    (group) =>
      html`<div class="group-label">${group.name}</div>
        ${group.choices.map((choice) =>
          renderWorkspaceRow(ctx, choice, indexByKey.get(choice.key) ?? -1),
        )}`,
  )}`;
}
