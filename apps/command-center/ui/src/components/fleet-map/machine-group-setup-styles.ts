import { css, unsafeCSS } from 'lit';

import { colors, fonts, spacing } from '../../styles/theme-tokens.js';

export const machineGroupSetupStyles = css`
  /* Quiet header control — detail lives in the lazy machine-setup-modal, not on the fleet chrome. */
  .setup-btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    margin-left: ${unsafeCSS(spacing.sm)};
    padding: 2px 8px;
    border-radius: 4px;
    border: 1px solid transparent;
    background: transparent;
    color: ${unsafeCSS(colors.textMuted)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: 10px;
    font-weight: 600;
    letter-spacing: 0.3px;
    cursor: pointer;
    line-height: 1.4;
    flex-shrink: 0;
  }
  .setup-btn:hover,
  .setup-btn.open {
    border-color: ${unsafeCSS(colors.bgCardHover)};
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .setup-btn .dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: ${unsafeCSS(colors.statusOk)};
    flex-shrink: 0;
  }
  .setup-btn .dot.warn {
    background: ${unsafeCSS(colors.statusWarn)};
  }
  .setup-btn .dot.fail {
    background: ${unsafeCSS(colors.statusFail)};
  }
  .setup-btn .dot.muted {
    background: ${unsafeCSS(colors.textMuted)};
  }
  .setup-btn .attn {
    padding: 0 5px;
    border-radius: 3px;
    font-size: 9px;
    font-weight: 600;
    line-height: 1.45;
  }
  .setup-btn .attn.warn {
    background: rgba(245, 158, 11, 0.2);
    color: #fde047;
    border: 1px solid rgba(245, 158, 11, 0.45);
  }
  .setup-btn .attn.fail {
    background: rgba(239, 68, 68, 0.2);
    color: #ff9b9b;
    border: 1px solid rgba(239, 68, 68, 0.45);
  }
`;
