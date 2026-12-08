import { html } from 'lit';

import type { RecoveryPhase } from '../../utils/reconnect.js';
import { renderMediaPreviewPaneStyles } from '../shared/media-preview-pane-styles.js';

import { renderSlotViewPanelStyles } from './slot-view-panel-styles.js';
import { renderSlotViewShellStyles } from './slot-view-shell-styles.js';
import { renderSlotViewWorkspaceAbsenceStyles } from './slot-view-workspace-absence.js';
import { renderSlotViewWorkspaceStyles } from './slot-view-workspace-styles.js';

export function renderSlotViewStyles(recoveryPhase: RecoveryPhase) {
  return html`
    <style>
      ${renderSlotViewShellStyles()}
      ${renderSlotViewWorkspaceStyles()}
      ${renderMediaPreviewPaneStyles('slot-view ')}
      ${renderSlotViewPanelStyles(recoveryPhase)}
      ${renderSlotViewWorkspaceAbsenceStyles()}
    </style>
  `;
}
