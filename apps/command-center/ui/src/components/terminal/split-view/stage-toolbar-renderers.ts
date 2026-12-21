// Stage chrome above the session panes: slot selectors, pane shortcuts, layout buttons, and
// worktree review terminals.
import { html, nothing } from 'lit';
import { repeat } from 'lit/directives/repeat.js';

import { sourceObservationAge } from '@farmslot/protocol';

import { renderSessionsWorkbenchToggleButton } from '../../sessions/workbench-toggle.js';
import { heldDataIsSaved } from '../../shared/resource-query-controller.js';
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
      <a class="layout-btn" data-testid="terminal-new" href="#terminal?view=new&transport=native"
        >New session</a
      >
      <a class="layout-btn" data-testid="sessions-run-list-link" href="#sessions?kind=run"
        >Run list</a
      >
      ${repeat(
        slotsToShow.map((_, i) => i),
        (i) => i,
        (i) => {
          const slotId = host._selectedSlots[i] || '';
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
                    title=${dotTitle}
                    aria-label=${dotTitle}
                  ></span>`
                : nothing}
              <select
                class="slot-select"
                .value=${slotId}
                @change=${(e: Event) => handleSlotChange(host, i, e)}
              >
                <option value="">-- select slot --</option>
                ${host._availableSlots.map(
                  (s) => html`<option value=${s} ?selected=${slotId === s}>${s}</option>`,
                )}
              </select>
              <button
                class="close-slot-btn"
                title="Remove terminal"
                @click=${() => removeSlot(host, i)}
              >
                x
              </button>
            </div>
          `;
        },
      )}
      ${!host._expandedPane && allPanesCount < max
        ? html` <button class="layout-btn" @click=${() => addSlotSelector(host)}>+</button> `
        : ''}
      <button class="layout-btn" @click=${() => showActiveRuns(host)}>Active Runs</button>
      <button class="layout-btn" @click=${() => showPinnedSlots(host)}>Pinned</button>
      <button class="layout-btn" @click=${() => openWatchlist(host)}>Watchlist</button>
      ${renderSessionsWorkbenchToggleButton()}
      ${displayedCount > 0
        ? html`<button
            type="button"
            class="layout-btn danger"
            data-testid="sessions-close-all"
            title="Close all displayed session panes (Alt+Shift+W)"
            @click=${() => closeAllDisplayedPanes(host)}
          >
            Close all (${displayedCount})
          </button>`
        : nothing}
      <div class="layout-btns">
        ${(['auto', '1x1', '2x1', '2x2', '3x2', '4x2'] as LayoutMode[]).map(
          (l) => html`
            <button
              class="layout-btn ${host._layout === l ? 'active' : ''}"
              @click=${() => handleLayoutChange(host, l)}
            >
              ${l}
            </button>
          `,
        )}
      </div>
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
