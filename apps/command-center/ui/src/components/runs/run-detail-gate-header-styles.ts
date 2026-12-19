import { css, unsafeCSS } from 'lit';

import { colors, radii, spacing } from '../../styles/theme-tokens.js';

/** The frame and header of a run's open decision; amber, or neutral for a queued slot wait. */
export const runDetailGateHeaderStyles = css`
  .gate-section {
    flex: 0 0 auto;
    min-height: 0;
    display: flex;
    flex-direction: column;
    border: 1px solid ${unsafeCSS(colors.statusWarn)}44;
    border-radius: ${unsafeCSS(radii.md)};
    overflow: hidden;
  }
  .gate-section.review-gate {
    flex: 0 0 auto;
  }
  .gate-section.ready-gate {
    flex: 0 0 auto;
  }
  .gate-header {
    display: flex;
    align-items: center;
    gap: ${unsafeCSS(spacing.md)};
    padding: ${unsafeCSS(spacing.md)} ${unsafeCSS(spacing.lg)};
    background: ${unsafeCSS(colors.statusWarn)}12;
    border-bottom: 1px solid ${unsafeCSS(colors.statusWarn)}22;
  }
  .gate-section.queued-gate,
  .queued-gate .gate-header {
    border-color: ${unsafeCSS(colors.textMuted)};
  }
  .queued-gate .gate-header {
    background: ${unsafeCSS(colors.bgSurface)};
  }
  .queued-gate .gate-title {
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .gate-icon {
    font-size: 18px;
    color: ${unsafeCSS(colors.statusWarn)};
  }
  .gate-title {
    font-size: 13px;
    font-weight: 600;
    color: ${unsafeCSS(colors.statusWarn)};
  }
  .gate-subtitle {
    font-size: 11px;
    color: ${unsafeCSS(colors.textMuted)};
  }
`;
