import { html, nothing } from 'lit';

import { dismissDeletedDraftNotice, getDeletedDraftCount } from '../../resource-cache.js';
import { renderLazyView } from '../shared/lazy-view-renderer.js';

import { getLoadedAccountMenuModule } from './lazy-modal-bridges.js';
import { shellLazyPanels } from './lazy-panels.js';
import type { AppShellHost } from './types.js';

/** Drafts rule 6: a principal change deleted the previous account's unsaved drafts. */
export function renderDraftNotice() {
  const deleted = getDeletedDraftCount();
  return deleted
    ? html`<div
        class="fa-draft-notice"
        role="status"
        data-testid="drafts-deleted-notice"
        data-count=${deleted}
      >
        ${deleted} unsaved ${deleted === 1 ? 'edit' : 'edits'} from the previous account
        ${deleted === 1 ? 'was' : 'were'} deleted.
        <button @click=${() => dismissDeletedDraftNotice()}>Dismiss</button>
      </div>`
    : nothing;
}

const accountControlStyles = html`<style>
  .fa-account-menu summary {
    list-style: none;
    cursor: pointer;
    color: var(--color-text-muted, #92929f);
    font-size: 18px;
    padding: 8px;
  }
  .fa-account-menu summary::-webkit-details-marker {
    display: none;
  }
  .fa-draft-notice {
    position: fixed;
    right: 12px;
    bottom: 8px;
    z-index: 200;
    padding: 6px 10px;
    border: 1px solid #70551e;
    border-radius: 4px;
    background: #241d10;
    color: #f2cf83;
    font-size: 12px;
  }
</style>`;

export function renderAccountControl(host: AppShellHost) {
  return html`
    ${accountControlStyles}
    <details class="fa-account-menu">
      <summary class="fa-nav-btn" aria-label="Account" title="Account" data-testid="account-menu">
        ⋯
      </summary>
      ${renderLazyView(
        shellLazyPanels,
        'account-menu',
        () => getLoadedAccountMenuModule()?.renderAccountMenu(host) ?? html``,
        host,
      )}
    </details>
  `;
}
