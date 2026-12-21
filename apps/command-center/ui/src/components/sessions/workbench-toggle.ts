import { html, nothing } from 'lit';

import { getResourceIsGlobalAdmin } from '../../resource-cache.js';
import { writeSessionsWorkbenchEnabled } from '../../utils/ui-preferences-storage.js';

/** Nothing for a principal the gateway refuses the admin-only workbench. */
export function renderSessionsWorkbenchToggleButton() {
  if (!getResourceIsGlobalAdmin()) return nothing;
  return html`<button
    type="button"
    class="layout-btn"
    data-testid="sessions-workbench-enable-btn"
    aria-label="Open unified Sessions Workbench"
    data-tooltip="Open unified Sessions Workbench"
    data-tooltip-pos="bottom"
    @click=${() => writeSessionsWorkbenchEnabled(true)}
  >
    Workbench
  </button>`;
}
