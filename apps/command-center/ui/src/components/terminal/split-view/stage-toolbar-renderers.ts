// Stage chrome above the session panes: slot selectors, pane shortcuts, layout buttons, and
// worktree review terminals.
import { html, nothing } from 'lit';
import { repeat } from 'lit/directives/repeat.js';

import { sourceObservationAge } from '@farmslot/protocol';

import { renderSessionsWorkbenchToggleButton } from '../../sessions/workbench-toggle.js';
import { heldDataIsSaved } from '../../shared/resource-query-controller.js';
import { renderTerminalGlyph } from '../../shared/terminal-icon.js';
import { type LayoutMode, selectWorkspaceRuns } from '../split-view-model.js';

import { classifySlotAttention } from './attention-model.js';
import {
  addSlotSelector,
  closeAllDisplayedPanes,
  handleLayoutChange,
  handleSlotChange,
  openRunPane,
  openWatchlist,
  removeSlot,
  showActiveRuns,
  showPinnedSlots,
} from './pane-actions-controller.js';
import { buildAttentionLookupContext } from './selectors.js';
import type { TerminalSplitViewHost } from './types.js';

const LAYOUT_MODE_TOOLTIP: Readonly<Record<LayoutMode, string>> = {
  auto: 'Auto grid layout',
  '1x1': '1x1 single pane layout',
  '2x1': '2x1 side-by-side layout',
  '2x2': '2x2 four-pane grid',
  '3x2': '3x2 six-pane grid',
  '4x2': '4x2 eight-pane grid',
};

function renderToolbarSlotSelector(
  host: TerminalSplitViewHost,
  attentionCtx: ReturnType<typeof buildAttentionLookupContext>,
  index: number,
) {
  const slotId = host._selectedSlots[index] || '';
  const slotStatus = slotId
    ? attentionCtx.slots.find((candidate) => candidate.slot === slotId)
    : undefined;
  const attention = slotId
    ? classifySlotAttention(slotStatus, attentionCtx.runs, {
        nativeSessions: attentionCtx.nativeSessions,
        nativeActivity: attentionCtx.nativeActivity,
        nowMs: attentionCtx.nowMs,
      })
    : null;
  const dotTitle = attention
    ? `${slotId}: ${attention.label}${attention.detail ? ` — ${attention.detail}` : ''}`
    : '';
  return html`
    <div class="slot-selector-group">
      ${attention
        ? html`<span
            class="pane-attention-dot ${attention.kind}"
            data-pane-attention-dot=${attention.kind}
            role="img"
            data-tooltip=${dotTitle}
            data-tooltip-pos="bottom"
            aria-label=${dotTitle}
          ></span>`
        : nothing}
      <select
        class="slot-select"
        .value=${slotId}
        @change=${(e: Event) => handleSlotChange(host, index, e)}
      >
        <option value="">-- select slot --</option>
        ${host._availableSlots.map(
          (s) => html`<option value=${s} ?selected=${slotId === s}>${s}</option>`,
        )}
      </select>
      <button
        type="button"
        class="close-slot-btn"
        aria-label="Hide slot pane from grid"
        data-tooltip="Hide slot pane from grid"
        data-tooltip-pos="bottom"
        @click=${() => removeSlot(host, index)}
      >
        x
      </button>
    </div>
  `;
}

function renderLayoutModeButtons(host: TerminalSplitViewHost) {
  return html`<div class="layout-btns">
    ${(['auto', '1x1', '2x1', '2x2', '3x2', '4x2'] as LayoutMode[]).map(
      (l) => html`
        <button
          type="button"
          class="layout-btn ${host._layout === l ? 'active' : ''}"
          aria-label=${LAYOUT_MODE_TOOLTIP[l]}
          data-tooltip=${LAYOUT_MODE_TOOLTIP[l]}
          data-tooltip-pos="bottom-end"
          @click=${() => handleLayoutChange(host, l)}
        >
          ${l}
        </button>
      `,
    )}
  </div>`;
}

