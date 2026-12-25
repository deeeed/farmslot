import {
  controlAccentDeclarations,
  controlConfirmDeclarations,
  controlDangerDeclarations,
  controlDeclarations,
  controlDisabledDeclarations,
  controlFocusDeclarations,
  controlHoverDeclarations,
} from '../../styles/control-styles.js';
import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';

/** One look for every action button of the header, the info sidebar and the editor toolbar. */
export function renderSlotViewButtonStyles(): string {
  const button = `slot-view :is(.sv-run-ctrl, .sv-slot-action-btn, .sv-open-editor-btn, .sv-editor-btn, .sv-mode-choice, .sv-action-btn, .sv-slot-switcher-select, .sv-slot-switcher-step, .sv-filter-btn, .sv-search-mode-btn, .sv-mode-toggle, .sv-resource-chip, .sv-new-file-ok, .sv-new-file-cancel, .sv-recovery-btn, .sv-workspace-absence-btn)`;
  return `
      ${button} {
        ${controlDeclarations}
        box-sizing: border-box;
        padding: 3px 9px;
        border-radius: ${radii.sm};
        font: ${fonts.sizeXs} ${fonts.mono};
        white-space: nowrap;
        text-decoration: none;
        cursor: pointer;
        transition:
          background 0.12s,
          border-color 0.12s;
      }
      ${button}:is(.active, .primary, .sv-pr-link, .sv-new-file-ok, .sv-workspace-absence-btn, [aria-pressed='true']) {
        ${controlAccentDeclarations}
      }
      ${button}.danger,
      ${button}.failed {
        ${controlDangerDeclarations}
      }
      ${button}.failed {
        font-weight: 700;
      }
      /* The action's own color, for holding, releasing, pausing and resuming. */
      ${button}.tone {
        border-color: var(--sv-tone);
        background: color-mix(in srgb, var(--sv-tone) 14%, ${colors.bgSurface});
        color: color-mix(in srgb, var(--sv-tone) 70%, white);
      }
      ${button}:hover:not(:disabled, .active, .confirming, [aria-pressed='true']) {
        ${controlHoverDeclarations}
      }
      ${button}.confirming {
        ${controlConfirmDeclarations}
      }
      ${button}:focus-visible {
        ${controlFocusDeclarations}
      }
      ${button}:disabled {
        ${controlDisabledDeclarations}
      }

      slot-view :is(.sv-run-ctrl, .sv-slot-actions, .sv-editor-group) {
        margin-left: ${spacing.sm};
      }
      /* Joined groups: neighbours share one border. */
      slot-view :is(.sv-editor-btn, .sv-mode-choice, .sv-search-mode-btn, .sv-slot-switcher-step, .sv-slot-switcher-select) {
        border-radius: 0;
      }
      slot-view :is(.sv-editor-btn, .sv-mode-choice, .sv-search-mode-btn, .sv-slot-switcher-step):first-child {
        border-radius: ${radii.sm} 0 0 ${radii.sm};
      }
      slot-view :is(.sv-editor-btn, .sv-mode-choice, .sv-search-mode-btn, .sv-slot-switcher-step):last-child {
        border-radius: 0 ${radii.sm} ${radii.sm} 0;
      }
      slot-view :is(.sv-editor-btn, .sv-mode-choice, .sv-search-mode-btn) + button {
        margin-left: -1px;
      }
      slot-view :is(.sv-editor-btn.active, .sv-mode-choice[aria-pressed='true'], .sv-search-mode-btn.active) {
        position: relative;
        z-index: 1;
      }
      slot-view .sv-search-mode-btn {
        flex: 1;
        padding: 3px 0;
      }
      slot-view :is(.sv-slot-switcher-select, .sv-slot-switcher-step) {
        height: 24px;
      }
      slot-view .sv-slot-switcher-select {
        flex: 1 1 auto;
        min-width: 0;
        padding: 0 8px;
      }
      slot-view .sv-slot-switcher-step {
        width: 26px;
        padding: 0;
      }
      slot-view .sv-resource-chip {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        padding: 2px 8px;
        border-radius: 10px;
      }
      slot-view .sv-action-btn {
        padding: 5px ${spacing.lg};
        text-align: left;
        white-space: normal;
      }
      slot-view .sv-recovery-btn {
        padding: 7px 12px;
      }
`;
}
