import { html, nothing } from 'lit';

import {
  DEFAULT_BRANCH,
  isDispatchScoreStale,
  type Run,
  type RunDecision,
  type SlotPickerPayload,
  slotPickerViewModel,
  slotQueueWait,
} from '@farmslot/protocol';

import { colors } from '../../styles/theme-tokens.js';

import type { RunDecisionRenderContext } from './run-detail-decision-renderers.js';

export function slotPickerTitle(decision: RunDecision): string {
  return slotQueueWait(decision)
    ? 'Queued — waiting for a busy slot'
    : 'No suitable slot — pick one';
}

/** A queued slot wait needs nobody, so its gate is neutral and carries no alert icon. */
export function slotWaitGateClass(decision: RunDecision): string {
  return slotQueueWait(decision) ? 'queued-gate' : '';
}

export function renderGateIcon(decision: RunDecision) {
  return slotQueueWait(decision) ? nothing : html`<span class="gate-icon">!</span>`;
}

const slotPickerStyle = html`
  <style>
    .sp-list {
      margin: 8px 0;
    }
    .sp-slot {
      display: grid;
      grid-template-columns: 1fr 80px 120px 100px;
      align-items: center;
      gap: 8px;
      padding: 6px 12px;
      border-bottom: 1px solid ${colors.bgCard};
      cursor: pointer;
      border-left: 3px solid transparent;
    }
    .sp-slot:hover {
      background: ${colors.bgSurface};
    }
    .sp-slot.selected {
      border-left-color: ${colors.accent};
      background: ${colors.accent}11;
    }
    .sp-slot.busy {
      opacity: 0.4;
      cursor: default;
    }
    .sp-name {
      font-weight: 600;
      font-size: 12px;
    }
    .sp-branch {
      font-size: 11px;
      color: ${colors.textMuted};
    }
    .sp-branch.stale {
      color: ${colors.statusFail};
    }
    .sp-score {
      font-weight: 700;
      font-size: 13px;
      text-align: right;
    }
    .sp-score.good {
      color: ${colors.statusOk};
    }
    .sp-score.bad {
      color: ${colors.statusFail};
    }
    .sp-lifecycle {
      font-size: 10px;
      padding: 1px 6px;
      border-radius: 3px;
    }
    .sp-actions {
      display: flex;
      gap: 8px;
      margin-top: 12px;
      align-items: center;
    }
    .sp-reset-label {
      display: flex;
      align-items: center;
      gap: 6px;
      font-size: 11px;
      color: ${colors.textMuted};
      margin-left: 12px;
    }
    .sp-reset-label input {
      accent-color: ${colors.accent};
    }
  </style>
`;

export function renderSlotPicker(
  run: Run,
  decision: RunDecision,
  context: Pick<
    RunDecisionRenderContext,
    | 'actionsBlocked'
    | 'confirmResolve'
    | 'resetBranch'
    | 'resolveSlotPick'
    | 'selectedSlotId'
    | 'setResetBranch'
    | 'setSelectedSlot'
  >,
) {
  const payload = decision.payload as SlotPickerPayload;
  const {
    candidates: freeOnes,
    unavailableCount,
    selectedSlotId,
  } = slotPickerViewModel(payload, context.selectedSlotId);

  return html`
    ${slotPickerStyle}
    <div class="sp-list">
      ${freeOnes.map((c) => {
        const isStale = isDispatchScoreStale(c.score);
        const selected = selectedSlotId === c.slotId;
        return html`
          <div
            class="sp-slot ${selected ? 'selected' : ''}"
            @click=${() => {
              context.setSelectedSlot(c.slotId, isStale);
            }}
          >
            <div>
              <div class="sp-name">${c.slotId}</div>
              <div class="sp-branch ${isStale ? 'stale' : ''}">${c.branch || DEFAULT_BRANCH}</div>
            </div>
            <div class="sp-score ${isDispatchScoreStale(c.score) ? 'bad' : 'good'}">${c.score}</div>
            <div class="sp-lifecycle">${c.lifecycle}</div>
            <div style="font-size:10px;color:${colors.textMuted}">${c.machine}</div>
          </div>
        `;
      })}
      ${unavailableCount > 0
        ? html`
            <div style="font-size:10px;color:${colors.textMuted};padding:8px 12px">
              ${unavailableCount} busy/disabled slot(s) not shown
            </div>
          `
        : nothing}
    </div>
    <div class="sp-actions">
      <button
        class="gate-action-btn"
        style="background:${colors.accent}; border-color:${colors.accent}; color:#fff"
        ?disabled=${!selectedSlotId || context.actionsBlocked}
        @click=${() => context.resolveSlotPick(run.id, decision.id)}
      >
        ${selectedSlotId ? `Use ${selectedSlotId}` : 'Select a slot'}
      </button>
      ${context.selectedSlotId && context.resetBranch
        ? html`
            <label class="sp-reset-label">
              <input
                type="checkbox"
                .checked=${context.resetBranch}
                @change=${(e: Event) => {
                  context.setResetBranch((e.target as HTMLInputElement).checked);
                }}
              />
              Reset to main first
            </label>
          `
        : nothing}
      <button
        class="gate-action-btn"
        style="border-color:${colors.statusFail}; color:${colors.statusFail}; margin-left:auto"
        ?disabled=${context.actionsBlocked}
        @click=${() => context.confirmResolve(run.id, decision, 'abort')}
      >
        Abort Run
      </button>
    </div>
  `;
}
