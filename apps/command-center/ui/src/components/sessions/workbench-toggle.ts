import { html } from 'lit';

import { writeSessionsWorkbenchEnabled } from '../../utils/ui-preferences-storage.js';

export function renderSessionsWorkbenchToggleButton() {
  return html`<button
    type="button"
    class="layout-btn"
    data-testid="sessions-workbench-enable-btn"
    title="Open unified Sessions Workbench (ADR-080)"
    @click=${() => writeSessionsWorkbenchEnabled(true)}
  >
    Workbench
  </button>`;
}
