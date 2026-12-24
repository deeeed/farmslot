import { html, nothing } from 'lit';

import type { SlotStatus } from '@farmslot/protocol';
import { pendingDispatches } from '@farmslot/protocol/client-cache';

import '../shared/workspace-pin.js';

import { gateway } from '../../gateway-client.js';
import { colors, fonts, spacing } from '../../styles/theme-tokens.js';
import { isSlotPinned } from '../../utils/pinned-slots.js';
import { runDisplayTitle } from '../runs/run-utils.js';
import { AVAILABLE_AFTER_REFRESH } from '../shared/read-notice-delay.js';

import type { SlotView } from './slot-view.js';
import { EDITORS } from './slot-view-model.js';
import { slotItem } from './slot-view-tabs.js';

export function renderSlotPrepareBanner(view: SlotView) {
  const state = view._activePrepare;
  if (!state) return nothing;
  return html`
    <div
      class="sv-prepare-banner"
      style="padding:${spacing.sm} ${spacing.md}; border-bottom:1px solid #2a2a44; background:${colors.bgCard}"
    >
      <prepare-progress-panel .state=${state}></prepare-progress-panel>
    </div>
  `;
}

export interface SlotViewHeaderRenderContext {
  slot: SlotStatus | null;
  hasSlotData: boolean;
  hasResources: boolean;
  lcColor: string;
}

function renderUpNext(view: SlotView, slot: SlotStatus | null) {
  const next = slot && pendingDispatches(view._queueItems, slot)[0];
  return html`
    ${next
      ? html`<a
          href="#sessions?kind=run"
          data-testid="slot-up-next"
          class="sv-up-next"
          title=${next.waitingReason ?? next.ticketOrPr}
          >Up Next · ${next.label || next.ticketOrPr} · ${next.status}</a
        >`
      : nothing}
  `;
}

const MODES = [
  { mode: 'ide', label: 'IDE', title: 'Files in the middle, the chat docked beside them' },
  { mode: 'chat', label: 'Chat', title: 'The chat first, with a workbench beside it' },
] as const;

function renderModeSwitch(view: SlotView) {
  return html`<div class="sv-mode-switch" role="group" aria-label="Slot layout">
    ${MODES.map(
      ({ mode, label, title }) =>
        html`<button
          type="button"
          class="sv-mode-choice"
          data-testid="slot-mode-${mode}"
          aria-pressed=${view._workbench.mode === mode}
          title=${title}
          @click=${() => view._workbench.setMode(mode)}
        >
          ${label}
        </button>`,
    )}
  </div>`;
}

/** A device or other stream of the slot; choosing it shows or closes its tab. */
function renderResourceChip(view: SlotView, r: SlotView['_resources'][number]) {
  return html`
    <button
      class="sv-resource-chip ${view._workbench.isShown(slotItem('device', r.id)) ? 'active' : ''}"
      @click=${(event: MouseEvent) =>
        view._workbench.toggleTab(slotItem('device', r.id), event.altKey)}
      title="${r.definition.label} (${r.status}${r.stream?.state && r.stream.state !== 'unknown'
        ? `, stream ${r.stream.state}`
        : ''}${r.stream?.detail ? `: ${r.stream.detail}` : ''})"
    >
      <span class="sv-rchip-dot ${r.status}"></span>
      ${r.definition.label}
      ${r.stream?.state === 'starting'
        ? html`<span style="color:${colors.accent}">…</span>`
        : nothing}
      ${r.stream?.state === 'error'
        ? html`<span style="color:${colors.statusWarn}">!</span>`
        : nothing}
      ${r.stream?.state === 'ready'
        ? html`<span style="color:${colors.statusOk}">•</span>`
        : nothing}
    </button>
  `;
}

