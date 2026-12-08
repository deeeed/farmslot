import { css, html, nothing, unsafeCSS } from 'lit';

import {
  isSlotEligibleForManualSession,
  type RunListRow,
  type SlotManualReservation,
  type SlotStatus,
} from '@farmslot/protocol';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';

export function nativeSessionHrefForReservation(reservation: SlotManualReservation): string {
  return `#native?sessionId=${encodeURIComponent(reservation.sessionId)}&executionNodeId=${encodeURIComponent(reservation.executionNodeId)}`;
}

/**
 * UI eligibility guard for the direct `#fleet` `New session` button:
 * never show on `busy`, `held`, `manual`, `blocked`, or `disabled` slots.
 */
export function canLaunchManualSessionOnSlot(
  slot: Pick<
    SlotStatus,
    | 'lifecycle'
    | 'enabled'
    | 'currentRunId'
    | 'manualReservation'
    | 'agent'
    | 'missingFromPool'
    | 'repoBlocker'
    | 'configError'
    | 'health'
  >,
): boolean {
  if (!isSlotEligibleForManualSession(slot)) return false;
  if (slot.repoBlocker || slot.configError) return false;
  if (slot.health.ssh === 'FAIL' || slot.health.devserver === 'FAIL') return false;
  return true;
}

export function isPendingManualReservation(reservation: SlotManualReservation): boolean {
  return reservation.sessionId.startsWith('pending:');
}

export function shortManualSessionLabel(reservation: SlotManualReservation): string {
  if (isPendingManualReservation(reservation)) return 'starting…';
  const id = reservation.sessionId.trim();
  if (id.length <= 12) return id;
  return `${id.slice(0, 8)}…`;
}

export const slotManualSessionStyles = css`
  .manual-badge {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 1px 6px;
    border-radius: ${unsafeCSS(radii.sm)};
    background: rgba(99, 102, 241, 0.16);
    border: 1px solid rgba(129, 140, 248, 0.55);
    color: #818cf8;
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    font-weight: 600;
    letter-spacing: 0.3px;
    white-space: nowrap;
  }
  .manual-badge-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: #38bdf8;
    flex-shrink: 0;
  }
  .slot-quick-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: ${unsafeCSS(spacing.xs)};
    margin-top: ${unsafeCSS(spacing.md)};
  }
  .slot-quick-actions--inline {
    display: inline-flex;
    flex-wrap: nowrap;
    margin-top: 0;
    margin-right: 4px;
  }
  .slot-quick-btn {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 8px;
    border-radius: 3px;
    border: 1px solid ${unsafeCSS(colors.textMuted)}44;
    background: transparent;
    color: ${unsafeCSS(colors.textSecondary)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: 10px;
    font-weight: 600;
    cursor: pointer;
    line-height: 1.4;
    white-space: nowrap;
  }
  .slot-quick-btn:hover:not(:disabled) {
    border-color: ${unsafeCSS(colors.accent)};
    color: ${unsafeCSS(colors.accent)};
    background: ${unsafeCSS(colors.accent)}14;
  }
  .slot-quick-btn--primary {
    border-color: rgba(56, 189, 248, 0.55);
    background: rgba(56, 189, 248, 0.14);
    color: #38bdf8;
  }
  .slot-quick-btn--primary:hover:not(:disabled) {
    border-color: #38bdf8;
    background: rgba(56, 189, 248, 0.24);
    color: #7dd3fc;
  }
  .slot-quick-btn--manual {
    border-color: rgba(129, 140, 248, 0.55);
    background: rgba(99, 102, 241, 0.16);
    color: #a5b4fc;
  }
  .slot-quick-btn--manual:hover:not(:disabled) {
    border-color: #818cf8;
    background: rgba(99, 102, 241, 0.28);
    color: #c7d2fe;
  }
  .slot-quick-btn:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }
`;

export function renderSlotManualBadge(slot: SlotStatus) {
  const reservation = slot.manualReservation;
  if (!reservation) return nothing;
  const sessionLabel = shortManualSessionLabel(reservation);
  const title = [
    `Manual session ${reservation.sessionId} on ${reservation.executionNodeId}`,
    reservation.note ? `Note: ${reservation.note}` : '',
    `Claimed at ${reservation.claimedAt}`,
  ]
    .filter(Boolean)
    .join(' · ');
  return html`
    <span class="manual-badge" data-testid="slot-manual-badge" title=${title}>
      <span class="manual-badge-dot" aria-hidden="true"></span>
      Manual · ${sessionLabel}
    </span>
  `;
}

export interface SlotQuickActionsOptions {
  slot: SlotStatus;
  linkedRun?: RunListRow;
  inline?: boolean;
  onNewSession: (slot: SlotStatus) => void;
  onOpenSession: (slot: SlotStatus, reservation: SlotManualReservation) => void;
  onReleaseManual: (slot: SlotStatus, reservation: SlotManualReservation) => void;
  onOpenRun: (run: RunListRow) => void;
}

export function renderSlotQuickActions(options: SlotQuickActionsOptions) {
  const { slot, linkedRun, inline } = options;
  const containerClass = inline
    ? 'slot-quick-actions slot-quick-actions--inline'
    : 'slot-quick-actions';

  const reservation = slot.manualReservation;
  if (reservation) {
    const pending = isPendingManualReservation(reservation);
    return html`
      <span class=${containerClass} @click=${(e: Event) => e.stopPropagation()}>
        ${pending
          ? nothing
          : html`<button
              type="button"
              class="slot-quick-btn slot-quick-btn--manual"
              data-testid="slot-open-session"
              data-slot-id=${slot.slot}
              title="Open active manual Farmslot Chat session"
              @click=${(e: Event) => {
                e.stopPropagation();
                options.onOpenSession(slot, reservation);
              }}
            >
              Open session
            </button>`}
        <button
          type="button"
          class="slot-quick-btn"
          data-testid="slot-release-manual"
          data-slot-id=${slot.slot}
          title="Release manual reservation on ${slot.slot}"
          @click=${(e: Event) => {
            e.stopPropagation();
            options.onReleaseManual(slot, reservation);
          }}
        >
          Release
        </button>
      </span>
    `;
  }

  if (canLaunchManualSessionOnSlot(slot)) {
    return html`
      <span class=${containerClass} @click=${(e: Event) => e.stopPropagation()}>
        <button
          type="button"
          class="slot-quick-btn slot-quick-btn--primary"
          data-testid="slot-new-session"
          data-slot-id=${slot.slot}
          title="Claim ${slot.slot} for an interactive Farmslot Chat session"
          @click=${(e: Event) => {
            e.stopPropagation();
            options.onNewSession(slot);
          }}
        >
          New session
        </button>
      </span>
    `;
  }

  if (slot.lifecycle === 'busy' && linkedRun) {
    return html`
      <span class=${containerClass} @click=${(e: Event) => e.stopPropagation()}>
        <button
          type="button"
          class="slot-quick-btn"
          data-testid="slot-open-run"
          data-slot-id=${slot.slot}
          title="Open active run ${linkedRun.id}"
          @click=${(e: Event) => {
            e.stopPropagation();
            options.onOpenRun(linkedRun);
          }}
        >
          Open run
        </button>
      </span>
    `;
  }

  return nothing;
}
