import { html, nothing } from 'lit';

import type { RunCleanupResult } from '@farmslot/protocol';

export interface CleanupPreviewHandlers {
  confirm: () => void | Promise<void>;
  dismiss: () => void;
}

export function renderRunCleanupPreview(
  preview: RunCleanupResult,
  actionInProgress: boolean,
  handlers: CleanupPreviewHandlers,
) {
  const syntheticRunsDeleted = preview.syntheticRunsDeleted ?? [];
  const total =
    preview.runsArchived.length + preview.taskDirsRemoved.length + syntheticRunsDeleted.length;
  if (total === 0) {
    return html`
      <div class="cleanup-preview">
        <h4>Cleanup Preview</h4>
        <p>Nothing to clean up.</p>
        <div class="cleanup-actions">
          <button class="cancel-btn" @click=${handlers.dismiss}>Dismiss</button>
        </div>
      </div>
    `;
  }
  return html`
    <div class="cleanup-preview">
      <h4>Cleanup Preview</h4>
      ${preview.runsArchived.length > 0
        ? html`
            <p>${preview.runsArchived.length} run(s) to archive (failed/cancelled, >7d):</p>
            <ul>
              ${preview.runsArchived.map((id) => html`<li>${id.slice(0, 8)}</li>`)}
            </ul>
          `
        : nothing}
      ${syntheticRunsDeleted.length > 0
        ? html`
            <p>${syntheticRunsDeleted.length} synthetic test run(s) to quarantine:</p>
            <ul>
              ${syntheticRunsDeleted.slice(0, 20).map((id) => html`<li>${id.slice(0, 8)}</li>`)}
            </ul>
            ${syntheticRunsDeleted.length > 20
              ? html`<p>...and ${syntheticRunsDeleted.length - 20} more</p>`
              : nothing}
          `
        : nothing}
      ${preview.taskDirsRemoved.length > 0
        ? html`
            <p>${preview.taskDirsRemoved.length} task dir(s) to remove:</p>
            <ul>
              ${preview.taskDirsRemoved.map((dir) => html`<li>${dir}</li>`)}
            </ul>
          `
        : nothing}
      <div class="cleanup-actions">
        <button class="confirm-btn" ?disabled=${actionInProgress} @click=${handlers.confirm}>
          Confirm Cleanup
        </button>
        <button class="cancel-btn" @click=${handlers.dismiss}>Cancel</button>
      </div>
    </div>
  `;
}