export function renderSlotViewHeader(
  view: SlotView,
  { slot, hasSlotData, hasResources, lcColor }: SlotViewHeaderRenderContext,
) {
  const pinned = view.slotId ? isSlotPinned(view.slotId) : false;
  return html`
    ${renderUpNext(view, slot)}
    <div class="sv-header">
      <button class="sv-back-btn" @click=${view._handleBack}>&larr;</button>
      <span class="sv-slot-title">${hasSlotData ? slot!.slot : view.slotId || 'workspace'}</span>
      ${renderModeSwitch(view)}
      ${hasSlotData
        ? html`
            <button
              class="sv-run-ctrl history"
              data-testid="slot-history"
              @click=${() => {
                view._historyOpen = true;
                view._syncUrlState();
              }}
              title="View recent retained runs for this slot"
            >
              History
            </button>
            <button
              class="sv-run-ctrl"
              data-testid="slot-load-run"
              @click=${() => {
                view._loadRunOpen = true;
              }}
              title="Browse all runs and warm-switch this slot onto one"
            >
              Load run →
            </button>
          `
        : nothing}
      ${slot?.heldReason
        ? html`<span role="status" data-testid="slot-held-reason"
            >Workspace occupied: ${slot.heldReason}</span
          >`
        : nothing}
      ${view._linkedRun
        ? html`
            <a
              class="sv-run-ctrl"
              href="#run/${view._linkedRun.id}"
              style="background:${colors.bgCard}22; color:${colors.textPrimary}; border:1px solid ${colors.bgCardHover}; padding:2px 8px; border-radius:4px; font-size:11px; font-family:${fonts.mono}; cursor:pointer; margin-left:4px; text-decoration:none"
              title="Linked run mode and flow"
              >${runDisplayTitle(view._linkedRun)} · ${view._linkedRun.status}</a
            >
          `
        : nothing}
      ${view.slotId
        ? html`
            <workspace-pin
              .slotId=${view.slotId}
              @pin-changed=${() => view.requestUpdate()}
            ></workspace-pin>
            ${pinned
              ? html`
                  <button
                    class="sv-run-ctrl"
                    style="background:${colors.bgCard}22; color:${colors.textMuted}; border:1px solid ${colors.bgCardHover}; padding:2px 8px; border-radius:4px; font-size:11px; font-family:${fonts.mono}; cursor:pointer; margin-left:4px"
                    @click=${() => view._renamePinnedSlot()}
                    title="Override the label shown for this pinned slot"
                  >
                    Rename pin
                  </button>
                `
              : nothing}
          `
        : nothing}
      ${hasSlotData
        ? html`
            <span class="sv-lifecycle-badge" style="background:${lcColor}22; color:${lcColor}">
              ${slot!.phase ? `${slot!.lifecycle} (${slot!.phase})` : slot!.lifecycle}
            </span>
            ${view._manualToggling
              ? html`
                  <button
                    style="background:${colors.bgCard}; color:${colors.textMuted}; border:1px solid ${colors.bgCard}; padding:2px 8px; border-radius:4px; font-size:11px; font-family:${fonts.mono}; cursor:wait; margin-left:4px; opacity:0.6"
                    disabled
                  >
                    ...
                  </button>
                `
              : slot!.lifecycle === 'ready' || slot!.lifecycle === 'held'
                ? html`
                    <button
                      style="background:${colors.lifecycleManual}22; color:${colors.lifecycleManual}; border:1px solid ${colors.lifecycleManual}44; padding:2px 8px; border-radius:4px; font-size:11px; font-family:${fonts.mono}; cursor:pointer; margin-left:4px"
                      ?disabled=${view._isMutationBlocked}
                      @click=${() => view._toggleManual(true)}
                      title=${view._isMutationBlocked
                        ? AVAILABLE_AFTER_REFRESH
                        : 'Reserve this slot for manual work — prevents auto-dispatch'}
                    >
                      Hold for manual work
                    </button>
                  `
                : slot!.lifecycle === 'manual'
                  ? html`
                      <button
                        style="background:${colors.lifecycleReady}22; color:${colors.lifecycleReady}; border:1px solid ${colors.lifecycleReady}44; padding:2px 8px; border-radius:4px; font-size:11px; font-family:${fonts.mono}; cursor:pointer; margin-left:4px"
                        ?disabled=${view._isMutationBlocked}
                        @click=${() => view._toggleManual(false)}
                        title=${view._isMutationBlocked
                          ? AVAILABLE_AFTER_REFRESH
                          : 'Make this slot available for dispatch again'}
                      >
                        Release to pool
                      </button>
                    `
                  : ''}
          `
        : ''}
      ${view._linkedRun && view._linkedRun.status === 'monitoring'
        ? html`
            <button
              class="sv-run-ctrl"
              style="background:${colors.statusWarn}22; color:${colors.statusWarn}; border:1px solid ${colors.statusWarn}44; padding:2px 8px; border-radius:4px; font-size:11px; font-family:${fonts.mono}; cursor:pointer; margin-left:4px"
              ?disabled=${view._runActionsBlocked}
              @click=${() => view._pauseRun()}
              title=${view._runActionsBlocked ? AVAILABLE_AFTER_REFRESH : 'Pause worker (Ctrl+C)'}
            >
              Pause
            </button>
          `
        : view._linkedRun && view._linkedRun.status === 'paused'
          ? html`
              <button
                class="sv-run-ctrl"
                style="background:${colors.statusOk}22; color:${colors.statusOk}; border:1px solid ${colors.statusOk}44; padding:2px 8px; border-radius:4px; font-size:11px; font-family:${fonts.mono}; cursor:pointer; margin-left:4px"
                ?disabled=${view._runActionsBlocked}
                @click=${() => view._resumeRun()}
                title=${view._runActionsBlocked ? AVAILABLE_AFTER_REFRESH : 'Resume worker'}
              >
                Resume
              </button>
            `
          : ''}
      ${view._prNumber && view._prRepo
        ? html`
            <a
              class="sv-run-ctrl sv-pr-link"
              href=${`https://github.com/${view._prRepo}/pull/${view._prNumber}`}
              target="_blank"
              rel="noopener"
              title=${`Open PR #${view._prNumber} on github.com/${view._prRepo}`}
              >PR #${view._prNumber}</a
            >
          `
        : nothing}
      ${hasResources
        ? html`
            <div class="sv-resource-chips">
              ${view._resources.map((resource) => renderResourceChip(view, resource))}
            </div>
          `
        : ''}
      ${view._slotHeaderActions().length > 0
        ? html`
            <div class="sv-slot-actions">
              ${view._slotHeaderActions().map((action) => {
                const failed = view._failedSlotActionId === action.id;
                return html`
                  <button
                    class="sv-slot-action-btn ${action.style} ${failed ? 'failed' : ''}"
                    ?disabled=${view._runningSlotActionIds.includes(action.id) ||
                    view._isMutationBlocked}
                    @click=${() => view._runConfiguredSlotAction(action.id)}
                    title=${view._isMutationBlocked
                      ? AVAILABLE_AFTER_REFRESH
                      : failed
                        ? `Failed: ${view._failedSlotActionMsg}`
                        : (action.confirm ??
                          action.description ??
                          (action.mode === 'copy'
                            ? `Copy command: ${action.label}`
                            : action.label))}
                  >
                    ${view._runningSlotActionIds.includes(action.id)
                      ? '...'
                      : view._pendingConfirm === `slot-action:${action.id}`
                        ? 'Confirm?'
                        : view._copiedSlotActionId === action.id
                          ? 'Copied'
                          : failed
                            ? 'Failed'
                            : action.label}
                  </button>
                `;
              })}
            </div>
          `
        : nothing}
      <div class="sv-header-right">
        ${hasSlotData && view._isLocal && slot?.taskFile
          ? html`
              <button
                class="sv-open-editor-btn"
                @click=${view._revealArtifacts}
                title="Reveal task artifacts in Finder"
              >
                Artifacts
              </button>
            `
          : ''}
        ${hasSlotData && view._repoPath
          ? html`
              <button class="sv-open-editor-btn" @click=${view._openEditor}>
                Open in ${EDITORS.find((e) => e.id === view._editor)!.label}
              </button>
              <div class="sv-editor-group">
                ${EDITORS.map(
                  (e) => html`
                    <button
                      class="sv-editor-btn ${view._editor === e.id ? 'active' : ''}"
                      @click=${() => view._setEditor(e.id)}
                    >
                      ${e.label}
                    </button>
                  `,
                )}
              </div>
            `
          : ''}
      </div>
    </div>
    <progress-read-status
      data-read-status="run"
      .scopeKey=${`${view.slotId}:${view._linkedRun?.id ?? ''}`}
      .delayRefresh=${true}
      .connected=${gateway.connectionState === 'connected'}
      .notice=${view._runCommandError || view._linkedRunReadError
        ? {
            kind: 'error',
            text: view._runCommandError || 'Could not refresh run',
            detail: view._runCommandError || view._linkedRunReadError,
          }
        : view._linkedRun && !view._linkedRunCurrent
          ? {
              kind: 'saved',
              text:
                gateway.connectionState === 'connected' ? 'Refreshing run…' : 'Showing saved run',
            }
          : undefined}
      .retry=${() => void view._retryRunReads()}
    ></progress-read-status>
  `;
}
