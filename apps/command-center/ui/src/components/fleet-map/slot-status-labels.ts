import { css, html, nothing, type TemplateResult, unsafeCSS } from 'lit';

import type { SlotStatus } from '@farmslot/protocol';
import { fleetSlotParkedWork } from '@farmslot/review-dispatch';

import { colors, fonts, radii } from '../../styles/theme-tokens.js';

export interface SlotDisabledReason {
  /** Short chip text shown next to the `disabled` lifecycle. */
  label: string;
  /** Full explanation for the tooltip. */
  detail: string;
}

/**
 * Parked-work line for a Fleet slot. Only a probed, non-zero count renders:
 * an unprobed or empty slot stays quiet instead of reading "Parked work unknown".
 */
export function fleetParkedWorkLabel(slot: SlotStatus): string | null {
  return slot.parkedWork?.count ? fleetSlotParkedWork(slot) : null;
}

/**
 * Why a slot reads `disabled`, from the structured fields the gateway already
 * reports. Pool `enabled: false` covers both an operator choice and the
 * installer's RAM auto-fit (it registers extra slots disabled), so the tooltip
 * names both.
 */
export function slotDisabledReason(
  slot: SlotStatus,
  nodeOnline: boolean,
): SlotDisabledReason | null {
  if (slot.lifecycle !== 'disabled' && slot.enabled !== false) return null;
  if (slot.missingFromPool)
    return { label: 'not in pool', detail: 'This slot id no longer resolves in the pool config.' };
  if (slot.configError) return { label: 'config error', detail: slot.configError };
  if (slot.repoBlocker) return { label: 'repo blocked', detail: slot.repoBlocker };
  if (slot.enabled === false)
    return {
      label: 'off in pool',
      detail:
        'Turned off in the pool config (enabled: false). The installer auto-fit registers extra ' +
        'slots this way so the machine fits its RAM; an operator can also turn a slot off. ' +
        'Enable it from Slot Actions once the machine has memory headroom.',
    };
  if (!nodeOnline)
    return { label: 'node offline', detail: `The node for ${slot.machine} is not connected.` };
  return { label: 'excluded', detail: 'Excluded from all operations.' };
}

/** Compact reason chip shared by the card and list views. */
export function renderSlotDisabledReason(
  slot: SlotStatus,
  nodeOnline: boolean,
): TemplateResult | typeof nothing {
  const reason = slotDisabledReason(slot, nodeOnline);
  return reason
    ? html`<span class="disabled-reason" data-testid="slot-disabled-reason" title=${reason.detail}
        >${reason.label}</span
      >`
    : nothing;
}

export const slotDisabledReasonStyles = css`
  .disabled-reason {
    margin-left: 4px;
    padding: 0 5px;
    border: 1px dashed ${unsafeCSS(colors.textMuted)};
    border-radius: ${unsafeCSS(radii.sm)};
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    cursor: help;
    white-space: nowrap;
  }
`;
