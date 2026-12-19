import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';

import { configText } from './config-contrast.js';

/** Settings overview, next-step guidance, and the narrow-screen stacked layout. */
export const CONFIG_PANEL_IA_CSS = `
  /* The Settings shell only sets a min-height, so fill it instead of growing past it: this keeps
     .cp-content as the scroller. */
  config-panel { flex: 1 1 0; min-height: 0; }
  config-panel .cp-settings-overview {
    margin-bottom: ${spacing.xl};
    padding-bottom: ${spacing.lg};
    border-bottom: 1px solid ${colors.bgCard};
  }
  config-panel .cp-settings-heading {
    margin: 0 0 ${spacing.sm};
    font-size: ${fonts.sizeLg};
    color: ${colors.textPrimary};
  }
  config-panel .cp-settings-intro {
    margin: 0 0 ${spacing.md};
    font-size: ${fonts.sizeSm};
    color: ${colors.textSecondary};
    line-height: 1.5;
  }
  config-panel .cp-jump-nav {
    display: flex;
    flex-wrap: wrap;
    gap: ${spacing.sm};
  }
  config-panel .cp-jump-nav .cp-tip-anchor { display: inline-block; }
  config-panel .cp-jump-link {
    display: inline-block;
    padding: 3px 10px;
    border: 1px solid ${colors.bgCardHover};
    border-radius: 999px;
    background: ${colors.bgInput};
    color: ${colors.textPrimary};
    font-size: ${fonts.sizeXs};
    text-decoration: none;
  }
  config-panel .cp-jump-link:hover {
    border-color: ${configText.accent};
    color: ${configText.accent};
  }
  config-panel .cp-section-label {
    display: inline-flex;
    align-items: center;
    gap: ${spacing.sm};
  }
  config-panel .cp-next-step {
    margin: 0 0 ${spacing.md};
    padding: 6px ${spacing.md};
    border-left: 3px solid ${colors.statusWarn};
    background: ${colors.bgInput};
    color: ${colors.textPrimary};
    font-size: ${fonts.sizeXs};
    line-height: 1.5;
  }
  config-panel .cp-next-step-card {
    max-width: 460px;
    margin: 0 auto;
    color: ${colors.textSecondary};
    line-height: 1.5;
  }
  config-panel .cp-next-step-title {
    color: ${colors.textPrimary};
    font-weight: 600;
  }
  config-panel .cp-sidebar-empty {
    color: ${configText.muted};
    font-size: ${fonts.sizeXs};
    padding: ${spacing.lg} ${spacing.sm};
    text-align: center;
  }
  config-panel .cp-sidebar-empty p { margin: 0 0 ${spacing.md}; }
  config-panel .cp-sidebar-item.active {
    box-shadow: inset 3px 0 0 ${configText.accent};
    border-radius: ${radii.sm};
  }

  @media (max-width: 720px) {
    config-panel { flex-direction: column; }
    config-panel .cp-sidebar {
      width: auto;
      max-height: 38vh;
      border-right: none;
      border-bottom: 1px solid ${colors.bgCard};
    }
    config-panel .cp-content { min-height: 0; padding: ${spacing.md}; }
    config-panel .cp-auto-card-head,
    config-panel .cp-pool-header,
    config-panel .cp-info-row,
    config-panel .cp-section-title--row {
      flex-wrap: wrap;
    }
    config-panel .cp-auto-card-head > :first-child { flex: 1 1 100%; }
    config-panel .cp-info-label { width: auto; min-width: 96px; }
    config-panel .cp-slot-table { display: block; overflow-x: auto; }
    config-panel .cp-form-grid { grid-template-columns: 1fr; }
    config-panel .dp-segment { flex-wrap: wrap; }
    config-panel .cp-learnings-body { overflow-wrap: anywhere; }
  }
`;
