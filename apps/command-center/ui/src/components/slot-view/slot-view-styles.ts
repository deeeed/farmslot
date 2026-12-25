import { html } from 'lit';

import { colors } from '../../styles/theme-tokens.js';
import type { RecoveryPhase } from '../../utils/reconnect.js';
import { renderMediaPreviewPaneStyles } from '../shared/media-preview-pane-styles.js';
import { workbenchStyles } from '../workbench/workbench-styles.js';

import { renderSlotViewButtonStyles } from './slot-view-button-styles.js';
import { renderSlotViewIdeStyles } from './slot-view-ide-styles.js';
import { renderSlotViewPanelStyles } from './slot-view-panel-styles.js';
import { renderSlotViewShellStyles } from './slot-view-shell-styles.js';
import { renderSlotViewWorkspaceAbsenceStyles } from './slot-view-workspace-absence.js';
import { renderSlotViewWorkspaceStyles } from './slot-view-workspace-styles.js';

export function renderSlotViewStyles(recoveryPhase: RecoveryPhase) {
  return html`
    <style>
      slot-view .sv-up-next {
        flex: none;
        padding: 4px 12px;
        overflow: hidden;
        color: ${colors.textAccent};
        white-space: nowrap;
        text-overflow: ellipsis;
        text-decoration: none;
      }
      slot-view .sv-up-next:hover, slot-view .sv-up-next:focus-visible {
        background: ${colors.bgCardHover};
        text-decoration: underline;
      }
      ${workbenchStyles}
      ${renderSlotViewShellStyles()}
      ${renderSlotViewWorkspaceStyles()}
      ${renderMediaPreviewPaneStyles('slot-view ')}
      ${renderSlotViewPanelStyles(recoveryPhase)}
      ${renderSlotViewWorkspaceAbsenceStyles()}
      ${renderSlotViewIdeStyles()}
      ${renderSlotViewButtonStyles()}
    </style>
  `;
}