export function renderSplitViewToolbar(
  host: TerminalSplitViewHost,
  slotsToShow: string[],
  allPanesCount: number,
  max: number,
) {
  const attentionCtx = buildAttentionLookupContext(host);
  const displayedCount = Math.min(allPanesCount, max);
  return html`
    <div class="toolbar">
      <span class="toolbar-label">Sessions</span>
      <a
        class="layout-btn"
        data-testid="terminal-new"
        href="#terminal?view=new&transport=native"
        aria-label="Open a new native chat session"
        data-tooltip="Open a new native chat session"
        data-tooltip-pos="bottom-start"
        >New session</a
      >
      <a
        class="layout-btn"
        data-testid="terminal-new-tmux"
        href="#terminal?view=new&transport=tmux"
        aria-label="Open a new CLI terminal session"
        data-tooltip="Open a new CLI terminal session"
        data-tooltip-pos="bottom"
        >${renderTerminalGlyph(11)} + Terminal</a
      >
      <a
        class="layout-btn"
        data-testid="sessions-run-list-link"
        href="#sessions?kind=run"
        aria-label="View all runs in the run list"
        data-tooltip="View all runs in the run list"
        data-tooltip-pos="bottom"
        >Run list</a
      >
      ${repeat(
        slotsToShow.map((_, i) => i),
        (i) => i,
        (i) => renderToolbarSlotSelector(host, attentionCtx, i),
      )}
      ${!host._expandedPane && allPanesCount < max
        ? html`<button
            type="button"
            class="layout-btn"
            aria-label="Add a slot terminal pane"
            data-tooltip="Add a slot terminal pane"
            data-tooltip-pos="bottom"
            @click=${() => addSlotSelector(host)}
          >
            +
          </button>`
        : ''}
      <button
        type="button"
        class="layout-btn"
        aria-label="Tile currently active run slots"
        data-tooltip="Tile currently active run slots"
        data-tooltip-pos="bottom"
        @click=${() => showActiveRuns(host)}
      >
        Active Runs
      </button>
      <button
        type="button"
        class="layout-btn"
        aria-label="Tile your pinned workspaces and sessions"
        data-tooltip="Tile your pinned workspaces and sessions"
        data-tooltip-pos="bottom"
        @click=${() => showPinnedSlots(host)}
      >
        Pinned
      </button>
      <button
        type="button"
        class="layout-btn"
        aria-label="Tile your starred tmux watchlist"
        data-tooltip="Tile your starred tmux watchlist"
        data-tooltip-pos="bottom"
        @click=${() => openWatchlist(host)}
      >
        Watchlist
      </button>
      ${renderSessionsWorkbenchToggleButton()}
      ${displayedCount > 0
        ? html`<button
            type="button"
            class="layout-btn"
            data-testid="sessions-close-all"
            aria-label=${`Clear grid (${displayedCount}): Clear all panes from grid, keeps sessions running (Alt+Shift+W)`}
            data-tooltip="Clear all panes from grid, keeps sessions running (Alt+Shift+W)"
            data-tooltip-pos="bottom-end"
            @click=${() => closeAllDisplayedPanes(host)}
          >
            Clear grid (${displayedCount})
          </button>`
        : nothing}
      ${renderLayoutModeButtons(host)}
    </div>
  `;
}

export function renderWorktreeReviewsPanel(host: TerminalSplitViewHost) {
  const workspaceRuns = selectWorkspaceRuns(host._runs, host._globalFilters);
  return html`
    ${host.activeRunsQuery.state.error
      ? html`<div class="worker-error">
          Could not load worktree reviews: ${host.activeRunsQuery.state.error.message}
        </div>`
      : nothing}
    ${heldDataIsSaved(host.activeRunsQuery.state)
      ? html`<div>
          Saved worktree reviews, ${sourceObservationAge(host.activeRunsQuery.state.observedAt)}.
        </div>`
      : nothing}
    ${workspaceRuns.length
      ? html`<div class="worker-panel" data-testid="workspace-terminals">
          <div class="worker-panel-title">Worktree reviews</div>
          <div class="worker-list">
            ${workspaceRuns.map(
              (run) =>
                html`<div class="worker-chip live">
                  <workspace-pin .runId=${run.id} .label=${run.ticketOrPr}></workspace-pin>
                  <div class="worker-chip-title">${run.ticketOrPr}</div>
                  <div class="worker-chip-actions">
                    <button
                      class="worker-chip-btn"
                      data-run-id=${run.id}
                      @click=${() => openRunPane(host, run.id)}
                    >
                      Open terminal
                    </button>
                    <a class="worker-chip-btn" href=${`#run/${encodeURIComponent(run.id)}`}
                      >Workspace</a
                    >
                  </div>
                  <div class="worker-chip-meta">
                    ${run.reviewWorkspace!.machine} · ${run.status}
                  </div>
                </div>`,
            )}
          </div>
        </div>`
      : ''}
  `;
}
