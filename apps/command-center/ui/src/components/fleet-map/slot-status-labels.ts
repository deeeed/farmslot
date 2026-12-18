import { css, html, nothing, type TemplateResult, unsafeCSS } from 'lit';

import type { SlotStatus } from '@farmslot/protocol';

import { colors, fonts, radii } from '../../styles/theme-tokens.js';

export interface SlotDisabledReason {
  /** Short chip text shown next to the `disabled` lifecycle. */
  label: string;
  /** Full explanation for the tooltip. */
  detail: string;
}

/**
 * Why a slot is held back, from the structured fields the gateway reports.
 * Pool, config and repo errors can arrive on rows that still read enabled and
 * ready, so they are checked before the lifecycle. A pool-disabled slot covers
 * both an operator choice and the installer's RAM auto-fit, so its tooltip
 * names both.
 */
export function slotDisabledReason(
  slot: SlotStatus,
  nodeOnline: boolean,
): SlotDisabledReason | null {
  if (slot.missingFromPool)
    return { label: 'not in pool', detail: 'This slot id no longer resolves in the pool config.' };
  if (slot.configError) return { label: 'config error', detail: slot.configError };
  if (slot.repoBlocker) return { label: 'repo blocked', detail: slot.repoBlocker };
  if (slot.lifecycle !== 'disabled' && slot.enabled !== false) return null;
  if (slot.enabled === false)
    return {
      label: 'off in pool',
      detail:
        'Turned off in the pool config. The installer auto-fit registers extra slots this way ' +
        'so the machine fits its RAM; an operator can also turn a slot off. Re-enable it from ' +
        'Config -> pool settings once the machine has memory headroom.',
    };
  if (!nodeOnline)
    return { label: 'node offline', detail: `The node for ${slot.machine} is not connected.` };
  return {
    label: 'disabled in pool',
    detail: 'Disabled in pool config (for example pool mode: disabled).',
  };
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
